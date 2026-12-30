import { feeIx, feeLamports, netOfFee } from "./platformFee";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { deriveKeypairFromMnemonic } from "./mobileWallet";
import { LAUNCHPAD_RPC, LAUNCHPAD_CLUSTER, isLaunchpadMainnet } from "./polyxLaunchpad";
import { confirmByPolling, simulateOrThrow } from "./txErrors";

export const POLYX_SWAP_PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_POLYX_SWAP_PROGRAM || "CCkwT5o6ieiyxuJvMJNtmrVe1tBwKU7sK47QLCnfTgL4"
);

export const SWAP_RPC = LAUNCHPAD_RPC;
export const SWAP_CLUSTER = LAUNCHPAD_CLUSTER;

export const WSOL_MINT = NATIVE_MINT;

export const MAX_CREATOR_FEE_BPS = 500;
/** polyx_swap::LP_FEE_BPS. Every pool, not configurable; this is the LPs' pay. */
export const LP_FEE_BPS = 30;

const DISC = {
  createPool: Buffer.from([233, 146, 209, 142, 207, 104, 64, 188]),
  addLiquidity: Buffer.from([181, 157, 89, 67, 143, 182, 52, 72]),
  removeLiquidity: Buffer.from([80, 85, 209, 72, 24, 206, 177, 108]),
  swap: Buffer.from([248, 198, 158, 145, 225, 117, 135, 200]),
  claimCreatorFees: Buffer.from([0, 23, 125, 234, 156, 118, 134, 89]),
};

const POOL_SEED = Buffer.from("pool");
const LP_MINT_SEED = Buffer.from("lp");

const POOL_LEN = 245;

function conn(): Connection {
  return new Connection(SWAP_RPC, "confirmed");
}

export function sortMints(x: PublicKey, y: PublicKey): [PublicKey, PublicKey] {
  return Buffer.compare(x.toBuffer(), y.toBuffer()) < 0 ? [x, y] : [y, x];
}

export function poolPda(mintX: PublicKey, mintY: PublicKey): PublicKey {
  const [a, b] = sortMints(mintX, mintY);
  return PublicKey.findProgramAddressSync(
    [POOL_SEED, a.toBuffer(), b.toBuffer()],
    POLYX_SWAP_PROGRAM_ID
  )[0];
}

export function lpMintPda(pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [LP_MINT_SEED, pool.toBuffer()],
    POLYX_SWAP_PROGRAM_ID
  )[0];
}

function ata(mint: PublicKey, owner: PublicKey, tokenProgram: PublicKey, offCurve = false): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, offCurve, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID);
}

function u64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n, 0);
  return b;
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
}

export interface PoolState {
  address: string;
  mintA: string;
  mintB: string;
  vaultA: string;
  vaultB: string;
  lpMint: string;
  reserveA: bigint;
  reserveB: bigint;
  lpSupply: bigint;
  creator: string;
  creatorFeesA: bigint;
  creatorFeesB: bigint;
  creatorFeeBps: number;
  decimalsA: number;
  decimalsB: number;
}

export function decodePool(address: PublicKey, data: Buffer): PoolState | null {
  if (data.length < POOL_LEN) return null;
  const key = (at: number) => new PublicKey(data.subarray(at, at + 32)).toBase58();
  return {
    address: address.toBase58(),
    mintA: key(8),
    mintB: key(40),
    vaultA: key(72),
    vaultB: key(104),
    lpMint: key(136),
    reserveA: data.readBigUInt64LE(168),
    reserveB: data.readBigUInt64LE(176),
    lpSupply: data.readBigUInt64LE(184),
    creator: key(192),
    creatorFeesA: data.readBigUInt64LE(224),
    creatorFeesB: data.readBigUInt64LE(232),
    creatorFeeBps: data.readUInt16LE(240),
    decimalsA: data[242],
    decimalsB: data[243],
  };
}

export async function getPool(mintX: string, mintY: string = WSOL_MINT.toBase58()): Promise<PoolState | null> {
  try {
    const address = poolPda(new PublicKey(mintX), new PublicKey(mintY));
    const info = await conn().getAccountInfo(address);
    if (!info) return null;
    return decodePool(address, info.data);
  } catch {
    return null;
  }
}

export const getSolPool = (mint: string) => getPool(mint, WSOL_MINT.toBase58());

export interface SwapQuote {
  amountIn: bigint;
  creatorFee: bigint;
  lpFee: bigint;
  amountOut: bigint;
  priceImpact: number;
  feeBps: number;
}

/**
 * Mirror of polyx_swap::math::quote. The LP fee stays in the reserves instead of
 * being paid out, so it is withheld from what the curve prices against — that is
 * how an LP position earns. Keep this in step with the program and with
 * launchpad/jupiter, or the number shown is not the number filled.
 */
export function quoteSwap(amountIn: bigint, pool: PoolState, inputIsA: boolean): SwapQuote | null {
  if (amountIn <= BigInt(0)) return null;
  const reserveIn = inputIsA ? pool.reserveA : pool.reserveB;
  const reserveOut = inputIsA ? pool.reserveB : pool.reserveA;
  if (reserveIn <= BigInt(0) || reserveOut <= BigInt(0)) return null;

  // Fees round UP, as the program does.
  const bps = BigInt(10000);
  const ceil = (x: bigint, b: number) => (b === 0 ? BigInt(0) : (x * BigInt(b) + bps - BigInt(1)) / bps);
  const creatorFee = ceil(amountIn, pool.creatorFeeBps);
  const lpFee = ceil(amountIn, LP_FEE_BPS);
  const pricedIn = amountIn - creatorFee - lpFee;
  if (pricedIn <= BigInt(0)) return null;

  const amountOut = (pricedIn * reserveOut) / (reserveIn + pricedIn);
  if (amountOut <= BigInt(0) || amountOut >= reserveOut) return null;

  const spotOut = Number(pricedIn) * (Number(reserveOut) / Number(reserveIn));
  const priceImpact = spotOut > 0 ? Math.max(0, 1 - Number(amountOut) / spotOut) : 0;

  return {
    amountIn, creatorFee, lpFee, amountOut, priceImpact,
    feeBps: pool.creatorFeeBps + LP_FEE_BPS,
  };
}

export function poolPrice(pool: PoolState): number {
  if (pool.reserveA === BigInt(0)) return 0;
  const a = Number(pool.reserveA) / 10 ** pool.decimalsA;
  const b = Number(pool.reserveB) / 10 ** pool.decimalsB;
  return a > 0 ? b / a : 0;
}

async function tokenProgramOf(connection: Connection, mint: PublicKey): Promise<PublicKey> {
  if (mint.equals(WSOL_MINT)) return TOKEN_PROGRAM_ID;
  const info = await connection.getAccountInfo(mint);
  if (!info) throw new Error(`Mint ${mint.toBase58()} does not exist on ${SWAP_CLUSTER}.`);
  return info.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
}

interface PairContext {
  pool: PublicKey;
  mintA: PublicKey;
  mintB: PublicKey;
  programA: PublicKey;
  programB: PublicKey;
  vaultA: PublicKey;
  vaultB: PublicKey;
  lpMint: PublicKey;
}

async function pairContext(connection: Connection, mintX: PublicKey, mintY: PublicKey): Promise<PairContext> {
  const [mintA, mintB] = sortMints(mintX, mintY);
  const [programA, programB] = await Promise.all([
    tokenProgramOf(connection, mintA),
    tokenProgramOf(connection, mintB),
  ]);
  const pool = poolPda(mintA, mintB);
  return {
    pool,
    mintA,
    mintB,
    programA,
    programB,
    vaultA: ata(mintA, pool, programA, true),
    vaultB: ata(mintB, pool, programB, true),
    lpMint: lpMintPda(pool),
  };
}

const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const sg = (pubkey: PublicKey, isWritable = true) => ({ pubkey, isSigner: true, isWritable });

const curvePda = (mint: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("bonding_curve"), mint.toBuffer()], POLYX_SWAP_PROGRAM_ID)[0];

const poolMetas = (c: PairContext) =>
  [rw(c.pool), ro(c.mintA), ro(c.mintB), rw(c.lpMint), rw(c.vaultA), rw(c.vaultB)];
const tpMetas = (c: PairContext) => [ro(c.programA), ro(c.programB), ro(TOKEN_PROGRAM_ID)];
const tailMetas = [ro(ASSOCIATED_TOKEN_PROGRAM_ID), ro(SystemProgram.programId)];

function swapIx(
  c: PairContext, user: PublicKey, userA: PublicKey, userB: PublicKey,
  amountIn: bigint, minOut: bigint, aToB: boolean
): TransactionInstruction {
  return new TransactionInstruction({
    programId: POLYX_SWAP_PROGRAM_ID,
    keys: [
      rw(c.pool), ro(c.mintA), ro(c.mintB), rw(c.vaultA), rw(c.vaultB),
      rw(userA), rw(userB), sg(user, false),
      ro(c.programA), ro(c.programB),
    ],
    data: Buffer.concat([DISC.swap, u64(amountIn), u64(minOut), Buffer.from([aToB ? 1 : 0])]),
  });
}

function liquidityKeys(
  c: PairContext, user: PublicKey, payer: PublicKey,
  userA: PublicKey, userB: PublicKey, userLp: PublicKey
) {
  return [
    ...poolMetas(c),
    rw(userA), rw(userB), rw(userLp),
    sg(user, false), sg(payer),
    ...tpMetas(c),
    ...tailMetas,
  ];
}

async function sign(connection: Connection, tx: Transaction, signers: Keypair[], payer: PublicKey) {
  tx.feePayer = payer;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.sign(...signers);
  await simulateOrThrow(connection, tx);
  const sig = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  await confirmByPolling(connection, sig, lastValidBlockHeight);
  return sig;
}

const explorer = (sig: string) =>
  `https://solscan.io/tx/${sig}${isLaunchpadMainnet() ? "" : `?cluster=${SWAP_CLUSTER}`}`;

function wrapSol(owner: PublicKey, lamports: bigint) {
  const account = ata(WSOL_MINT, owner, TOKEN_PROGRAM_ID);
  const pre: TransactionInstruction[] = [
    createAssociatedTokenAccountIdempotentInstruction(
      owner, account, owner, WSOL_MINT, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
    ),
  ];
  if (lamports > BigInt(0)) {
    pre.push(
      SystemProgram.transfer({ fromPubkey: owner, toPubkey: account, lamports }),
      createSyncNativeInstruction(account, TOKEN_PROGRAM_ID)
    );
  }
  const post = createCloseAccountInstruction(account, owner, owner, [], TOKEN_PROGRAM_ID);
  return { account, pre, post };
}

export interface SwapResult {
  signature: string;
  explorerUrl: string;
  amountOut: bigint;
}

export async function swapWithSol(
  mnemonic: string,
  mint: string,
  amount: number,
  direction: "solToToken" | "tokenToSol",
  slippageBps = 100
): Promise<SwapResult> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const coin = new PublicKey(mint);
    const c = await pairContext(connection, coin, WSOL_MINT);

    const info = await connection.getAccountInfo(c.pool);
    const pool = info && decodePool(c.pool, info.data);
    if (!pool) throw new Error("No PolyxSwap pool for this token yet.");

    const coinIsA = c.mintA.equals(coin);
    const coinDecimals = coinIsA ? pool.decimalsA : pool.decimalsB;
    const solToToken = direction === "solToToken";

    // 1% platform fee off the SOL side: out of the SOL a buy puts in, or out of the
    // SOL a sell is quoted to return (added after the swap, below).
    const grossSol = solToToken ? BigInt(Math.round(amount * 1e9)) : BigInt(0);
    const amountIn = solToToken
      ? netOfFee(grossSol)
      : BigInt(Math.round(amount * 10 ** coinDecimals));
    if (amountIn <= BigInt(0)) throw new Error("Enter an amount.");

    const inputIsA = solToToken ? !coinIsA : coinIsA;
    const quote = quoteSwap(amountIn, pool, inputIsA);
    if (!quote) throw new Error("This pool cannot fill a trade that size.");
    const minOut =
      (quote.amountOut * BigInt(10000 - Math.min(9999, Math.max(0, slippageBps)))) / BigInt(10000);

    const sol = wrapSol(wallet.publicKey, solToToken ? amountIn : BigInt(0));
    const coinProgram = coinIsA ? c.programA : c.programB;
    const coinAta = ata(coin, wallet.publicKey, coinProgram);

    const tx = new Transaction();
    tx.add(...sol.pre);
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(
        wallet.publicKey, coinAta, wallet.publicKey, coin, coinProgram, ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
    const userA = coinIsA ? coinAta : sol.account;
    const userB = coinIsA ? sol.account : coinAta;
    tx.add(swapIx(c, wallet.publicKey, userA, userB, amountIn, minOut, inputIsA));
    tx.add(sol.post);
    const fx = feeIx(wallet.publicKey, solToToken ? grossSol - amountIn : feeLamports(quote.amountOut));
    if (fx) tx.add(fx);

    const signature = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature, explorerUrl: explorer(signature), amountOut: quote.amountOut };
  } finally {
    secretKey.fill(0);
  }
}

type LiquidityKind = "add" | "remove";

async function liquidityTx(
  mnemonic: string, mint: string, kind: LiquidityKind, args: [bigint, bigint, bigint],
  wrapLamports: bigint
): Promise<{ signature: string; explorerUrl: string }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const coin = new PublicKey(mint);
    const c = await pairContext(connection, coin, WSOL_MINT);
    const info = await connection.getAccountInfo(c.pool);
    if (!info || !decodePool(c.pool, info.data)) {
      throw new Error("No PolyxSwap pool for this token yet.");
    }

    const coinIsA = c.mintA.equals(coin);
    const coinProgram = coinIsA ? c.programA : c.programB;
    const coinAta = ata(coin, wallet.publicKey, coinProgram);
    const sol = wrapSol(wallet.publicKey, wrapLamports);

    const tx = new Transaction()
      .add(...sol.pre)
      .add(
        createAssociatedTokenAccountIdempotentInstruction(
          wallet.publicKey, coinAta, wallet.publicKey, coin, coinProgram, ASSOCIATED_TOKEN_PROGRAM_ID
        )
      )
      .add(
        new TransactionInstruction({
          programId: POLYX_SWAP_PROGRAM_ID,
          keys: liquidityKeys(
            c, wallet.publicKey, wallet.publicKey,
            coinIsA ? coinAta : sol.account,
            coinIsA ? sol.account : coinAta,
            ata(c.lpMint, wallet.publicKey, TOKEN_PROGRAM_ID)
          ),
          data: Buffer.concat([
            kind === "add" ? DISC.addLiquidity : DISC.removeLiquidity,
            u64(args[0]), u64(args[1]), u64(args[2]),
          ]),
        })
      )
      .add(sol.post);

    const signature = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature, explorerUrl: explorer(signature) };
  } finally {
    secretKey.fill(0);
  }
}

export async function addLiquidity(mnemonic: string, mint: string, maxSol: number, maxToken: number) {
  const pool = await getSolPool(mint);
  if (!pool) throw new Error("No PolyxSwap pool for this token yet.");
  const coinIsA = pool.mintA === mint;
  const solAmount = BigInt(Math.round(maxSol * 1e9));
  const tokenAmount = BigInt(Math.round(maxToken * 10 ** (coinIsA ? pool.decimalsA : pool.decimalsB)));
  if (solAmount <= BigInt(0) || tokenAmount <= BigInt(0)) {
    throw new Error("Both sides need an amount; the pool takes them in its own ratio.");
  }
  const [maxA, maxB] = coinIsA ? [tokenAmount, solAmount] : [solAmount, tokenAmount];
  return liquidityTx(mnemonic, mint, "add", [maxA, maxB, BigInt(0)], solAmount);
}

export async function removeLiquidity(mnemonic: string, mint: string, lpAmount: number) {
  const lp = BigInt(Math.round(lpAmount * 1e6));
  if (lp <= BigInt(0)) throw new Error("Enter an amount of LP to withdraw.");
  return liquidityTx(mnemonic, mint, "remove", [lp, BigInt(0), BigInt(0)], BigInt(0));
}

export async function getLpBalance(owner: string, mint: string): Promise<number> {
  try {
    const connection = conn();
    const pool = poolPda(new PublicKey(mint), WSOL_MINT);
    const account = ata(lpMintPda(pool), new PublicKey(owner), TOKEN_PROGRAM_ID);
    const bal = await connection.getTokenAccountBalance(account);
    return Number(bal.value.amount) / 1e6;
  } catch {
    return 0;
  }
}

/**
 * Open a pool and make its first deposit in one transaction, as the program now
 * requires: no pool ever exists empty. Amounts are raw base units for each mint.
 * The connected wallet is the creator, signs, and deposits. A wSOL side is
 * wrapped from SOL first and the leftover unwrapped after.
 */
export async function createPool(
  mnemonic: string, mintX: string, mintY: string, amountX: bigint, amountY: bigint,
  creatorFeeBps = 0, minLp = BigInt(0)
): Promise<{ signature: string; explorerUrl: string; pool: string }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const bps = Math.max(0, Math.min(MAX_CREATOR_FEE_BPS, Math.round(creatorFeeBps)));
    if (amountX <= BigInt(0) || amountY <= BigInt(0)) throw new Error("Both sides need an amount.");
    const x = new PublicKey(mintX);
    const c = await pairContext(connection, x, new PublicKey(mintY));
    if (await connection.getAccountInfo(c.pool)) {
      throw new Error("A pool for this pair already exists.");
    }
    const xIsA = c.mintA.equals(x);
    const [amountA, amountB] = xIsA ? [amountX, amountY] : [amountY, amountX];

    const tx = new Transaction();
    let unwrap: TransactionInstruction | null = null;
    const userSide = (mint: PublicKey, program: PublicKey, amount: bigint) => {
      if (mint.equals(WSOL_MINT)) {
        const sol = wrapSol(wallet.publicKey, amount);
        tx.add(...sol.pre);
        unwrap = sol.post;
        return sol.account;
      }
      const account = ata(mint, wallet.publicKey, program);
      tx.add(createAssociatedTokenAccountIdempotentInstruction(
        wallet.publicKey, account, wallet.publicKey, mint, program, ASSOCIATED_TOKEN_PROGRAM_ID
      ));
      return account;
    };
    const userA = userSide(c.mintA, c.programA, amountA);
    const userB = userSide(c.mintB, c.programB, amountB);
    // The program requires the pool's two vaults to exist already; create them
    // here (a no-op if someone already did).
    for (const [vault, mint, program] of [
      [c.vaultA, c.mintA, c.programA],
      [c.vaultB, c.mintB, c.programB],
    ] as const) {
      tx.add(createAssociatedTokenAccountIdempotentInstruction(
        wallet.publicKey, vault, c.pool, mint, program, ASSOCIATED_TOKEN_PROGRAM_ID
      ));
    }

    tx.add(
      new TransactionInstruction({
        programId: POLYX_SWAP_PROGRAM_ID,
        keys: [
          // CreatePool (nested)
          ...poolMetas(c),
          ro(wallet.publicKey),
          sg(wallet.publicKey),
          ...tpMetas(c),
          ...tailMetas,
          // The program refuses a pool for a Polyx launch coin; these let it check.
          ro(curvePda(c.mintA)),
          ro(curvePda(c.mintB)),
          // NewPool
          rw(userA),
          rw(userB),
          ro(c.lpMint),
          ro(TOKEN_PROGRAM_ID),
          sg(wallet.publicKey),
          ...tailMetas,
          rw(ata(c.lpMint, wallet.publicKey, TOKEN_PROGRAM_ID)),
        ],
        data: Buffer.concat([DISC.createPool, u16(bps), u64(amountA), u64(amountB), u64(minLp)]),
      })
    );
    if (unwrap) tx.add(unwrap);

    const signature = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature, explorerUrl: explorer(signature), pool: c.pool.toBase58() };
  } finally {
    secretKey.fill(0);
  }
}

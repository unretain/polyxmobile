/**
 * PolyxSwap client: our own AMM, zero protocol fees.
 *
 * Built straight against the Anchor program in launchpad/programs/polyx-swap
 * rather than through @coral-xyz/anchor, so the app ships no extra runtime.
 * Instruction data is an 8-byte Anchor discriminator plus borsh args, and the
 * account lists are taken from the Rust structs.
 *
 * SOL is wrapped SOL here, because PolyxSwap is a token/token AMM -- that is
 * what makes it routable by an aggregator instead of a SOL-only side pocket.
 * Every helper below hides the wrapping: a swap that spends SOL opens a wSOL
 * account, funds it, syncs it, swaps, and closes it again in one transaction,
 * so a failure anywhere leaves no stranded wSOL behind.
 *
 * The only fee a pool can charge is the creator fee its opener chose (0-500
 * bps), paid to that creator. Polyx takes nothing.
 */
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

export const POLYX_SWAP_PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_POLYX_SWAP_PROGRAM || "95FPuPeiECjEgNNPpix3gf6Q6FyBesidGm9yos7szFA"
);

/** PolyxSwap ships alongside the launchpad, so it lives on the same cluster. */
export const SWAP_RPC = LAUNCHPAD_RPC;
export const SWAP_CLUSTER = LAUNCHPAD_CLUSTER;

export const WSOL_MINT = NATIVE_MINT;

/** Program-enforced ceiling on a pool's creator fee. */
export const MAX_CREATOR_FEE_BPS = 500;

/** Anchor discriminators: sha256("global:<snake_case_name>")[0..8]. */
const DISC = {
  createPool: Buffer.from([233, 146, 209, 142, 207, 104, 64, 188]),
  addLiquidity: Buffer.from([181, 157, 89, 67, 143, 182, 52, 72]),
  removeLiquidity: Buffer.from([80, 85, 209, 72, 24, 206, 177, 108]),
  swap: Buffer.from([248, 198, 158, 145, 225, 117, 135, 200]),
  claimCreatorFees: Buffer.from([0, 23, 125, 234, 156, 118, 134, 89]),
};

const POOL_SEED = Buffer.from("pool");
const LP_MINT_SEED = Buffer.from("lp");

/** Pool::LEN in the program. */
const POOL_LEN = 245;

function conn(): Connection {
  return new Connection(SWAP_RPC, "confirmed");
}

/**
 * Canonical pair order: bytewise ascending. The pool address is a function of
 * the sorted pair, so this is what stops one pair ending up as two pools with
 * half the depth in each.
 */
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
  /** Tradable reserves. Excludes creator fees that have accrued but not been claimed. */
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

/** Decode a Pool account. Offsets mirror the Rust struct. */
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

/** Read the pool for a pair. Returns null when no pool has been opened. */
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

/** The pool for a coin against wrapped SOL, which is how launches graduate. */
export const getSolPool = (mint: string) => getPool(mint, WSOL_MINT.toBase58());

export interface SwapQuote {
  amountIn: bigint;
  /** What the creator of the pool takes, in the input token. */
  creatorFee: bigint;
  amountOut: bigint;
  /** Price impact as a fraction, e.g. 0.031 for 3.1%. */
  priceImpact: number;
  feeBps: number;
}

/**
 * Quote a swap exactly as the program computes it: fee off the input first,
 * then constant product on the net. Any divergence here shows up as a failed
 * slippage check on-chain, so this mirrors polyx_swap::math deliberately.
 */
export function quoteSwap(amountIn: bigint, pool: PoolState, inputIsA: boolean): SwapQuote | null {
  if (amountIn <= BigInt(0)) return null;
  const reserveIn = inputIsA ? pool.reserveA : pool.reserveB;
  const reserveOut = inputIsA ? pool.reserveB : pool.reserveA;
  if (reserveIn <= BigInt(0) || reserveOut <= BigInt(0)) return null;

  const creatorFee = (amountIn * BigInt(pool.creatorFeeBps)) / BigInt(10000);
  const netIn = amountIn - creatorFee;
  if (netIn <= BigInt(0)) return null;

  const amountOut = (netIn * reserveOut) / (reserveIn + netIn);
  // The program refuses a swap that would empty the other side.
  if (amountOut <= BigInt(0) || amountOut >= reserveOut) return null;

  // Against the spot price before the trade, which is what "impact" means here.
  const spotOut = Number(netIn) * (Number(reserveOut) / Number(reserveIn));
  const priceImpact = spotOut > 0 ? Math.max(0, 1 - Number(amountOut) / spotOut) : 0;

  return { amountIn, creatorFee, amountOut, priceImpact, feeBps: pool.creatorFeeBps };
}

/** Human-readable price of one unit of A in units of B. */
export function poolPrice(pool: PoolState): number {
  if (pool.reserveA === BigInt(0)) return 0;
  const a = Number(pool.reserveA) / 10 ** pool.decimalsA;
  const b = Number(pool.reserveB) / 10 ** pool.decimalsB;
  return a > 0 ? b / a : 0;
}

/**
 * Which token program a mint lives on. Launch mints are Token-2022, wSOL is
 * legacy, and a pool can hold one of each -- so this is read, never assumed.
 */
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

function swapIx(
  c: PairContext, user: PublicKey, userA: PublicKey, userB: PublicKey,
  amountIn: bigint, minOut: bigint, aToB: boolean
): TransactionInstruction {
  return new TransactionInstruction({
    programId: POLYX_SWAP_PROGRAM_ID,
    // Order matches the Rust `Swap` struct exactly.
    keys: [
      { pubkey: c.pool, isSigner: false, isWritable: true },
      { pubkey: c.mintA, isSigner: false, isWritable: false },
      { pubkey: c.mintB, isSigner: false, isWritable: false },
      { pubkey: c.vaultA, isSigner: false, isWritable: true },
      { pubkey: c.vaultB, isSigner: false, isWritable: true },
      { pubkey: userA, isSigner: false, isWritable: true },
      { pubkey: userB, isSigner: false, isWritable: true },
      { pubkey: user, isSigner: true, isWritable: false },
      { pubkey: c.programA, isSigner: false, isWritable: false },
      { pubkey: c.programB, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([DISC.swap, u64(amountIn), u64(minOut), Buffer.from([aToB ? 1 : 0])]),
  });
}

function liquidityKeys(
  c: PairContext, user: PublicKey, payer: PublicKey,
  userA: PublicKey, userB: PublicKey, userLp: PublicKey
) {
  // Order matches the Rust `Liquidity` struct exactly.
  return [
    { pubkey: c.pool, isSigner: false, isWritable: true },
    { pubkey: c.mintA, isSigner: false, isWritable: false },
    { pubkey: c.mintB, isSigner: false, isWritable: false },
    { pubkey: c.lpMint, isSigner: false, isWritable: true },
    { pubkey: c.vaultA, isSigner: false, isWritable: true },
    { pubkey: c.vaultB, isSigner: false, isWritable: true },
    { pubkey: userA, isSigner: false, isWritable: true },
    { pubkey: userB, isSigner: false, isWritable: true },
    { pubkey: userLp, isSigner: false, isWritable: true },
    { pubkey: ata(c.lpMint, c.pool, TOKEN_PROGRAM_ID, true), isSigner: false, isWritable: true },
    { pubkey: user, isSigner: true, isWritable: false },
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: c.programA, isSigner: false, isWritable: false },
    { pubkey: c.programB, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
}

async function sign(connection: Connection, tx: Transaction, signers: Keypair[], payer: PublicKey) {
  tx.feePayer = payer;
  tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(...signers);
  const sig = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  await connection.confirmTransaction(sig, "confirmed");
  return sig;
}

const explorer = (sig: string) =>
  `https://solscan.io/tx/${sig}${isLaunchpadMainnet() ? "" : `?cluster=${SWAP_CLUSTER}`}`;

/**
 * Instructions that give `owner` a funded wSOL account, plus the instruction
 * that closes it again. `lamports` is how much SOL to wrap (0 when the wSOL is
 * only a destination). The close is always returned: it both unwraps proceeds
 * and reclaims the account's rent, so a swap never leaves wSOL stranded.
 */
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

/**
 * Swap SOL for a token, or a token for SOL, through the coin's PolyxSwap pool.
 *
 * `slippageBps` is applied to the quote to set the on-chain minimum, so a pool
 * that moves between quoting and landing fails the trade rather than filling it
 * at a worse price.
 */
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

    const amountIn = solToToken
      ? BigInt(Math.round(amount * 1e9))
      : BigInt(Math.round(amount * 10 ** coinDecimals));
    if (amountIn <= BigInt(0)) throw new Error("Enter an amount.");

    // Input side A? SOL is side A exactly when the coin is not.
    const inputIsA = solToToken ? !coinIsA : coinIsA;
    const quote = quoteSwap(amountIn, pool, inputIsA);
    if (!quote) throw new Error("This pool cannot fill a trade that size.");
    const minOut =
      (quote.amountOut * BigInt(10000 - Math.min(9999, Math.max(0, slippageBps)))) / BigInt(10000);

    // Wrap only what is being spent; a token sell still needs the account so
    // the proceeds have somewhere to land before being unwrapped.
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
    // Unwrap last: on a buy this reclaims the wSOL account's rent, on a sell it
    // is how the user actually receives their SOL.
    tx.add(sol.post);

    const signature = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature, explorerUrl: explorer(signature), amountOut: quote.amountOut };
  } finally {
    secretKey.fill(0);
  }
}

/**
 * Add liquidity to a coin's SOL pool. `maxSol` / `maxToken` are ceilings: the
 * program scales the deposit down to the pool's current ratio, so adding
 * liquidity can never move the price.
 */
export async function addLiquidity(
  mnemonic: string, mint: string, maxSol: number, maxToken: number
): Promise<{ signature: string; explorerUrl: string }> {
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
    const solAmount = BigInt(Math.round(maxSol * 1e9));
    const tokenAmount = BigInt(Math.round(maxToken * 10 ** coinDecimals));
    if (solAmount <= BigInt(0) || tokenAmount <= BigInt(0)) {
      throw new Error("Both sides need an amount; the pool takes them in its own ratio.");
    }

    const sol = wrapSol(wallet.publicKey, solAmount);
    const coinProgram = coinIsA ? c.programA : c.programB;
    const coinAta = ata(coin, wallet.publicKey, coinProgram);
    const userLp = ata(c.lpMint, wallet.publicKey, TOKEN_PROGRAM_ID);

    const tx = new Transaction();
    tx.add(...sol.pre);
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(
        wallet.publicKey, coinAta, wallet.publicKey, coin, coinProgram, ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
    const [maxA, maxB] = coinIsA ? [tokenAmount, solAmount] : [solAmount, tokenAmount];
    tx.add(
      new TransactionInstruction({
        programId: POLYX_SWAP_PROGRAM_ID,
        keys: liquidityKeys(
          c, wallet.publicKey, wallet.publicKey,
          coinIsA ? coinAta : sol.account,
          coinIsA ? sol.account : coinAta,
          userLp
        ),
        data: Buffer.concat([DISC.addLiquidity, u64(maxA), u64(maxB), u64(BigInt(0))]),
      })
    );
    // Whatever the ratio did not take comes back as SOL.
    tx.add(sol.post);

    const signature = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature, explorerUrl: explorer(signature) };
  } finally {
    secretKey.fill(0);
  }
}

/** Burn LP and take back a proportional slice of both sides. */
export async function removeLiquidity(
  mnemonic: string, mint: string, lpAmount: number
): Promise<{ signature: string; explorerUrl: string }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const coin = new PublicKey(mint);
    const c = await pairContext(connection, coin, WSOL_MINT);
    const info = await connection.getAccountInfo(c.pool);
    const pool = info && decodePool(c.pool, info.data);
    if (!pool) throw new Error("No PolyxSwap pool for this token yet.");

    // LP is minted at 6 decimals by the program.
    const lp = BigInt(Math.round(lpAmount * 1e6));
    if (lp <= BigInt(0)) throw new Error("Enter an amount of LP to withdraw.");

    const coinIsA = c.mintA.equals(coin);
    const coinProgram = coinIsA ? c.programA : c.programB;
    const coinAta = ata(coin, wallet.publicKey, coinProgram);
    const sol = wrapSol(wallet.publicKey, BigInt(0));
    const userLp = ata(c.lpMint, wallet.publicKey, TOKEN_PROGRAM_ID);

    const tx = new Transaction();
    tx.add(...sol.pre);
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(
        wallet.publicKey, coinAta, wallet.publicKey, coin, coinProgram, ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
    tx.add(
      new TransactionInstruction({
        programId: POLYX_SWAP_PROGRAM_ID,
        keys: liquidityKeys(
          c, wallet.publicKey, wallet.publicKey,
          coinIsA ? coinAta : sol.account,
          coinIsA ? sol.account : coinAta,
          userLp
        ),
        data: Buffer.concat([DISC.removeLiquidity, u64(lp), u64(BigInt(0)), u64(BigInt(0))]),
      })
    );
    tx.add(sol.post);

    const signature = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature, explorerUrl: explorer(signature) };
  } finally {
    secretKey.fill(0);
  }
}

/** Your LP balance in a coin's SOL pool, in whole LP tokens. */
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
 * Open a pool for an arbitrary pair. PolyxSwap does not care where a pool came
 * from, so this is how a pair that never went through the launchpad gets one.
 * Whoever opens it is recorded as its creator and picks its fee, once.
 */
export async function createPool(
  mnemonic: string, mintX: string, mintY: string, creatorFeeBps = 0
): Promise<{ signature: string; explorerUrl: string; pool: string }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const bps = Math.max(0, Math.min(MAX_CREATOR_FEE_BPS, Math.round(creatorFeeBps)));
    const c = await pairContext(connection, new PublicKey(mintX), new PublicKey(mintY));
    if (await connection.getAccountInfo(c.pool)) {
      throw new Error("A pool for this pair already exists.");
    }

    const tx = new Transaction().add(
      new TransactionInstruction({
        programId: POLYX_SWAP_PROGRAM_ID,
        // Order matches the Rust `CreatePool` struct exactly.
        keys: [
          { pubkey: c.pool, isSigner: false, isWritable: true },
          { pubkey: c.mintA, isSigner: false, isWritable: false },
          { pubkey: c.mintB, isSigner: false, isWritable: false },
          { pubkey: c.lpMint, isSigner: false, isWritable: true },
          { pubkey: c.vaultA, isSigner: false, isWritable: true },
          { pubkey: c.vaultB, isSigner: false, isWritable: true },
          { pubkey: wallet.publicKey, isSigner: false, isWritable: false },
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: c.programA, isSigner: false, isWritable: false },
          { pubkey: c.programB, isSigner: false, isWritable: false },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: Buffer.concat([DISC.createPool, u16(bps)]),
      })
    );

    const signature = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature, explorerUrl: explorer(signature), pool: c.pool.toBase58() };
  } finally {
    secretKey.fill(0);
  }
}

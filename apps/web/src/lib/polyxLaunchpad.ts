import { feeIx, feeLamports, netOfFee } from "./platformFee";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { deriveKeypairFromMnemonic } from "./mobileWallet";
import { confirmByPolling, simulateOrThrow } from "./txErrors";

export const LAUNCHPAD_PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_POLYX_LAUNCHPAD_PROGRAM || "CCkwT5o6ieiyxuJvMJNtmrVe1tBwKU7sK47QLCnfTgL4"
);

export const LAUNCHPAD_RPC =
  process.env.NEXT_PUBLIC_POLYX_LAUNCHPAD_RPC || "https://api.devnet.solana.com";

export const LAUNCHPAD_CLUSTER =
  process.env.NEXT_PUBLIC_POLYX_LAUNCHPAD_CLUSTER || "devnet";

export const isLaunchpadMainnet = () => LAUNCHPAD_CLUSTER === "mainnet";

const DECIMALS = 6;

export const MAX_CREATOR_FEE_BPS = 500;

const DISC = {
  create: Buffer.from([24, 30, 200, 40, 5, 28, 7, 119]),
  buy: Buffer.from([102, 6, 61, 18, 1, 218, 235, 234]),
  sell: Buffer.from([51, 230, 133, 164, 1, 127, 131, 173]),
  claimCurveFees: Buffer.from([67, 48, 233, 11, 25, 119, 172, 15]),
};

const GLOBAL_SEED = Buffer.from("global");
const CURVE_SEED = Buffer.from("bonding_curve");

function conn(): Connection {
  return new Connection(LAUNCHPAD_RPC, "confirmed");
}

export function globalPda(): PublicKey {
  return PublicKey.findProgramAddressSync([GLOBAL_SEED], LAUNCHPAD_PROGRAM_ID)[0];
}

export function curvePda(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([CURVE_SEED, mint.toBuffer()], LAUNCHPAD_PROGRAM_ID)[0];
}

/** Anchor's #[event_cpi] authority. create, buy and sell take it, then the
 *  program itself, as their last two accounts. */
export function eventAuthorityPda(): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], LAUNCHPAD_PROGRAM_ID)[0];
}

function ata(mint: PublicKey, owner: PublicKey, offCurve = false): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, offCurve, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
}

function borshString(s: string): Buffer {
  const body = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  return Buffer.concat([len, body]);
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
}

function u64(n: bigint | number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(Math.trunc(Number(n))), 0);
  return b;
}

export interface CurveState {
  mint: string;
  creator: string;
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
  creatorFeeBps: number;
  /** Creator fees sitting on the curve, withdrawable with claimCurveFees. */
  creatorFeeAccrued: bigint;
}

export async function getCurve(mint: string): Promise<CurveState | null> {
  try {
    const info = await conn().getAccountInfo(curvePda(new PublicKey(mint)));
    if (!info || info.data.length < 8 + 32 + 32 + 40 + 1 + 2 + 1) return null;
    const d = info.data;
    let o = 8;
    const mintKey = new PublicKey(d.subarray(o, o + 32)); o += 32;
    const creator = new PublicKey(d.subarray(o, o + 32)); o += 32;
    const read = () => { const v = d.readBigUInt64LE(o); o += 8; return v; };
    const virtualTokenReserves = read();
    const virtualSolReserves = read();
    const realTokenReserves = read();
    const realSolReserves = read();
    const tokenTotalSupply = read();
    // complete(1) creatorFeeBps(2) migrationPrepared(1) bump(1)
    // graduationSolLamports(8) then creatorFeeAccrued(8) at the tail.
    const accruedOff = o + 13;
    return {
      mint: mintKey.toBase58(),
      creator: creator.toBase58(),
      virtualTokenReserves, virtualSolReserves,
      realTokenReserves, realSolReserves, tokenTotalSupply,
      complete: d[o] === 1,
      creatorFeeBps: d.readUInt16LE(o + 1),
      creatorFeeAccrued: d.length >= accruedOff + 8 ? d.readBigUInt64LE(accruedOff) : BigInt(0),
    };
  } catch {
    return null;
  }
}

const BPS = BigInt(10000);
const ZERO = BigInt(0);
const ONE = BigInt(1);

/** ceil(amount * bps / 10000): the program rounds every fee up. */
export function feeCeil(amount: bigint, bps: number): bigint {
  if (bps === 0) return ZERO;
  return (amount * BigInt(bps) + BPS - ONE) / BPS;
}

/** The program's buy split (pump's): the curve gets floor(sent * 10000 /
 *  (10000 + bps)) and the fee is bps of that, rounded up, charged on top. */
export function splitBuy(solIn: bigint, bps: number): { curveIn: bigint; fee: bigint } {
  let curveIn = (solIn * BPS) / (BPS + BigInt(bps));
  const fee = feeCeil(curveIn, bps);
  if (curveIn + fee > solIn) curveIn -= curveIn + fee - solIn;
  return { curveIn, fee };
}

export function quoteTokensOut(solIn: number, c: CurveState): number {
  const gross = BigInt(Math.round(solIn * 1e9));
  const sIn = splitBuy(gross, c.creatorFeeBps).curveIn;
  if (sIn <= ZERO) return 0;
  const k = c.virtualSolReserves * c.virtualTokenReserves;
  const newSol = c.virtualSolReserves + sIn;
  // Match the program: round the remaining reserve up so the quote rounds down.
  // A client that rounded the other way would show a token figure the curve will
  // not actually pay, so every buy would look like it slipped by one unit.
  const newTok = (k + newSol - BigInt(1)) / newSol;
  let out = c.virtualTokenReserves - newTok;
  if (out > c.realTokenReserves) out = c.realTokenReserves;
  return Number(out) / 10 ** DECIMALS;
}

/** SOL a sale of `tokenIn` pays the seller, after the creator fee. Mirrors the
 *  program's sell: the curve pays floor(vSol - ceil(k / (vTok + in))), the fee is
 *  taken out of that, rounded up. 0 when the curve cannot cover the sale. */
export function quoteSolOut(tokenIn: number, c: CurveState): number {
  const tIn = BigInt(Math.floor(tokenIn * 10 ** DECIMALS));
  if (tIn <= ZERO) return 0;
  const k = c.virtualSolReserves * c.virtualTokenReserves;
  const newTok = c.virtualTokenReserves + tIn;
  const newSol = (k + newTok - ONE) / newTok;
  const solOut = c.virtualSolReserves - newSol;
  if (solOut <= ZERO || solOut > c.realSolReserves) return 0;
  const net = solOut - feeCeil(solOut, c.creatorFeeBps);
  return net > ZERO ? Number(net) / 1e9 : 0;
}

/** Spot price in SOL per whole token. */
export function curvePriceSol(c: CurveState): number {
  if (c.virtualTokenReserves <= ZERO) return 0;
  return (Number(c.virtualSolReserves) / 1e9) / (Number(c.virtualTokenReserves) / 10 ** DECIMALS);
}

const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const sg = (pubkey: PublicKey, isWritable = true) => ({ pubkey, isSigner: true, isWritable });

function createIx(
  mint: PublicKey, creator: PublicKey,
  name: string, symbol: string, uri: string, creatorFeeBps: number
): TransactionInstruction {
  const curve = curvePda(mint);
  return new TransactionInstruction({
    programId: LAUNCHPAD_PROGRAM_ID,
    keys: [
      ro(globalPda()),
      sg(mint),
      rw(curve),
      rw(ata(mint, curve, true)),
      sg(creator),
      ro(TOKEN_2022_PROGRAM_ID),
      ro(ASSOCIATED_TOKEN_PROGRAM_ID),
      ro(SystemProgram.programId),
      ro(SYSVAR_RENT_PUBKEY),
      ro(eventAuthorityPda()),
      ro(LAUNCHPAD_PROGRAM_ID),
    ],
    data: Buffer.concat([
      DISC.create, borshString(name), borshString(symbol), borshString(uri),
      u16(creatorFeeBps),
    ]),
  });
}

function tradeIx(
  kind: "buy" | "sell", mint: PublicKey, user: PublicKey,
  creator: PublicKey, amount: bigint, minOut: bigint
): TransactionInstruction {
  const curve = curvePda(mint);
  return new TransactionInstruction({
    programId: LAUNCHPAD_PROGRAM_ID,
    keys: [
      ro(globalPda()),
      rw(curve),
      ro(mint),
      rw(ata(mint, curve, true)),
      rw(ata(mint, user)),
      sg(user),
      ro(creator),
      ro(TOKEN_2022_PROGRAM_ID),
      ro(SystemProgram.programId),
      ro(eventAuthorityPda()),
      ro(LAUNCHPAD_PROGRAM_ID),
    ],
    data: Buffer.concat([DISC[kind], u64(amount), u64(minOut)]),
  });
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

/** The program refuses a buy with no minimum. Quote it and allow `slippage`
 *  (0.05 = 5%), never below one base unit. */
function minTokensFor(solIn: number, c: CurveState, slippage: number): bigint {
  const quoted = BigInt(Math.floor(quoteTokensOut(solIn, c) * 10 ** DECIMALS));
  const min = (quoted * BigInt(Math.floor((1 - slippage) * 10000))) / BPS;
  return min > ZERO ? min : ONE;
}

const explorer = (sig: string) =>
  `https://solscan.io/tx/${sig}${isLaunchpadMainnet() ? "" : "?cluster=devnet"}`;

/** Every launch carries a first buy (there are no free, off-chain launches). */
export const MIN_DEV_BUY_SOL = 0.01;

/** A brand-new curve, as `create` will write it from the global config. Used to
 *  quote the first buy before the curve exists. */
async function freshCurveFromGlobal(
  connection: Connection, mint: PublicKey, creator: PublicKey, creatorFeeBps: number
): Promise<CurveState> {
  const info = await connection.getAccountInfo(globalPda());
  if (!info) throw new Error("The launchpad is not set up on this network.");
  const d = info.data;
  // Global: disc 8 | authority 32 | initialized 1 | decimals 1 | total supply 8
  //         | initial virtual token 8 | initial virtual SOL 8 | initial real token 8
  return {
    mint: mint.toBase58(),
    creator: creator.toBase58(),
    tokenTotalSupply: d.readBigUInt64LE(42),
    virtualTokenReserves: d.readBigUInt64LE(50),
    virtualSolReserves: d.readBigUInt64LE(58),
    realTokenReserves: d.readBigUInt64LE(66),
    realSolReserves: ZERO,
    complete: false,
    creatorFeeBps,
    creatorFeeAccrued: ZERO,
  };
}

export async function launchToken(
  mnemonic: string,
  meta: { name: string; symbol: string; uri: string; creatorFeeBps?: number },
  devBuySol: number
): Promise<{ signature: string; explorerUrl: string; mint: string; tokensOut: number; wallet: string }> {
  if (!(devBuySol >= MIN_DEV_BUY_SOL)) {
    throw new Error(`Initial buy must be at least ${MIN_DEV_BUY_SOL} SOL.`);
  }
  const creatorFeeBps = Math.max(0, Math.min(MAX_CREATOR_FEE_BPS, Math.round(meta.creatorFeeBps ?? 0)));
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  const mintKp = Keypair.generate();
  try {
    const connection = conn();
    const fresh = await freshCurveFromGlobal(connection, mintKp.publicKey, wallet.publicKey, creatorFeeBps);
    // Create and first buy in ONE transaction: a coin never exists without
    // its creator's buy, and nobody can slip a trade in between the two.
    const tx = new Transaction()
      .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }))
      .add(createIx(mintKp.publicKey, wallet.publicKey, meta.name, meta.symbol, meta.uri, creatorFeeBps))
      .add(createAssociatedTokenAccountInstruction(
        wallet.publicKey, ata(mintKp.publicKey, wallet.publicKey), wallet.publicKey, mintKp.publicKey,
        TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
      ))
      .add(tradeIx(
        "buy", mintKp.publicKey, wallet.publicKey, wallet.publicKey,
        BigInt(Math.round(devBuySol * 1e9)), minTokensFor(devBuySol, fresh, 0.1)
      ));
    const sig = await sign(connection, tx, [wallet, mintKp], wallet.publicKey);

    // The buy is the curve's first trade, in the create's own transaction, so the
    // quote is exactly what it filled.
    return {
      signature: sig, explorerUrl: explorer(sig), mint: mintKp.publicKey.toBase58(),
      tokensOut: quoteTokensOut(devBuySol, fresh), wallet: wallet.publicKey.toBase58(),
    };
  } finally {
    secretKey.fill(0);
  }
}

export async function buyOnCurve(
  mnemonic: string, mint: string, solIn: number, minTokenOut?: number, slippage = 0.05
): Promise<{ signature: string; explorerUrl: string }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const mintPk = new PublicKey(mint);
    const curve = await getCurve(mint);
    if (!curve) throw new Error("This mint has no Polyx bonding curve.");
    const creator = new PublicKey(curve.creator);
    const userAta = ata(mintPk, wallet.publicKey);
    const tx = new Transaction();
    if (!(await connection.getAccountInfo(userAta))) {
      tx.add(createAssociatedTokenAccountInstruction(
        wallet.publicKey, userAta, wallet.publicKey, mintPk,
        TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
      ));
    }
    // 1% platform fee comes out of the SOL put in; the curve gets the rest.
    const gross = BigInt(Math.round(solIn * 1e9));
    const net = netOfFee(gross);
    tx.add(tradeIx(
      "buy", mintPk, wallet.publicKey, creator,
      net,
      minTokenOut && minTokenOut > 0
        ? BigInt(Math.round(minTokenOut * 10 ** DECIMALS))
        : minTokensFor(Number(net) / 1e9, curve, slippage)
    ));
    const fx = feeIx(wallet.publicKey, gross - net);
    if (fx) tx.add(fx);
    const sig = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature: sig, explorerUrl: explorer(sig) };
  } finally {
    secretKey.fill(0);
  }
}

export async function sellOnCurve(
  mnemonic: string, mint: string, tokenIn: number, minSolOut = 0, slippage = 0.05
): Promise<{ signature: string; explorerUrl: string }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const mintPk = new PublicKey(mint);
    const curve = await getCurve(mint);
    if (!curve) throw new Error("This mint has no Polyx bonding curve.");
    // No floor given: take the quote less `slippage`, so a sale never fills at any price.
    const floor = minSolOut > 0 ? minSolOut : quoteSolOut(tokenIn, curve) * (1 - slippage);
    const tx = new Transaction().add(
      tradeIx("sell", mintPk, wallet.publicKey, new PublicKey(curve.creator),
        BigInt(Math.round(tokenIn * 10 ** DECIMALS)),
        BigInt(Math.floor(floor * 1e9)))
    );
    // 1% platform fee out of the SOL the sale is quoted to return.
    const fx = feeIx(wallet.publicKey, feeLamports(Math.floor(quoteSolOut(tokenIn, curve) * 1e9)));
    if (fx) tx.add(fx);
    const sig = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature: sig, explorerUrl: explorer(sig) };
  } finally {
    secretKey.fill(0);
  }
}

/** Withdraw the creator fees a curve has accrued, to the creator's own wallet.
 *  The creator signs, so the payout always lands in a live account — trading no
 *  longer pays the creator directly, which is why a buy/sell can never be frozen
 *  by the creator's wallet balance. */
export async function claimCurveFees(
  mnemonic: string, mint: string
): Promise<{ signature: string; explorerUrl: string; claimed: number }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const mintPk = new PublicKey(mint);
    const curve = await getCurve(mint);
    if (!curve) throw new Error("This mint has no Polyx bonding curve.");
    if (curve.creator !== wallet.publicKey.toBase58()) {
      throw new Error("Only the coin's creator can claim its fees.");
    }
    if (curve.creatorFeeAccrued <= BigInt(0)) throw new Error("No fees to claim yet.");
    const ix = new TransactionInstruction({
      programId: LAUNCHPAD_PROGRAM_ID,
      keys: [rw(curvePda(mintPk)), sg(wallet.publicKey)],
      data: DISC.claimCurveFees,
    });
    const sig = await sign(connection, new Transaction().add(ix), [wallet], wallet.publicKey);
    return {
      signature: sig,
      explorerUrl: explorer(sig),
      claimed: Number(curve.creatorFeeAccrued) / 1e9,
    };
  } finally {
    secretKey.fill(0);
  }
}

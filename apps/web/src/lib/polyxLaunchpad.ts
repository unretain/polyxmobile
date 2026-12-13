import {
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
    return {
      mint: mintKey.toBase58(),
      creator: creator.toBase58(),
      virtualTokenReserves, virtualSolReserves,
      realTokenReserves, realSolReserves, tokenTotalSupply,
      complete: d[o] === 1,
      creatorFeeBps: d.readUInt16LE(o + 1),
    };
  } catch {
    return null;
  }
}

export function quoteTokensOut(solIn: number, c: CurveState): number {
  const gross = BigInt(Math.round(solIn * 1e9));
  const sIn = gross - (gross * BigInt(c.creatorFeeBps)) / BigInt(10000);
  if (sIn <= BigInt(0)) return 0;
  const k = c.virtualSolReserves * c.virtualTokenReserves;
  const newSol = c.virtualSolReserves + sIn;
  const newTok = k / newSol;
  let out = c.virtualTokenReserves - newTok;
  if (out > c.realTokenReserves) out = c.realTokenReserves;
  return Number(out) / 10 ** DECIMALS;
}

function createIx(
  mint: PublicKey, creator: PublicKey,
  name: string, symbol: string, uri: string, creatorFeeBps: number
): TransactionInstruction {
  const curve = curvePda(mint);
  return new TransactionInstruction({
    programId: LAUNCHPAD_PROGRAM_ID,
    keys: [
      { pubkey: globalPda(), isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: true, isWritable: true },
      { pubkey: curve, isSigner: false, isWritable: true },
      { pubkey: ata(mint, curve, true), isSigner: false, isWritable: true },
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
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
      { pubkey: globalPda(), isSigner: false, isWritable: false },
      { pubkey: curve, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: ata(mint, curve, true), isSigner: false, isWritable: true },
      { pubkey: ata(mint, user), isSigner: false, isWritable: true },
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: creator, isSigner: false, isWritable: true },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([DISC[kind], u64(amount), u64(minOut)]),
  });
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
  `https://solscan.io/tx/${sig}${isLaunchpadMainnet() ? "" : "?cluster=devnet"}`;

export async function launchToken(
  mnemonic: string,
  meta: { name: string; symbol: string; uri: string; creatorFeeBps?: number },
  devBuySol = 0
): Promise<{ signature: string; explorerUrl: string; mint: string }> {
  const creatorFeeBps = Math.max(0, Math.min(MAX_CREATOR_FEE_BPS, Math.round(meta.creatorFeeBps ?? 0)));
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  const mintKp = Keypair.generate();
  try {
    const connection = conn();
    const sig = await sign(
      connection,
      new Transaction().add(createIx(
        mintKp.publicKey, wallet.publicKey, meta.name, meta.symbol, meta.uri, creatorFeeBps
      )),
      [wallet, mintKp],
      wallet.publicKey
    );

    if (devBuySol > 0) {
      try {
        const userAta = ata(mintKp.publicKey, wallet.publicKey);
        const tx = new Transaction()
          .add(createAssociatedTokenAccountInstruction(
            wallet.publicKey, userAta, wallet.publicKey, mintKp.publicKey,
            TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
          ))
          .add(tradeIx(
            "buy", mintKp.publicKey, wallet.publicKey, wallet.publicKey,
            BigInt(Math.round(devBuySol * 1e9)), BigInt(0)
          ));
        await sign(connection, tx, [wallet], wallet.publicKey);
      } catch (e) {
        console.error("[launchpad] dev buy failed, launch itself succeeded:", e);
      }
    }

    return { signature: sig, explorerUrl: explorer(sig), mint: mintKp.publicKey.toBase58() };
  } finally {
    secretKey.fill(0);
  }
}

export async function buyOnCurve(
  mnemonic: string, mint: string, solIn: number, minTokenOut = 0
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
    tx.add(tradeIx(
      "buy", mintPk, wallet.publicKey, creator,
      BigInt(Math.round(solIn * 1e9)),
      BigInt(Math.round(minTokenOut * 10 ** DECIMALS))
    ));
    const sig = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature: sig, explorerUrl: explorer(sig) };
  } finally {
    secretKey.fill(0);
  }
}

export async function sellOnCurve(
  mnemonic: string, mint: string, tokenIn: number, minSolOut = 0
): Promise<{ signature: string; explorerUrl: string }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const mintPk = new PublicKey(mint);
    const curve = await getCurve(mint);
    if (!curve) throw new Error("This mint has no Polyx bonding curve.");
    const tx = new Transaction().add(
      tradeIx("sell", mintPk, wallet.publicKey, new PublicKey(curve.creator),
        BigInt(Math.round(tokenIn * 10 ** DECIMALS)),
        BigInt(Math.round(minSolOut * 1e9)))
    );
    const sig = await sign(connection, tx, [wallet], wallet.publicKey);
    return { signature: sig, explorerUrl: explorer(sig) };
  } finally {
    secretKey.fill(0);
  }
}

import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
} from "@solana/web3.js";

/**
 * Polyx's trading fee: 1% of the SOL side of every trade, sent to the platform
 * wallet inside the trade's own transaction (so it is all-or-nothing with the
 * swap). Buys pay it out of the SOL they put in; sells out of the SOL they get.
 * Trades with no SOL leg (token to token) are not charged.
 */
export const PLATFORM_FEE_BPS = 100;

const FEE_WALLET_STR = process.env.NEXT_PUBLIC_PLATFORM_FEE_WALLET || "";
let feeWallet: PublicKey | null = null;
try { feeWallet = FEE_WALLET_STR ? new PublicKey(FEE_WALLET_STR) : null; } catch { feeWallet = null; }

/** Off (0%) until a fee wallet is configured, so quotes never show a fee nobody takes. */
export const platformFeeOn = () => !!feeWallet;
export const feeRate = () => (feeWallet ? PLATFORM_FEE_BPS / 10_000 : 0);

/** The fee on a SOL amount, in lamports. */
export function feeLamports(lamports: bigint | number): bigint {
  if (!feeWallet) return BigInt(0);
  const l = typeof lamports === "bigint" ? lamports : BigInt(Math.max(0, Math.floor(lamports)));
  return (l * BigInt(PLATFORM_FEE_BPS)) / BigInt(10_000);
}

/** A buy's SOL after the fee: what actually goes into the swap. */
export function netOfFee(lamports: bigint): bigint {
  return lamports - feeLamports(lamports);
}

export function feeIx(from: PublicKey, lamports: bigint): TransactionInstruction | null {
  if (!feeWallet || lamports <= BigInt(0)) return null;
  return SystemProgram.transfer({ fromPubkey: from, toPubkey: feeWallet, lamports });
}

const CU_PROGRAM = ComputeBudgetProgram.programId.toBase58();

/**
 * Append the fee transfer to a transaction someone else built (Jupiter, PumpPortal).
 * Resolves its lookup tables, adds the transfer at the end, and gives the compute
 * limit a little room for it (Jupiter sizes that limit tightly by simulation).
 */
export async function appendFeeToVersioned(
  connection: Connection,
  tx: VersionedTransaction,
  payer: PublicKey,
  lamports: bigint
): Promise<VersionedTransaction> {
  const ix = feeIx(payer, lamports);
  if (!ix) return tx;
  const luts: AddressLookupTableAccount[] = [];
  for (const l of tx.message.addressTableLookups) {
    const r = await connection.getAddressLookupTable(l.accountKey);
    if (!r.value) throw new Error("Could not load the swap's lookup table, try again.");
    luts.push(r.value);
  }
  const msg = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: luts });
  msg.instructions = msg.instructions.map((i) => {
    // SetComputeUnitLimit is instruction 2 followed by a u32 limit.
    if (i.programId.toBase58() !== CU_PROGRAM || i.data[0] !== 2 || i.data.length < 5) return i;
    const units = Buffer.from(i.data).readUInt32LE(1);
    return ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(1_400_000, units + 1_000) });
  });
  msg.instructions.push(ix);
  return new VersionedTransaction(msg.compileToV0Message(luts));
}

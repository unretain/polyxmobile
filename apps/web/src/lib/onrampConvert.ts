import { Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import { deriveKeypairFromMnemonic } from "./mobileWallet";
import { getConnection, executeSwap, executeClientPumpSwap } from "./mobileSwap";
import { feeIx, feeLamports } from "./platformFee";
import { SOL_MINT, USDC_MINT } from "./jupiter";

/**
 * Card / Apple Pay buys arrive as USDC (the only asset Crossmint's onramp sells).
 * These turn that USDC into SOL, and optionally SOL into a coin, right after it lands.
 *
 * USDC -> SOL goes through Jupiter's order/execute API, which pays the network fee
 * itself when the wallet holds almost no SOL (a fresh wallet that just bought with a
 * card). The 1% Polyx fee is then taken from the SOL received.
 */

const JUP = "https://api.jup.ag/swap/v2";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function usdcBalanceRaw(owner: string): Promise<bigint> {
  const ata = await getAssociatedTokenAddress(new PublicKey(USDC_MINT), new PublicKey(owner));
  try {
    const b = await getConnection().getTokenAccountBalance(ata);
    return BigInt(b.value.amount);
  } catch {
    return BigInt(0);
  }
}

/** Wait for the onramp's USDC to land; resolves with how much arrived (raw, 6 decimals). */
export async function waitForUsdc(owner: string, before: bigint, timeoutMs = 240_000): Promise<bigint> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const now = await usdcBalanceRaw(owner);
    if (now > before) return now - before;
    await sleep(3000);
  }
  throw new Error("The USDC hasn't arrived yet. It will show in your wallet once it does.");
}

/** Swap USDC to SOL. Resolves with the SOL received after the Polyx fee, in lamports. */
/** chargeFee is off when the SOL goes straight into a coin buy, which takes the fee itself. */
export async function usdcToSol(mnemonic: string, rawUsdc: bigint, chargeFeeOnSol = true): Promise<{ signature: string; lamports: bigint }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const kp = Keypair.fromSecretKey(secretKey);
  const taker = kp.publicKey.toBase58();

  let lastErr = "Couldn't swap to SOL right now.";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(2500);
    const r = await fetch(`${JUP}/order?inputMint=${USDC_MINT}&outputMint=${SOL_MINT}&amount=${rawUsdc}&taker=${taker}`);
    const o: any = await r.json().catch(() => null);
    if (!r.ok || !o?.transaction) {
      lastErr = o?.errorMessage || o?.error || lastErr;
      continue;
    }
    const tx = VersionedTransaction.deserialize(Buffer.from(o.transaction, "base64"));
    tx.sign([kp]);
    const ex = await fetch(`${JUP}/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedTransaction: Buffer.from(tx.serialize()).toString("base64"), requestId: o.requestId }),
    });
    const e: any = await ex.json().catch(() => null);
    if (!ex.ok || e?.status !== "Success") {
      lastErr = e?.error || lastErr;
      continue;
    }
    const out = BigInt(e.outputAmountResult || e.totalOutputAmount || o.outAmount || 0);
    const fee = chargeFeeOnSol ? feeLamports(out) : BigInt(0);
    await chargeFee(kp, fee).catch(() => {});
    return { signature: String(e.signature || ""), lamports: out - fee };
  }
  throw new Error(lastErr);
}

/** The 1% fee on the SOL a card buy converted into. Best effort: never blocks the buy. */
async function chargeFee(kp: Keypair, lamports: bigint): Promise<void> {
  const ix = feeIx(kp.publicKey, lamports);
  if (!ix) return;
  const connection = getConnection();
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: kp.publicKey, recentBlockhash: blockhash }).add(ix);
  tx.sign(kp);
  await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
}

// Left in SOL for the coin's token account rent and network fees.
const COIN_RESERVE_LAMPORTS = BigInt(4_000_000);

/** Spend SOL a card buy produced on a coin. Jupiter first, pump.fun's own route if Jupiter has none. */
export async function solToCoin(mnemonic: string, mint: string, lamports: bigint): Promise<{ signature: string; explorerUrl: string }> {
  const spend = lamports - COIN_RESERVE_LAMPORTS;
  if (spend <= BigInt(0)) throw new Error("Not enough SOL to buy the coin.");
  try {
    return await executeSwap(mnemonic, SOL_MINT, mint, spend.toString(), 1500);
  } catch (e) {
    try {
      return await executeClientPumpSwap(mnemonic, mint, spend.toString(), 1500, true);
    } catch {
      throw e;
    }
  }
}

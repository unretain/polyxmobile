import { Connection, Transaction } from "@solana/web3.js";

/**
 * Turn a failed simulation into a sentence a person can act on. Public RPCs
 * (publicnode) strip the reason from sendTransaction's preflight error and
 * return only "Transaction simulation failed", so we simulate first ourselves,
 * where the full error and the program logs come back.
 */
export function explainTxError(err: unknown, logs: string[] | null | undefined): Error {
  const lines = logs ?? [];
  const sol = (lamports: string) => `${(Number(lamports) / 1e9).toFixed(4)} SOL`;

  if (err === "AccountNotFound" || err === "InvalidAccountForFee") {
    return new Error("This wallet has no SOL yet. Add SOL to it and try again.");
  }
  if (err === "InsufficientFundsForFee") {
    return new Error("Not enough SOL to pay the network fee. Add SOL and try again.");
  }
  if (err && typeof err === "object" && "InsufficientFundsForRent" in err) {
    return new Error("Not enough SOL to cover account rent. Add SOL and try again.");
  }
  for (const l of lines) {
    const short = l.match(/insufficient lamports (\d+), need (\d+)/);
    if (short) return new Error(`Not enough SOL: this needs ${sol(short[2])}, the wallet has ${sol(short[1])}.`);
  }
  // Anchor logs "AnchorError ... Error Message: <text>." for program errors.
  for (const l of lines) {
    const m = l.match(/Error Message: (.*?)\.?$/);
    if (m) return new Error(m[1]);
  }
  const failed = lines.filter((l) => /failed|Error/i.test(l)).pop();
  return new Error(failed ? `Transaction failed: ${failed}` : `Transaction failed: ${JSON.stringify(err)}`);
}

/** Simulate a signed transaction and throw a readable error if it would fail. */
export async function simulateOrThrow(connection: Connection, tx: Transaction): Promise<void> {
  const sim = await connection.simulateTransaction(tx);
  if (sim.value.err) throw explainTxError(sim.value.err, sim.value.logs);
}

/**
 * Wait for a transaction by polling its status. connection.confirmTransaction
 * waits on a websocket subscription, which public RPCs (publicnode) don't
 * deliver reliably, so a landed transaction could leave the UI spinning.
 * Gives up once the blockhash has expired and the transaction still hasn't
 * landed.
 */
export async function confirmByPolling(
  connection: Connection, signature: string, lastValidBlockHeight: number
): Promise<void> {
  for (;;) {
    const { value } = await connection.getSignatureStatuses([signature]);
    const s = value[0];
    if (s?.err) throw new Error(`Transaction failed: ${JSON.stringify(s.err)}`);
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return;
    if ((await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
      throw new Error("The transaction didn't land in time. Check your wallet before trying again.");
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

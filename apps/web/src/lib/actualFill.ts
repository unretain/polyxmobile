/**
 * What a confirmed swap actually did to the wallet: its SOL change (every fee
 * included: pump.fun's, ours, network, priority, account rent) and its token change.
 *
 * The trade log used to record the typed SOL on a buy and a pre-fee estimate on a
 * sell, so a 0.1 SOL round trip that really cost 4.7% showed as -0.3%. Reading the
 * balances off the transaction makes PnL the real exit PnL.
 */
import { getConnection } from "@/lib/mobileSwap";

export async function actualFill(
  signature: string,
  owner: string,
  mint: string
): Promise<{ sol: number; tok: number } | null> {
  const conn = getConnection();
  for (let i = 0; i < 6; i++) {
    try {
      const tx = await conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      if (tx?.meta) {
        if (tx.meta.err) return null;
        const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
        const idx = keys.indexOf(owner);
        if (idx < 0) return null;
        const sol = (tx.meta.postBalances[idx] - tx.meta.preBalances[idx]) / 1e9;
        const held = (list: typeof tx.meta.postTokenBalances) =>
          (list || [])
            .filter((b) => b.owner === owner && b.mint === mint)
            .reduce((s, b) => s + (Number(b.uiTokenAmount.uiAmountString ?? b.uiTokenAmount.uiAmount) || 0), 0);
        const tok = held(tx.meta.postTokenBalances) - held(tx.meta.preTokenBalances);
        return { sol, tok };
      }
    } catch { /* RPC blip, retry */ }
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  return null;
}

/**
 * A wallet's realized PnL rebuilt from its on-chain swaps (Helius parsed history).
 *
 * Used when our own trade store doesn't cover the window: ClickHouse only holds
 * pump.fun / PumpSwap trades, and only since it started recording, so a KOL who
 * trades on Jupiter or Raydium, or before that, showed an empty chart.
 *
 * Each transaction is read as the WALLET'S OWN balance changes (SOL + wSOL, and
 * token amounts it owns). Most transactions that mention a busy wallet are other
 * people's, where it is only a referenced account; those change nothing for it and
 * are skipped. A fill is one token going one way and SOL the other: in = buy, out =
 * sell. Realized profit uses the same average-cost book as the ClickHouse version.
 * Sells of a position bought before the window have no known cost and are skipped.
 */

const WSOL = "So11111111111111111111111111111111111111112";
const STABLES = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);
const MAX_PAGES = 10; // 100 tx each, ~6s cold; cached 10 min
const CACHE_MS = 10 * 60_000;

type Day = { day: string; pnlSol: number; buys: number; sells: number; volumeSol: number };
export type WalletPnl = { since: number | null; trades: number; points: { t: number; pnl: number }[]; days: Day[] };

const cache = new Map<string, { at: number; data: Promise<WalletPnl | null> }>();

export function heliusConfigured(): boolean {
  return !!process.env.HELIUS_API_KEY;
}

export function heliusWalletPnl(wallet: string, days: number): Promise<WalletPnl | null> {
  const key = `${wallet}:${days}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const data = build(wallet, days).catch(() => null);
  cache.set(key, { at: Date.now(), data });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return data;
}

async function build(wallet: string, days: number): Promise<WalletPnl | null> {
  const apiKey = process.env.HELIUS_API_KEY;
  if (!apiKey) return null;
  const cutoff = Date.now() / 1000 - days * 86400;
  const txs: any[] = [];
  let before = "";
  for (let p = 0; p < MAX_PAGES; p++) {
    const url = `https://api.helius.xyz/v0/addresses/${wallet}/transactions?limit=100${before ? `&before=${before}` : ""}&api-key=${apiKey}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(10_000), cache: "no-store" });
    if (!r.ok) break;
    const page = await r.json();
    if (!Array.isArray(page) || !page.length) break;
    txs.push(...page);
    const last = page[page.length - 1];
    before = last.signature;
    if (last.timestamp < cutoff) break;
  }
  if (!txs.length) return null;

  // Oldest first, inside the window, successful only.
  const fills: { t: number; mint: string; buy: boolean; sol: number; tok: number }[] = [];
  for (const a of txs.reverse()) {
    if (a.transactionError || a.timestamp < cutoff) continue;
    const me = (a.accountData || []).find((x: any) => x.account === wallet);
    let sol = (Number(me?.nativeBalanceChange) || 0) / 1e9;
    const toks: Record<string, number> = {};
    for (const x of a.accountData || []) {
      for (const t of x.tokenBalanceChanges || []) {
        if (t.userAccount !== wallet) continue;
        const v = Number(t.rawTokenAmount?.tokenAmount) / 10 ** Number(t.rawTokenAmount?.decimals || 0);
        if (!Number.isFinite(v)) continue;
        if (t.mint === WSOL) sol += v;
        else if (!STABLES.has(t.mint)) toks[t.mint] = (toks[t.mint] || 0) + v;
      }
    }
    const moved = Object.entries(toks).filter(([, v]) => v !== 0);
    if (moved.length !== 1) continue;
    const [mint, tok] = moved[0];
    if (tok > 0 && sol < 0) fills.push({ t: a.timestamp * 1000, mint, buy: true, sol: -sol, tok });
    else if (tok < 0 && sol > 0) fills.push({ t: a.timestamp * 1000, mint, buy: false, sol, tok: -tok });
  }

  const book = new Map<string, { tok: number; cost: number }>();
  const byDay = new Map<string, Day>();
  const points: { t: number; pnl: number }[] = fills.length ? [{ t: fills[0].t, pnl: 0 }] : [];
  let running = 0;
  for (const f of fills) {
    const day = new Date(f.t).toISOString().slice(0, 10);
    const d = byDay.get(day) || { day, pnlSol: 0, buys: 0, sells: 0, volumeSol: 0 };
    const pos = book.get(f.mint) || { tok: 0, cost: 0 };
    d.volumeSol += f.sol;
    if (f.buy) {
      d.buys++;
      pos.tok += f.tok;
      pos.cost += f.sol;
    } else {
      d.sells++;
      const known = Math.min(f.tok, pos.tok);
      if (known > 0) {
        const avg = pos.cost / pos.tok;
        const realized = f.sol * (known / f.tok) - avg * known;
        d.pnlSol += realized;
        running += realized;
        points.push({ t: f.t, pnl: running });
        pos.cost -= avg * known;
        pos.tok -= known;
      }
    }
    book.set(f.mint, pos);
    byDay.set(day, d);
  }

  return {
    since: fills.length ? fills[0].t : null,
    trades: fills.length,
    points,
    days: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

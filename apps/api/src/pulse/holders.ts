/**
 * Top holders for a coin, with the context a bubble map needs: the dev wallet,
 * the curve / pool, and wallets that look bundled (first buy in the same slot as
 * other holders'). Built from the live feed's holder book (see feed.ts), so it is
 * free and instant, but it only knows trades since this process started and
 * misses plain wallet-to-wallet transfers.
 */
import { getHolderContext, getToken, getSolPrice } from "./feed";
import { getCoinWallets, getTokenData, type WalletRow } from "../clickhouse/queries";
import { clickhouseEnabled } from "../clickhouse/client";
import { memo } from "../lib/memo";

export interface Holder {
  owner: string;
  amount: number;
  pct: number;
  tag: "curve" | "pool" | "dev" | null;
  cluster: number | null;
  sniper?: boolean;
  bundler?: boolean;
  boughtSol?: number;
  soldSol?: number;
  /** Realised + unrealised, in SOL, at the current price. */
  pnlSol?: number;
  buys?: number;
  sells?: number;
  lastTradeAt?: number;
}
export interface Trader extends Holder {
  boughtTokens: number;
  soldTokens: number;
}
export interface HoldersResponse {
  address: string;
  supply: number;
  holderCount: number;
  holders: Holder[];
  clusters: number;
  timestamp: number;
  /** Wallets ranked by PnL. Only from the durable (ClickHouse) book. */
  traders?: Trader[];
  stats?: { top10Pct: number; devHoldPct: number; devSoldPct: number; snipers: number; snipersPct: number; bundlers: number; bundlersPct: number };
}

export function getHolders(mint: string, limit = 50): HoldersResponse {
  const ctx = getHolderContext(mint);
  const supply = ctx.supply || 1;
  const pct = (a: number) => (a / supply) * 100;
  const holders: Holder[] = [...ctx.balances]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([owner, amount]) => ({ owner, amount, pct: pct(amount), tag: owner === ctx.dev ? "dev" : null, cluster: null }));

  // Bundles: two or more top holders whose FIRST buy landed in the same slot.
  const bySlot = new Map<number, Holder[]>();
  for (const h of holders) {
    const s = ctx.firstSlot.get(h.owner);
    if (!s) continue;
    const g = bySlot.get(s) || [];
    g.push(h);
    bySlot.set(s, g);
  }
  let clusters = 0;
  for (const g of [...bySlot.values()].sort((a, b) => b.length - a.length)) {
    if (g.length < 2) continue;
    for (const h of g) h.cluster = clusters;
    clusters++;
  }

  // The curve / pool sits on top, like every terminal shows it.
  const venue = ctx.pool !== undefined ? { tag: "pool" as const, amount: ctx.pool } : ctx.curve !== undefined ? { tag: "curve" as const, amount: ctx.curve } : null;
  if (venue) holders.unshift({ owner: venue.tag, amount: venue.amount, pct: pct(venue.amount), tag: venue.tag, cluster: null });

  return { address: mint, supply, holderCount: ctx.balances.size, holders, clusters, timestamp: Date.now() };
}

/**
 * The same, from ClickHouse: every trade this coin has ever had, not just the ones
 * since this process started, plus each wallet's SOL in/out for a top-traders view.
 * Falls back to the in-memory book when ClickHouse is off or fails.
 */
export async function getHoldersDurable(mint: string, limit = 100): Promise<HoldersResponse> {
  if (!clickhouseEnabled()) return getHolders(mint, limit);
  try {
    return await memo(`holders:${mint}:${limit}`, 10_000, () => buildDurable(mint, limit));
  } catch (e) {
    console.error("[holders] durable book failed:", (e as Error).message);
    return getHolders(mint, limit);
  }
}

async function buildDurable(mint: string, limit: number): Promise<HoldersResponse> {
  const sol = getSolPrice();
  const [rows, live] = await Promise.all([getCoinWallets(mint), Promise.resolve(getToken(mint))]);
  if (!rows.length) return getHolders(mint, limit);
  const info = live ?? (await getTokenData(mint, sol).catch(() => null));
  const priceSol = live?.priceSol ?? (info && sol > 0 ? (Number(info.price) || 0) / sol : 0);
  const held = (w: WalletRow) => Math.max(0, Number(w.bought) - Number(w.sold));
  const total = rows.reduce((a, w) => a + held(w), 0);
  const ctx = getHolderContext(mint);
  // Our book can't see a Mayhem coin's extra mint; balances past 1B give it away.
  const supply = ctx.supply > 1e9 || total > 1e9 ? Math.max(ctx.supply, 2e9) : ctx.supply || 1e9;
  const pct = (a: number) => Math.min(100, (a / supply) * 100);

  // Bundles: wallets whose first buy shares a transaction, else an early slot.
  const groupKey = new Map<string, number>();
  let clusters = 0;
  const clusterOf = (w: WalletRow) => {
    if (!Number(w.bundler)) return null;
    const k = w.first_sig && rows.some((o) => o !== w && o.first_sig === w.first_sig) ? "s:" + w.first_sig : "b:" + w.first_buy;
    if (!groupKey.has(k)) groupKey.set(k, clusters++);
    return groupKey.get(k)!;
  };

  const shaped: Trader[] = rows.map((w) => {
    const amount = held(w);
    const boughtSol = Number(w.sol_in) || 0, soldSol = Number(w.sol_out) || 0;
    return {
      owner: w.trader, amount, pct: pct(amount),
      tag: Number(w.is_dev) ? "dev" : null,
      cluster: clusterOf(w),
      sniper: !!Number(w.sniper), bundler: !!Number(w.bundler),
      boughtSol, soldSol, pnlSol: soldSol + amount * priceSol - boughtSol,
      buys: Number(w.nbuys) || 0, sells: Number(w.nsells) || 0,
      lastTradeAt: Number(w.last_ts) || 0,
      boughtTokens: Number(w.bought) || 0, soldTokens: Number(w.sold) || 0,
    };
  });

  const holding = shaped.filter((h) => h.amount > 1);
  const holders: Holder[] = holding.slice(0, limit);
  const venueAmt = Math.max(0, supply - total);
  const complete = !!(live?.complete ?? info?.complete);
  holders.unshift({ owner: complete ? "pool" : "curve", amount: venueAmt, pct: pct(venueAmt), tag: complete ? "pool" : "curve", cluster: null });

  const dev = shaped.find((h) => h.tag === "dev");
  const devBought = dev?.boughtTokens || 0;
  const sum = (f: (h: Trader) => boolean) => holding.filter(f).reduce((a, h) => a + h.amount, 0);
  // A wallet that only sold got its coins by transfer: no cost basis, no real PnL.
  const traders = shaped.filter((h) => (h.boughtSol || 0) > 0).sort((a, b) => (b.pnlSol || 0) - (a.pnlSol || 0)).slice(0, limit);

  return {
    address: mint, supply, holderCount: holding.length, holders, clusters, timestamp: Date.now(), traders,
    stats: {
      top10Pct: pct(holding.slice(0, 10).reduce((a, h) => a + h.amount, 0)),
      devHoldPct: pct(dev?.amount || 0),
      devSoldPct: devBought > 0 ? Math.min(100, ((dev?.soldTokens || 0) / devBought) * 100) : 0,
      snipers: holding.filter((h) => h.sniper).length,
      snipersPct: pct(sum((h) => !!h.sniper)),
      bundlers: holding.filter((h) => h.bundler).length,
      bundlersPct: pct(sum((h) => !!h.bundler)),
    },
  };
}

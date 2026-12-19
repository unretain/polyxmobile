/**
 * Top holders for a coin, with the context a bubble map needs: the dev wallet,
 * the curve / pool, and wallets that look bundled (first buy in the same slot as
 * other holders'). Built from the live feed's holder book (see feed.ts), so it is
 * free and instant, but it only knows trades since this process started and
 * misses plain wallet-to-wallet transfers.
 */
import { getHolderContext } from "./feed";

export interface Holder {
  owner: string;
  amount: number;
  pct: number;
  tag: "curve" | "pool" | "dev" | null;
  cluster: number | null;
}
export interface HoldersResponse {
  address: string;
  supply: number;
  holderCount: number;
  holders: Holder[];
  clusters: number;
  timestamp: number;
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

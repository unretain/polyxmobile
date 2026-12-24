/**
 * Holder risk stats on every Pulse row: dev holding / sold, top 10, block-0
 * snipers, bundlers, holder count. Computed from ClickHouse trades (see
 * getRiskStats) in the BACKGROUND: a list request never waits on it. Rows get
 * whatever is cached; mints that are missing or older than REFRESH_MS are queued
 * and filled by one batched query, so the next snapshot has them.
 */
import { getRiskStats, type RiskRow } from "../clickhouse/queries";
import { clickhouseEnabled } from "../clickhouse/client";

export interface Risk {
  dev?: string;
  holders: number;
  top10Pct: number;
  devHoldPct: number;
  /** Share of the dev's own buys they have sold, 0-100. */
  devSoldPct: number;
  snipers: number;
  snipersPct: number;
  bundlers: number;
  bundlersPct: number;
}

const REFRESH_MS = 90_000;
// Pause between batches so the stats never hog ClickHouse from the list queries.
const BATCH_GAP_MS = 3_000;
const BATCH = 250;
const MAX_ENTRIES = 6000;

const cache = new Map<string, { risk: RiskRow; at: number }>();
const queue = new Set<string>();
let running = false;

function pct(part: number, whole: number) {
  if (!(whole > 0) || !(part > 0)) return 0;
  return Math.min(100, (part / whole) * 100);
}

export function toRisk(r: RiskRow, supply: number): Risk {
  return {
    dev: r.dev || undefined,
    holders: Number(r.holders) || 0,
    top10Pct: pct(Number(r.top10), supply),
    devHoldPct: pct(Number(r.dev_bal), supply),
    devSoldPct: pct(Number(r.dev_sold), Number(r.dev_bought)),
    snipers: Number(r.snipers) || 0,
    snipersPct: pct(Number(r.snipers_bal), supply),
    bundlers: Number(r.bundlers) || 0,
    bundlersPct: pct(Number(r.bundle_bal), supply),
  };
}

async function drain() {
  if (running || !queue.size || !clickhouseEnabled()) return;
  running = true;
  try {
    while (queue.size) {
      const batch = [...queue].slice(0, BATCH);
      for (const m of batch) queue.delete(m);
      const rows = await getRiskStats(batch);
      const now = Date.now();
      for (const r of rows) cache.set(r.mint, { risk: r, at: now });
      // A mint with no trades yet still counts as fetched, so it is not re-queried
      // on every snapshot until its first trade lands.
      for (const m of batch) if (!cache.has(m)) cache.set(m, { risk: { mint: m } as RiskRow, at: now });
      while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
      if (queue.size) await new Promise((r) => setTimeout(r, BATCH_GAP_MS));
    }
  } catch (e) {
    console.error("[risk] stats query failed:", (e as Error).message);
  } finally {
    running = false;
  }
}

function supplyOfRow(t: any): number {
  return Number(t.supply) || (t.source === "mayhem" ? 2e9 : 1e9);
}

/** Merge cached stats into list rows and queue whatever is missing or stale. */
export function withRisk<T extends { address: string }>(rows: T[]): (T & Partial<Risk>)[] {
  const now = Date.now();
  const out = rows.map((t) => {
    const hit = cache.get(t.address);
    if (!hit || now - hit.at > REFRESH_MS) queue.add(t.address);
    if (!hit || !hit.risk.dev) return t;
    const risk = toRisk(hit.risk, supplyOfRow(t));
    // The live feed's creator wins over the first-trader guess.
    return { ...t, ...risk, dev: (t as any).dev || risk.dev };
  });
  if (queue.size) void drain();
  return out;
}

/**
 * Migrated coins whose pool was drained. A pump.fun migration seeds the pool with
 * ~85 SOL and the liquidity is locked, so even a full dump leaves ~17 SOL in it.
 * Under 5 SOL means the liquidity was pulled: a rug, not a coin anyone can trade.
 * Polyx coins trade on their own pool and are judged by it, not by this rule.
 */
const MIN_POOL_SOL = 5;
// A drained pool also prices the coin near zero. Requiring BOTH keeps a coin whose
// liquidity we simply failed to read (0 SOL) but that still trades at a real cap.
const MAX_RUG_MCAP_SOL = 50;
export function dropRugs<T extends { liquidity?: number; marketCap?: number; source?: string; launchpad?: string }>(rows: T[], solPrice: number): T[] {
  if (!(solPrice > 0)) return rows;
  return rows.filter((t) => {
    if (t.launchpad === "polyx" || t.source === "polyx") return true;
    const poolSol = (Number(t.liquidity) || 0) / (2 * solPrice);
    const mcapSol = (Number(t.marketCap) || 0) / solPrice;
    return !(poolSol < MIN_POOL_SOL && mcapSol < MAX_RUG_MCAP_SOL);
  });
}

/**
 * Pulse list filters, one set per tab (New Pairs / Final Stretch / Migrated).
 *
 * Applied in BOTH places on purpose:
 *  - as query params on the HTTP fetch, so the server narrows a 24h window down to
 *    what you asked for (the migrated list can reach back hours now, and you do not
 *    want 100 dead coins crowding out the ones still trading), and
 *  - client-side on whatever is in the store, because the websocket pushes a fresh
 *    unfiltered snapshot every second and would otherwise undo the filtering.
 */

export type Range = { min?: number; max?: number };

export interface PulseFilter {
  search: string;    // comma-separated keywords, matched on name + symbol
  exclude: string;   // comma-separated keywords to reject
  liquidity: Range;  // USD
  volume: Range;     // USD (24h)
  marketCap: Range;  // USD
  curve: Range;      // bonding-curve %
  fees: Range;       // SOL, actually paid (not derived from volume)
  age: Range;        // minutes since launch
  txns: Range;
  buys: Range;
  sells: Range;
  /**
   * Show pump.fun Mayhem launches. OFF by default: they are a different kind of
   * coin (Token-2022 mint, 2B supply) and most people are hunting standard
   * launches, so they stay out of the lists until asked for.
   */
  mayhem: boolean;
  /** Avatars of KOLs who bought the coin, on its row. ON by default. */
  kols: boolean;
  /** Only coins with at least one social (X, Telegram or website). OFF by default. */
  socials: boolean;
}

export type TabKey = "new" | "final" | "migrated";
export type PulseFilters = Record<TabKey, PulseFilter>;

export const EMPTY_FILTER: PulseFilter = {
  search: "", exclude: "",
  liquidity: {}, volume: {}, marketCap: {}, curve: {}, fees: {}, age: {}, txns: {}, buys: {}, sells: {},
  mayhem: false,
  kols: true,
  socials: false,
};

export const EMPTY_FILTERS: PulseFilters = {
  new: { ...EMPTY_FILTER },
  final: { ...EMPTY_FILTER },
  migrated: { ...EMPTY_FILTER },
};

/**
 * What each tab starts with: New Pairs needs some trading ($5+ volume), Final
 * Stretch 0.2 SOL and Migrated 0.5 SOL of fees actually paid. "Reset tab" goes
 * back to these; "Clear all" empties everything.
 */
export const DEFAULT_FILTERS: PulseFilters = {
  new: { ...EMPTY_FILTER, volume: { min: 5 } },
  final: { ...EMPTY_FILTER, fees: { min: 0.2 } },
  migrated: { ...EMPTY_FILTER, fees: { min: 0.5 } },
};

const KEY = "polyx.pulse.filters.v3";
const V2_KEY = "polyx.pulse.filters.v2";
const OLD_KEY = "polyx.pulse.filters.v1";
/** New Pairs never shows coins under this much volume (USD), whatever was saved before. */
const NEW_MIN_VOLUME = 5;

const isEmptyRange = (r?: Range) => !r || (r.min === undefined && r.max === undefined);

export function loadFilters(): PulseFilters {
  if (typeof window === "undefined") return DEFAULT_FILTERS;
  try {
    const raw = window.localStorage.getItem(KEY);
    // v2 sets were saved with a $1 New Pairs floor: carry them over at the $5 floor.
    const v2 = raw ? null : window.localStorage.getItem(V2_KEY);
    if (v2) {
      const parsed = JSON.parse(v2);
      const nw: PulseFilter = { ...EMPTY_FILTER, ...(parsed.new || {}) };
      if (nw.volume?.min === undefined || nw.volume.min < NEW_MIN_VOLUME) nw.volume = { ...nw.volume, min: NEW_MIN_VOLUME };
      return {
        new: nw,
        final: { ...EMPTY_FILTER, ...(parsed.final || {}) },
        migrated: { ...EMPTY_FILTER, ...(parsed.migrated || {}) },
      };
    }
    if (raw) {
      const parsed = JSON.parse(raw);
      // Merge over the empty set so a saved set from an older build can't drop new fields.
      return {
        new: { ...EMPTY_FILTER, ...(parsed.new || {}) },
        final: { ...EMPTY_FILTER, ...(parsed.final || {}) },
        migrated: { ...EMPTY_FILTER, ...(parsed.migrated || {}) },
      };
    }
    // Saved before the defaults existed: keep what was set, add each default only
    // where that field was left empty.
    const old = window.localStorage.getItem(OLD_KEY);
    if (old) {
      const parsed = JSON.parse(old);
      const merge = (tab: TabKey): PulseFilter => {
        const mine: PulseFilter = { ...EMPTY_FILTER, ...(parsed[tab] || {}) };
        const def = DEFAULT_FILTERS[tab];
        return {
          ...mine,
          volume: isEmptyRange(mine.volume) ? def.volume : mine.volume,
          fees: isEmptyRange(mine.fees) ? def.fees : mine.fees,
        };
      };
      return { new: merge("new"), final: merge("final"), migrated: merge("migrated") };
    }
    return DEFAULT_FILTERS;
  } catch {
    return DEFAULT_FILTERS;
  }
}

export function saveFilters(f: PulseFilters) {
  try { window.localStorage.setItem(KEY, JSON.stringify(f)); } catch { /* private mode */ }
}

/** How many bounds/keywords are set, drives the little count badge on each tab. */
export function activeCount(f: PulseFilter): number {
  let n = 0;
  if (f.search.trim()) n++;
  if (f.exclude.trim()) n++;
  if (f.mayhem) n++;
  if (f.socials) n++;
  for (const k of ["liquidity", "volume", "marketCap", "curve", "fees", "age", "txns", "buys", "sells"] as const) {
    const r = f[k];
    if (r?.min !== undefined) n++;
    if (r?.max !== undefined) n++;
  }
  return n;
}

const words = (s: string) => s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

/**
 * A MISSING metric is unknown, not zero.
 *
 * Treating it as 0 emptied whole columns: not every source carries every field (the
 * in-memory feed has no buy/sell counts), so `Num Buys >= 1` scored every one of those
 * rows as 0 and filtered them all out. A filter silently deleting the list because the
 * data lacks a column is worse than one that lets an unknown through.
 */
const inRange = (v: number | undefined | null, r: Range) => {
  if (r.min === undefined && r.max === undefined) return true;
  if (v === undefined || v === null || Number.isNaN(Number(v))) return true; // unknown -> keep
  const x = Number(v);
  if (r.min !== undefined && x < r.min) return false;
  if (r.max !== undefined && x > r.max) return false;
  return true;
};

/**
 * Adult coins (pump.fun livestream strip shows and the like) never show anywhere.
 * Matched on whole words in the name and ticker; the feed carries no NSFW flag.
 */
const NSFW_RE = /(^|[^a-z])(nsfw|porn\w*|nudes?|naked|strip(ping|per|s)?|onlyfans?|only ?fans|sex(y|ual)?|boobs?|tits|titties|pussy|dick|cock|cum|horny|hentai|xxx|milf|twerk\w*|lingerie|18\+|thots?|camgirl|escort|fetish|booty|nipples?)([^a-z]|$)/i;
export function isNsfw(t: { name?: string; symbol?: string; description?: string }): boolean {
  return NSFW_RE.test(`${t.name || ""} ${t.symbol || ""}`);
}

export function matchesFilter(t: any, f: PulseFilter): boolean {
  if (isNsfw(t)) return false;
  // Mayhem coins are hidden unless the toggle is on.
  if (!f.mayhem && t.source === "mayhem") return false;
  if (f.socials && !(t.twitter || t.telegram || t.website)) return false;
  const hay = `${t.name || ""} ${t.symbol || ""}`.toLowerCase();
  const inc = words(f.search);
  if (inc.length && !inc.some((w) => hay.includes(w))) return false;
  const exc = words(f.exclude);
  if (exc.length && exc.some((w) => hay.includes(w))) return false;
  return (
    inRange(t.liquidity, f.liquidity) &&
    inRange(t.volume24h, f.volume) &&
    inRange(t.marketCap, f.marketCap) &&
    inRange(t.progress, f.curve) &&
    inRange(t.feesPaidSol, f.fees) &&
    inRange(t.createdAt ? (Date.now() - t.createdAt) / 60000 : undefined, f.age) &&
    inRange(t.txCount, f.txns) &&
    inRange(t.buys, f.buys) &&
    inRange(t.sells, f.sells)
  );
}

export function applyFilter<T>(tokens: T[], f: PulseFilter): T[] {
  return tokens.filter((t) => matchesFilter(t, f));
}

/** Filter set -> query string for the API (server-side narrowing). */
export function toQuery(f: PulseFilter): string {
  const p = new URLSearchParams();
  const put = (k: string, v?: number) => { if (v !== undefined && Number.isFinite(v)) p.set(k, String(v)); };
  if (f.search.trim()) p.set("search", f.search.trim());
  if (f.exclude.trim()) p.set("exclude", f.exclude.trim());
  put("minLiq", f.liquidity.min);   put("maxLiq", f.liquidity.max);
  put("minVol", f.volume.min);      put("maxVol", f.volume.max);
  put("minMcap", f.marketCap.min);  put("maxMcap", f.marketCap.max);
  put("minCurve", f.curve.min);     put("maxCurve", f.curve.max);
  put("minFees", f.fees.min);       put("maxFees", f.fees.max);
  put("minAgeMin", f.age.min);      put("maxAgeMin", f.age.max);
  put("minTx", f.txns.min);         put("maxTx", f.txns.max);
  put("minBuys", f.buys.min);       put("maxBuys", f.buys.max);
  put("minSells", f.sells.min);     put("maxSells", f.sells.max);
  const s = p.toString();
  return s ? `&${s}` : "";
}

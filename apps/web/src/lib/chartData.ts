// Chart history for /api/chart/[address]. Server only.
//
// Line mode asks for a RANGE (1H … ALL) and gets that real span, ending now. Candle
// mode asks for an INTERVAL and gets up to 1000 bars ending at `before` (or now), so
// the chart can page older history in as the user pans left.
//
// Sources, by coin:
//   majors     Binance public klines (full history, every interval, no key), then
//              Birdeye on the Solana mint, then CoinGecko (line only, last 365 days)
//   DEX coins  Birdeye, then GeckoTerminal on the coin's deepest pool
//   pump coins our feed, but only when it reaches back as far as the providers do;
//              a coin we started tracking late has a handful of bars in the feed and
//              the full story on Birdeye. Sub-minute candles exist only in the feed.
//
// Relative imports on purpose: this file is also run directly by test scripts.

import { MAJORS, type Major } from "./majors";
import { feedFetch } from "./feed";
import { RANGE_SECONDS, CANDLE_TF_MS, SHORT_RANGE_TF, isShortRange, type CandleTf, type LineRange, type ShortRange } from "./chartRanges";

export interface Bar {
  timestamp: number; // ms
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ChartResult {
  data: Bar[];
  /** Which upstream produced `data`. */
  source: string;
  /** The coin is on our live feed (its socket trades are worth subscribing to). */
  live: boolean;
  /** Seconds per bar. */
  interval: number;
  /** Older bars may exist before data[0] (candle mode paging). */
  more: boolean;
}

export type FeedFn = (address: string, timeframe: string, limit: number) => Promise<Bar[]>;

// Provider-neutral bar sizes, in Birdeye's spelling, smallest first.
const IV = {
  "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
  "1H": 3600, "2H": 7200, "4H": 14_400, "6H": 21_600, "8H": 28_800, "12H": 43_200,
  "1D": 86_400, "3D": 259_200, "1W": 604_800, "1M": 2_592_000,
} as const;
type Iv = keyof typeof IV;
const IV_KEYS = Object.keys(IV) as Iv[];
const MAX_BARS = 1000;

/** Bar size for each fixed range: 60 to 365 points across the span. */
const RANGE_IV: Record<Exclude<LineRange, "ALL" | ShortRange>, Iv> = { "1H": "1m", "1D": "5m", "1W": "30m", "1M": "2H", "1Y": "1D" };
const CANDLE_IV: Record<Exclude<CandleTf, "1s" | "5s" | "15s">, Iv> = {
  "1m": "1m", "5m": "5m", "15m": "15m", "1h": "1H", "4h": "4H", "1d": "1D", "1w": "1W",
};

/** The smallest bar size that fits `spanSec` in at most `max` bars. */
function pickIv(spanSec: number, max = MAX_BARS): Iv {
  return IV_KEYS.find((k) => spanSec / IV[k] <= max) ?? "1M";
}

// ---- helpers -----------------------------------------------------------------

async function getJson(url: string, headers?: Record<string, string>): Promise<any | null> {
  try {
    const r = await fetch(url, {
      cache: "no-store",
      headers: { accept: "application/json", ...headers },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** Oldest first, one bar per timestamp, real numbers only. */
function clean(bars: Bar[]): Bar[] {
  const out: Bar[] = [];
  const sorted = bars
    .filter((b) => b && Number.isFinite(b.timestamp) && Number.isFinite(b.close) && b.close > 0)
    .map((b) => ({
      timestamp: b.timestamp,
      open: Number.isFinite(b.open) && b.open > 0 ? b.open : b.close,
      high: Number.isFinite(b.high) && b.high > 0 ? b.high : b.close,
      low: Number.isFinite(b.low) && b.low > 0 ? b.low : b.close,
      close: b.close,
      volume: Number.isFinite(b.volume) ? b.volume : 0,
    }))
    .sort((a, b) => a.timestamp - b.timestamp);
  for (const b of sorted) {
    if (out.length && out[out.length - 1].timestamp === b.timestamp) out[out.length - 1] = b;
    else out.push(b);
  }
  return out;
}

/** Merge bars into buckets of `ivMs` (for sizes a provider has no native tier for). */
function aggregate(bars: Bar[], ivMs: number): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.timestamp / ivMs) * ivMs;
    const last = out[out.length - 1];
    if (last && last.timestamp === t) {
      last.high = Math.max(last.high, b.high);
      last.low = Math.min(last.low, b.low);
      last.close = b.close;
      last.volume += b.volume;
    } else out.push({ ...b, timestamp: t });
  }
  return out;
}

/**
 * Our feed's bars come from individual trades, and one mispriced trade drew a lone
 * spike far off the chart. Drop a close that sits 8x away from BOTH neighbours, and
 * pull a wick that runs 8x past its own body back to the body.
 */
function sanitize(bars: Bar[]): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const p = bars[i - 1]?.close, n = bars[i + 1]?.close;
    const off = (x: number | undefined) => x !== undefined && (b.close > x * 8 || b.close < x / 8);
    if (off(p) && (n === undefined || off(n))) continue;
    const top = Math.max(b.open, b.close), bot = Math.min(b.open, b.close);
    out.push({ ...b, high: b.high > top * 8 ? top : b.high, low: b.low < bot / 8 ? bot : b.low });
  }
  return out;
}

// ---- providers -----------------------------------------------------------------

async function birdeye(address: string, iv: Iv, from: number, to: number): Promise<Bar[] | null> {
  const key = process.env.BIRDEYE_API_KEY;
  if (!key) return null;
  const j = await getJson(
    `https://public-api.birdeye.so/defi/ohlcv?address=${address}&type=${iv}&time_from=${Math.max(0, Math.floor(from))}&time_to=${Math.floor(to)}`,
    { "X-API-KEY": key, "x-chain": "solana" }
  );
  const items: { unixTime: number; o: number; h: number; l: number; c: number; v: number }[] | undefined = j?.data?.items;
  if (!Array.isArray(items)) return null;
  return clean(items.map((b) => ({ timestamp: b.unixTime * 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v || 0 })));
}

const BINANCE_IV: Record<Iv, string> = {
  "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m", "1H": "1h", "2H": "2h", "4H": "4h",
  "6H": "6h", "8H": "8h", "12H": "12h", "1D": "1d", "3D": "3d", "1W": "1w", "1M": "1M",
};

/** Majors on Binance's public market-data host: years of history, any interval. */
async function binance(major: Major, iv: Iv, from: number, to: number): Promise<Bar[] | null> {
  const j = await getJson(
    `https://data-api.binance.vision/api/v3/klines?symbol=${major.symbol}USDT&interval=${BINANCE_IV[iv]}&startTime=${Math.max(0, Math.floor(from)) * 1000}&endTime=${Math.floor(to) * 1000}&limit=${MAX_BARS}`
  );
  if (!Array.isArray(j)) return null;
  return clean(
    j.map((k: (string | number)[]) => ({
      timestamp: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[7]) || 0, // quote (USDT) volume
    }))
  );
}

/** Majors, line only: CoinGecko's public API stops at 365 days. */
async function coingecko(major: Major, from: number, to: number): Promise<Bar[] | null> {
  const days = Math.min(365, Math.max(1, Math.ceil((to - from) / 86_400)));
  const j = await getJson(`https://api.coingecko.com/api/v3/coins/${major.cg}/market_chart?vs_currency=usd&days=${days}`);
  const prices: [number, number][] | undefined = j?.prices;
  if (!Array.isArray(prices)) return null;
  return clean(
    prices
      .filter(([t]) => t >= from * 1000 && t <= to * 1000)
      .map(([t, p]) => ({ timestamp: t, open: p, high: p, low: p, close: p, volume: 0 }))
  );
}

// GeckoTerminal's own tiers: [timeframe, aggregate, seconds]. Other sizes are built
// by merging a native tier that divides them.
const GT_NATIVE: [string, number, number][] = [
  ["minute", 1, 60], ["minute", 5, 300], ["minute", 15, 900],
  ["hour", 1, 3600], ["hour", 4, 14_400], ["hour", 12, 43_200], ["day", 1, 86_400],
];
const GT_PAGES = 3;

/** The native tier to fetch for `want` seconds over `span`, and how many make one bar. */
function gtTier(want: number, span: number): { tier: [string, number, number]; mult: number } {
  const exact = GT_NATIVE.find((n) => n[2] === want);
  if (exact) return { tier: exact, mult: 1 };
  // A divisor that fits in the page budget, largest first; else the next tier up as is.
  const div = GT_NATIVE.filter((n) => want % n[2] === 0 && span / n[2] <= GT_PAGES * MAX_BARS).pop();
  if (div) return { tier: div, mult: want / div[2] };
  return { tier: GT_NATIVE.find((n) => n[2] >= want) ?? GT_NATIVE[GT_NATIVE.length - 1], mult: 1 };
}
const poolCache = new Map<string, { at: number; pool: string | null }>();

/** The coin's deepest pool, from DexScreener. */
async function deepestPool(address: string): Promise<string | null> {
  const hit = poolCache.get(address);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.pool;
  const pairs = await getJson(`https://api.dexscreener.com/tokens/v1/solana/${address}`);
  const pool = Array.isArray(pairs) && pairs.length
    ? [...pairs].sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0]?.pairAddress ?? null
    : null;
  poolCache.set(address, { at: Date.now(), pool });
  return pool;
}

/** Keyless fallback for DEX coins. Its public API keeps about six months of history. */
async function gecko(address: string, iv: Iv, from: number, to: number): Promise<Bar[] | null> {
  const pool = await deepestPool(address);
  if (!pool) return null;
  const { tier: [tf, agg, nativeSec], mult } = gtTier(IV[iv], to - from);
  const got: Bar[] = [];
  let before = Math.floor(to);
  for (let page = 0; page < GT_PAGES; page++) {
    const need = Math.ceil((before - from) / nativeSec) + 1;
    if (need <= 1) break;
    const limit = Math.min(MAX_BARS, need);
    const j = await getJson(
      `https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/${tf}?aggregate=${agg}&limit=${limit}&before_timestamp=${before}&currency=usd&token=${address}`
    );
    const list: number[][] | undefined = j?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list)) {
      if (!got.length) return null;
      break;
    }
    for (const c of list) got.push({ timestamp: c[0] * 1000, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] || 0 });
    if (list.length < limit) break;
    const oldest = Math.min(...list.map((c) => c[0]));
    if (oldest <= from) break;
    before = oldest - 1;
  }
  const bars = clean(got).filter((b) => b.timestamp >= from * 1000 && b.timestamp <= to * 1000);
  return mult > 1 ? aggregate(bars, IV[iv] * 1000) : bars;
}

type Sourced = { data: Bar[]; source: string; iv: Iv };

/** First provider with bars wins. */
async function providerBars(address: string, major: Major | null, iv: Iv, from: number, to: number, line: boolean): Promise<Sourced | null> {
  const chain: [string, () => Promise<Bar[] | null>][] = major
    ? [
        ["binance", () => binance(major, iv, from, to)],
        ["birdeye", () => birdeye(address, iv, from, to)],
        ...(line ? ([["coingecko", () => coingecko(major, from, to)]] as [string, () => Promise<Bar[] | null>][]) : []),
      ]
    : [
        ["birdeye", () => birdeye(address, iv, from, to)],
        ["geckoterminal", () => gecko(address, iv, from, to)],
      ];
  for (const [source, load] of chain) {
    const data = await load().catch(() => null);
    if (data && data.length) return { data, source, iv };
  }
  return null;
}

// ---- where a coin's history starts ------------------------------------------------

const startCache = new Map<string, { at: number; start: number | null }>();

/** Unix seconds of the coin's first bar on the deepest provider, null if none has it. */
async function historyStart(address: string, major: Major | null): Promise<number | null> {
  const hit = startCache.get(address);
  if (hit && Date.now() - hit.at < (hit.start ? 6 * 3600_000 : 60_000)) return hit.start;
  const now = Math.floor(Date.now() / 1000);
  const firstOf = (bars: Bar[] | null) => (bars && bars.length ? Math.floor(bars[0].timestamp / 1000) : null);
  // Birdeye only knows a major's wrapped token on Solana; Binance has the real coin.
  let start = major ? firstOf(await binance(major, "1W", 0, now).catch(() => null)) : null;
  start ??= firstOf(await birdeye(address, "1W", 0, now).catch(() => null));
  // GeckoTerminal's free history is capped, so its first day is a floor, not the launch.
  if (start === null && !major) start = firstOf(await gecko(address, "1D", now - 1000 * 86_400, now).catch(() => null));
  startCache.set(address, { at: Date.now(), start });
  if (startCache.size > 5000) startCache.delete(startCache.keys().next().value as string);
  return start;
}

// ---- our feed ---------------------------------------------------------------------

const defaultFeed: FeedFn = async (address, timeframe, limit) => {
  const j = await feedFetch(`/api/feed/ohlcv/${address}?timeframe=${timeframe}&limit=${limit}`);
  return Array.isArray(j?.data) ? clean(j.data) : [];
};

const FEED_TIERS: [string, number][] = [
  ["5s", 5], ["15s", 15], ["1m", 60], ["5m", 300], ["15m", 900], ["1h", 3600], ["4h", 14_400], ["1d", 86_400],
];

/** The feed's line for [start, now], at a tier giving at most ~600 points. */
async function feedLine(address: string, start: number, now: number, feed: FeedFn): Promise<{ bars: Bar[]; sec: number }> {
  const last = FEED_TIERS[FEED_TIERS.length - 1];
  // One wide call to learn how far back the feed reaches, then the right tier for it.
  const probe = FEED_TIERS.find(([, s]) => (now - start) / s <= 5000) ?? last;
  let bars = await feed(address, probe[0], 5000).catch(() => [] as Bar[]);
  if (!bars.length) return { bars: [], sec: probe[1] };
  const from = Math.max(start, Math.floor(bars[0].timestamp / 1000));
  const tier = FEED_TIERS.find(([, s]) => (now - from) / s <= 600) ?? last;
  let sec = probe[1];
  if (tier[0] !== probe[0]) {
    const finer = await feed(address, tier[0], Math.min(5000, Math.ceil((now - from) / tier[1]) + 5)).catch(() => [] as Bar[]);
    if (finer.length) { bars = finer; sec = tier[1]; }
  }
  return { bars: sanitize(bars.filter((b) => b.timestamp >= start * 1000)), sec };
}

/**
 * Use our feed's bars only if they reach the window start, or if no provider reaches
 * further back than they do (a fresh pump coin: the feed has had it since launch).
 */
function feedWins(feed: Bar[], prov: Bar[] | undefined, windowStartMs: number, slackMs: number): boolean {
  if (!feed.length) return false;
  if (!prov || !prov.length) return true;
  if (feed[0].timestamp <= windowStartMs + slackMs) return true;
  return prov[0].timestamp >= feed[0].timestamp - slackMs;
}

// ---- requests -------------------------------------------------------------------------

const majorOf = (address: string): Major | null => MAJORS.find((m) => m.address === address) ?? null;

/** Point spacing of the short ranges: one second live, five and fifteen beyond. */
const SHORT_STEP_MS: Record<ShortRange, number> = { LIVE: 1000, "5M": 5000, "15M": 15_000 };

export async function lineChart(address: string, range: LineRange, feed: FeedFn = defaultFeed): Promise<ChartResult> {
  const major = majorOf(address);
  const now = Math.floor(Date.now() / 1000);
  if (isShortRange(range)) {
    // Live / 5m / 15m: our feed's sub-minute bars, cut to the window. No provider
    // has a fresh coin at this resolution.
    const tf = SHORT_RANGE_TF[range];
    if (major) return { data: [], source: "none", live: false, interval: CANDLE_TF_MS[tf] / 1000, more: false };
    const all = sanitize(await feed(address, tf, MAX_BARS).catch(() => [] as Bar[]));
    const step = SHORT_STEP_MS[range];
    const end = Math.floor((now * 1000) / step) * step;
    const windowStart = end - RANGE_SECONDS[range] * 1000;
    // Trades are sparse on a fresh coin: carry the last price through each step so the
    // line runs the whole window (from launch, if younger) instead of a few dots.
    const before = all.filter((b) => b.timestamp < windowStart);
    let last: number | null = before.length ? before[before.length - 1].close : null;
    const inWin = all.filter((b) => b.timestamp >= windowStart);
    const start = last != null ? windowStart : inWin.length ? Math.floor(inWin[0].timestamp / step) * step : end;
    const data: Bar[] = [];
    let i = 0;
    for (let t = start; t <= end; t += step) {
      let hi = -Infinity, lo = Infinity, open: number | null = null, vol = 0;
      while (i < inWin.length && inWin[i].timestamp < t + step) {
        const b = inWin[i++];
        if (open == null) open = b.open;
        hi = Math.max(hi, b.high); lo = Math.min(lo, b.low); vol += b.volume || 0;
        last = b.close;
      }
      if (last == null) continue;
      data.push({ timestamp: t, open: open ?? last, high: open == null ? last : hi, low: open == null ? last : lo, close: last, volume: vol });
    }
    return { data, source: "feed", live: all.length > 0, interval: step / 1000, more: false };
  }
  const feedP = major ? null : (async () => {
    const start = range === "ALL" ? now - 5 * 365 * 86_400 : now - RANGE_SECONDS[range];
    return feedLine(address, start, now, feed);
  })();

  let start: number;
  let iv: Iv;
  if (range === "ALL") {
    start = (await historyStart(address, major)) ?? now - 365 * 86_400;
    iv = pickIv(now - start);
  } else {
    start = now - RANGE_SECONDS[range];
    iv = RANGE_IV[range];
  }
  let prov = await providerBars(address, major, iv, start, now, true);

  // Younger than the window (a 3-day-old coin on 1Y): the coarse bars leave a handful
  // of points, so fetch its real life again at a finer size.
  if (prov && prov.data.length < 150) {
    const first = Math.floor(prov.data[0].timestamp / 1000);
    if (first > start + (now - start) / 2) {
      const finer = pickIv(now - first, 600);
      if (IV[finer] < IV[prov.iv]) {
        const again = await providerBars(address, major, finer, first - IV[finer], now, true);
        if (again && again.data.length > prov.data.length) prov = again;
      }
    }
  }

  const fl = feedP ? await feedP : { bars: [] as Bar[], sec: 60 };
  const span = (now - start) * 1000;
  if (feedWins(fl.bars, prov?.data, start * 1000, Math.max(2 * fl.sec * 1000, span * 0.05))) {
    return { data: fl.bars, source: "feed", live: true, interval: fl.sec, more: false };
  }
  return {
    data: prov?.data ?? [],
    source: prov?.source ?? "none",
    live: fl.bars.length > 0,
    interval: prov ? IV[prov.iv] : IV[iv],
    more: false,
  };
}

export async function candleChart(address: string, tf: CandleTf, beforeMs?: number, feed: FeedFn = defaultFeed): Promise<ChartResult> {
  const major = majorOf(address);
  const now = Math.floor(Date.now() / 1000);
  const to = beforeMs ? Math.floor(beforeMs / 1000) - 1 : now;

  if (tf === "1s" || tf === "5s" || tf === "15s") {
    // Sub-minute bars exist only in our feed, which serves its latest stretch and
    // cannot page.
    if (major || beforeMs) return { data: [], source: "feed", live: !major, interval: CANDLE_TF_MS[tf] / 1000, more: false };
    const bars = sanitize(await feed(address, tf, MAX_BARS).catch(() => [] as Bar[]));
    return { data: bars, source: "feed", live: bars.length > 0, interval: CANDLE_TF_MS[tf] / 1000, more: false };
  }

  const iv = CANDLE_IV[tf];
  const from = to - IV[iv] * MAX_BARS + 1;
  const feedP = major || beforeMs ? null : feed(address, tf, MAX_BARS).then(sanitize).catch(() => [] as Bar[]);
  const prov = await providerBars(address, major, iv, from, to, false);
  const fb = feedP ? await feedP : [];

  if (feedWins(fb, prov?.data, from * 1000, 2 * IV[iv] * 1000)) {
    return { data: fb, source: "feed", live: true, interval: IV[iv], more: true };
  }
  const data = (prov?.data ?? []).filter((b) => b.timestamp <= to * 1000);
  return { data, source: prov?.source ?? "none", live: fb.length > 0, interval: IV[iv], more: data.length > 0 };
}

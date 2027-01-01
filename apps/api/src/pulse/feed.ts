/**
 * THE pulse feed. One server-side Yellowstone gRPC connection → in-memory live
 * state → broadcast over WebSocket to every user. This is how memecoin apps
 * (Axiom/Photon/etc.) do it: no DB in the hot path, everyone sees the same stream.
 *
 * - CreateEvent  → new token (name/symbol/uri; image resolved async)
 * - TradeEvent   → live market cap / curve progress / % change / volume
 * - CompleteEvent→ graduation
 * Discriminators + bonding-curve math verified live against Corvus.
 */
import { EventEmitter } from "events";
import { PublicKey, Connection } from "@solana/web3.js";
import bs58 from "bs58";
import { createHash } from "crypto";
// Dual-write persistence: this single decoder feeds ClickHouse too (no 2nd gRPC).
import { recordToken, recordTrade, recordGraduation, recordPolyxLaunch, chDateTime } from "../clickhouse/writer";
import { getGraduatingPairs as chGraduatingPairs, getGraduatedPairs as chGraduatedPairs, getNewPairs as chNewPairs, getTokensMissingImages, getTokensMissingSocials, getSocialsForMints, getFeesForMints, getPolyxLaunches, getTokenData } from "../clickhouse/queries";
import { clickhouseEnabled } from "../clickhouse/client";
import { memo, memoStale } from "../lib/memo";
import { proxyImg } from "../lib/imgurl";
import { prefetch } from "./imagecache";
import { fetchMetadata } from "./ipfs";
import { withRisk, dropRugs } from "./risk";

const PUMP_FUN_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
// PumpSwap (pump.fun's AMM) — where tokens trade AFTER graduation. Verified live.
const PUMPSWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const WSOL = "So11111111111111111111111111111111111111112";
const SELF_CPI_DISC = "e445a52e51cb9a1d";
const CREATE_EVENT_DISC = "1b72a94ddeeb6376";
const TRADE_EVENT_DISC = "bddb7fd34ee661ee";
const COMPLETE_EVENT_DISC = "5f72619cd42e9808";

// Precomputed program-id bytes + a byte comparator so the HOT decode path compares
// pubkeys by raw bytes instead of base58-encoding every instruction key per tx.
// base58 (via new PublicKey().toBase58()) was the throughput bottleneck — this is
// what lets one thread keep up at high volume.
const PUMP_FUN_PROGRAM_BYTES = bs58.decode(PUMP_FUN_PROGRAM);
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PUMPSWAP_PROGRAM_BYTES = bs58.decode(PUMPSWAP_PROGRAM);
// Polyx's own launchpad program. Its curve events ride the same Anchor self-CPI
// wrapper as pump's, with their own discriminators (sha256("event:<Name>")[..8]).
const POLYX_PROGRAM = process.env.POLYX_LAUNCHPAD_PROGRAM || "CCkwT5o6ieiyxuJvMJNtmrVe1tBwKU7sK47QLCnfTgL4";
const POLYX_PROGRAM_BYTES = bs58.decode(POLYX_PROGRAM);
const POLYX_CREATED_DISC = "ec1329ff824e93ac";
const POLYX_TRADED_DISC = "e1ca49af932ba096";
const POLYX_GRADUATED_DISC = "33f142328cf59cc0";
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const TOTAL_SUPPLY = 1_000_000_000;
// pump.fun "Mayhem" launches are NOT standard pump.fun coins: they mint more
// than 1B (2B on the ones checked). Pricing them with the 1B constant reported
// HALF their real market cap, so supply is read per mint instead.
//
// The mint's OWNER tells you nothing here: pump.fun mints every new coin under
// Token-2022, standard and Mayhem alike, and only its older coins are on the
// original SPL Token program. See classifyMints() for why supply is the signal.

const INITIAL_REAL_TOKEN_RAW = 793_100_000 * 1e6;
/** Tokens a standard curve holds beyond its tradable reserves (kept for the migration LP). */
const CURVE_RESERVED_TOKEN_RAW = TOTAL_SUPPLY * 1e6 - INITIAL_REAL_TOKEN_RAW;
const MIGRATION_MC_SOL = 410.9;
const INITIAL_MC_SOL = 28;
// Final stretch = % of the CURVE'S TOKENS SOLD (1 - real_token_reserves / initial),
// not a share of the graduation market cap. 40% means "40% of the curve is gone".
// Was 80%, which only caught coins in the last moments before migration.
const FINAL_STRETCH_PROGRESS = Number(process.env.PULSE_FINAL_STRETCH_PCT || 40);
const MAX_RECONNECT_DELAY = 30000;

export interface PulseToken {
  address: string;
  /** Minted supply. 1B for a standard pump.fun coin, 2B for a Mayhem launch. */
  supply?: number;
  /** True for a pump.fun Mayhem launch: supply off the standard 1B, 2B usually. */
  mayhem?: boolean;
  symbol: string;
  name: string;
  logoUri: string | null;
  price: number;
  priceChange24h: number;
  volume24h: number;
  liquidity: number;
  marketCap: number;
  marketCapSol: number;
  migrationMc: number;
  txCount: number;
  buys?: number;
  sells?: number;
  // GLOBAL fees (base + priority + Jito bribes + platform protocol/creator fees)
  // summed across every transaction on this
  // coin. Goes up with tx count and how hard people bid on priority, not with
  // volume — coins with snipers/bots paying big tips rack it up fast. Low gas on
  // a big mcap is the sign of a bundled fake chart.
  feesPaidSol?: number;
  // The same total split the way Axiom's tooltip shows it, so each bucket can be
  // checked against theirs: network+priority (meta.fee), Jito bribes, terminal fees.
  dev?: string; // creator wallet, from the CreateEvent (drives the DB/DS chart markers)
  feesPrioritySol?: number;
  feesBribeSol?: number;
  feesPlatformSol?: number;
  createdAt: number;
  source: string;
  complete: boolean;
  progress: number;
  destination?: string;
  /** "polyx" when the coin trades on Polyx's own bonding curve rather than pump.fun's.
   *  Not the same as source "polyx", which also covers older pump.fun launches made
   *  through the app. */
  launchpad?: "polyx";
  /** Polyx only: the creator's cut of every trade, in bps (set at launch, max 500). */
  creatorFeeBps?: number;
  graduatedAt?: number; // when it migrated (for recency filtering of the migrated list)
  graduatingSince?: number; // when it entered final stretch — used to prune stalled coins
  lastTradeAt?: number; // last time we saw a trade — prunes dead coins from final stretch
  // socials, pulled from the token metadata JSON alongside the image
  twitter?: string;
  telegram?: string;
  website?: string;
  // internal
  priceSol?: number;
  launchPriceSol?: number;
  uri?: string;
  peakMcapUsd?: number; // highest market cap seen — used to retain "notable" coins
}

export const feedEvents = new EventEmitter();

// OHLCV candles in SOL (converted to USD at read). Built from OUR gRPC stream.
// Two tiers so we get true 1-SECOND candles for the live view AND longer history:
//   - 1s candles: a new bar every second there's a trade (short window)
//   - 1m candles: 12h window; 5m/15m/1h/... roll up from here
interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }
// Sub-minute candles are 250ms (4/sec) so a coin's trades spread into distinct
// thin candles like Axiom, instead of merging into chunky 1s blocks. Block time
// is only 1s-precise, so this fine tier is bucketed by RECEIVE time (the stream
// is smooth end-to-end, verified, so this no longer mangles wicks).
const FINE_MS = 250;
const MIN_MS = 60_000;
const MAX_1S = 1_200; // ~5 min of 250ms candles (matches the chart window; keeps
                      // per-coin candle memory bounded so GC doesn't stall the loop)
const MAX_1M = 720;   // 12h of 1-minute candles

// New-pairs retention. We keep MAX_NEW_TOKENS coins; when full we evict the OLDEST
// coin that never became "notable" (never crossed NOTABLE_MCAP_USD), so a coin that
// actually pumped stays tracked long after it cools off instead of getting dropped
// by age the moment a fresh coin appears. Only if every coin is notable do we drop
// the absolute oldest.
const MAX_NEW_TOKENS = 400;
const NOTABLE_MCAP_USD = 10_000;
// Cap the "final stretch" set. Coins enter it at final-stretch progress but many
// then dump and never graduate, so without a cap it grows unbounded — which made
// checkGraduations poll hundreds of RPC accounts per tick and stall. Evict oldest.
const MAX_GRADUATING = 150;
// How long a migrated coin stays in the list. Filters are the way to narrow it now,
// not a fixed window that silently drops coins mid-session.
const MIGRATED_HOURS = Number(process.env.PULSE_MIGRATED_HOURS || 24);
// How long after migrating we keep a coin in the PumpSwap subscription. This is the
// window where its trading is heaviest; MAX_SUB_MINTS still caps the total.
// Every coin still shown in the migrated column stays subscribed. Anything narrower
// leaves those coins frozen at their last bonding-curve trade: GOAF sat at $33.81K
// market cap and $0 liquidity for hours while it actually traded at $14M on the AMM.
const MIGRATED_WATCH_MINUTES = Number(process.env.PULSE_MIGRATED_WATCH_MINUTES || 360);

// "New" means launched within this window. Without it, a feed that stops
// delivering creates (eviction only happens on insert) shows the last coins it saw
// as new pairs forever, which is how 3-day-old coins ended up in the column.
const NEW_PAIRS_MAX_AGE_MS = Number(process.env.PULSE_NEW_PAIRS_MAX_AGE_MIN || 60) * 60_000;
// pump.fun sees transactions every second; this long without one means the stream
// is half-open (connected, delivering nothing) and must be torn down.
const STALL_MS = Number(process.env.PULSE_STALL_SECONDS || 120) * 1000;

const state = {
  connected: false,
  connecting: false,
  stream: null as any,
  lastDataAt: 0,
  lastCreateAt: 0,
  stallReconnects: 0,
  reconnectAttempts: 0,
  solPrice: 0,
  solPriceAt: 0,
  newTokens: new Map<string, PulseToken>(),
  graduatingTokens: new Map<string, PulseToken>(),
  graduatedTokens: new Map<string, PulseToken>(),
  candles1s: new Map<string, Map<number, Candle>>(),
  candles1m: new Map<string, Map<number, Candle>>(),
  imageCache: new Map<string, string>(),
  // Mints explicitly requested (a user searched/opened them) that migrated before
  // we saw them — we watch these on PumpSwap on-demand so their charts keep updating.
  watched: new Set<string>(),
  stats: { creates: 0, trades: 0, graduations: 0, pumpswap: 0 },
};

function upsertCandle(map: Map<number, Candle>, bucket: number, price: number, vol: number, cap: number) {
  const c = map.get(bucket);
  if (!c) {
    map.set(bucket, { t: bucket, o: price, h: price, l: price, c: price, v: vol });
    if (map.size > cap) { const oldest = map.keys().next().value; if (oldest !== undefined) map.delete(oldest); }
  } else {
    if (price > c.h) c.h = price;
    if (price < c.l) c.l = price;
    c.c = price;
    c.v += vol;
  }
}

// Last recorded price per mint (SOL), used to reject outlier PumpSwap decodes.
const lastPrice = new Map<string, number>();
// Newest trade timestamp per mint (ms). Tells the gap-backfill where our data ends
// so it only fetches the trades we missed while the coin wasn't subscribed.
const lastTradeAt = new Map<string, number>();

// DIAGNOSTIC: rolling samples of (now - on-chain block time) for processed trades,
// i.e. how far behind chain THIS feed actually is. Median logged in the stats line.
const feedLagSamples: number[] = [];
function sampleFeedLag(tsSec: number) {
  if (tsSec > 1_600_000_000) {
    feedLagSamples.push(Date.now() / 1000 - tsSec);
    if (feedLagSamples.length > 800) feedLagSamples.shift();
  }
}
function medianFeedLag(): number {
  if (!feedLagSamples.length) return -1;
  const a = [...feedLagSamples].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

// Record a trade into BOTH the 1s and 1m candle series (price in SOL).
function recordCandle(mint: string, priceSol: number, solAmount: number) {
  if (priceSol <= 0) return;
  lastPrice.set(mint, priceSol);
  lastTradeAt.set(mint, Date.now());
  let s = state.candles1s.get(mint);
  if (!s) { s = new Map(); state.candles1s.set(mint, s); }
  let m = state.candles1m.get(mint);
  if (!m) { m = new Map(); state.candles1m.set(mint, m); }
  const now = Date.now();
  upsertCandle(s, Math.floor(now / FINE_MS) * FINE_MS, priceSol, solAmount, MAX_1S);
  upsertCandle(m, Math.floor(now / MIN_MS) * MIN_MS, priceSol, solAmount, MAX_1M);
}

function dropCandles(mint: string) {
  state.candles1s.delete(mint);
  state.candles1m.delete(mint);
}

// Record a trade at an EXPLICIT timestamp (used by backfill for historical trades).
function recordCandleAt(mint: string, priceSol: number, solAmount: number, tsMs: number) {
  if (priceSol <= 0) return;
  if (tsMs > (lastTradeAt.get(mint) || 0)) lastTradeAt.set(mint, tsMs);
  let s = state.candles1s.get(mint);
  if (!s) { s = new Map(); state.candles1s.set(mint, s); }
  let m = state.candles1m.get(mint);
  if (!m) { m = new Map(); state.candles1m.set(mint, m); }
  upsertCandle(s, Math.floor(tsMs / FINE_MS) * FINE_MS, priceSol, solAmount, MAX_1S);
  upsertCandle(m, Math.floor(tsMs / MIN_MS) * MIN_MS, priceSol, solAmount, MAX_1M);
}

// ---- SOL price (only to render USD; not a data dependency) ------------------
async function refreshSolPrice() {
  if (Date.now() - state.solPriceAt < 30000 && state.solPrice > 0) return;
  try {
    const r = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT");
    const j = await r.json();
    if (j?.price) { state.solPrice = parseFloat(j.price); state.solPriceAt = Date.now(); return; }
  } catch {}
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd");
    const j = await r.json();
    if (j?.solana?.usd) { state.solPrice = j.solana.usd; state.solPriceAt = Date.now(); }
  } catch {}
}

// ---- decode helpers --------------------------------------------------------
function readString(buf: Buffer, offset: number): [string, number] {
  const len = buf.readUInt32LE(offset);
  offset += 4;
  return [buf.slice(offset, offset + len).toString("utf8"), offset + len];
}
function b58(buf: Buffer): string {
  return new PublicKey(buf).toBase58();
}

const NO_IMAGE = "\x00none"; // sentinel: metadata fetched OK but has no image (stop retrying)

// Superseded by the hedged multi-gateway fetch in ./ipfs. That used to rewrite every
// CID onto dweb.link because a datacenter box couldn't reach ipfs.io — which made ONE
// gateway a single point of failure for every logo and social link on the site.
// hedgedFetch tries gateways in order and falls through on slowness, so an unreachable
// or throttling gateway costs a second instead of the whole metadata pipeline.

export type Socials = { twitter?: string; telegram?: string; website?: string };

/** Socials keyed by metadata uri, so a cache HIT can restore them like the image.
 *  Without this, the FIRST resolve of a uri set the socials and every later attach
 *  set only the logo — leaving the coin with a Twitter in ClickHouse and none in
 *  memory. Memory is what /api/feed/token and the live lists serve, so the bird
 *  vanished for exactly the coins that were still on screen. */
const socialsCache = new Map<string, Socials>();

/** The in-memory token, whichever list it currently lives in. */
/**
 * The price a bonding-curve coin starts at, in SOL per token, before any buy: the
 * curve's opening virtual reserves (30 SOL against 1.073B tokens, on pump.fun and on
 * Polyx alike). Null for coins that don't start there (Mayhem, or anything we did not
 * see launch on a curve).
 */
export function launchPriceSolOf(mint: string): { priceSol: number; createdAt: number } | null {
  const t = anyToken(mint);
  if (!t || t.mayhem || !(t.launchpad === "polyx" || t.source === "pump.fun" || t.source === "polyx")) return null;
  return { priceSol: 30 / 1_073_000_000, createdAt: t.createdAt };
}

export function anyToken(mint: string): PulseToken | undefined {
  return state.newTokens.get(mint) || state.graduatingTokens.get(mint) || state.graduatedTokens.get(mint);
}

/** Fill in blanks only — never overwrite a link we already have. */
function applySocials(t: PulseToken, s: Socials | undefined) {
  if (!s) return;
  if (!t.twitter && s.twitter) t.twitter = s.twitter;
  if (!t.telegram && s.telegram) t.telegram = s.telegram;
  if (!t.website && s.website) t.website = s.website;
}

/** Socials out of a metadata JSON (top level or under `extensions`). */
export function readSocials(j: any): Socials {
  const ext = j?.extensions || {};
  const pick = (a: unknown, b: unknown) =>
    (typeof a === "string" && a ? a : typeof b === "string" && b ? b : undefined);
  return {
    twitter: pick(j?.twitter, ext.twitter) || pick(j?.twitter_url, ext.twitter_url),
    telegram: pick(j?.telegram, ext.telegram),
    website: pick(j?.website, ext.website),
  };
}

/**
 * PumpSwap's fee split, per pump.fun/docs/fees. [creatorBps, totalBps] by the coin's
 * SOL market cap — 0.300%/1.250% below 420 SOL, 0.950%/1.200% just above it, easing
 * to 0.050%/0.300% past 98,240 SOL.
 *
 * Used ONLY as a RATIO, never as a rate against volume. Fees are avoidable: a
 * non-canonical pool charges the creator 0%, and MEV routes can dodge them outright.
 * Multiplying volume by a published rate bills every one of those trades for money
 * nobody paid, and it is trivially inflated by wash volume. So the total fee is
 * MEASURED from the SOL that moved, and this table only says how that measured amount
 * splits. A trade that paid nothing measures zero and contributes zero.
 *
 * The chain states the same split per transaction — pump.fun's fee program returns
 * [lp, protocol, creator] bps inline. Observed [0,95,30] on the curve and [2,93,30]
 * and [20,5,75] on the AMM: the documented curve rate and two of these tiers.
 */
const PUMPSWAP_FEE_TIERS: Array<[number, number, number]> = [
  // [mcapSol ceiling, creator bps, total bps]
  [420, 30, 125],   [1470, 95, 120],  [2460, 90, 115],   [3440, 85, 110],
  [4420, 80, 105],  [9820, 75, 100],  [14740, 70, 95],   [19650, 65, 90],
  [24560, 60, 85],  [29470, 55, 80],  [34380, 50, 75],   [39300, 45, 70],
  [44210, 40, 65],  [49120, 35, 60],  [54030, 30, 55],   [58940, 27.5, 52.5],
  [63860, 25, 50],  [68770, 22.5, 47.5], [73681, 20, 45], [78590, 17.5, 42.5],
  [83500, 15, 40],  [88400, 12.5, 37.5], [93330, 10, 35], [98240, 7.5, 32.5],
];

/** Total PumpSwap fee (bps) the published schedule charges at this market cap. */
function pumpswapTotalBps(mcapSol: number): number {
  for (const [ceiling, , total] of PUMPSWAP_FEE_TIERS) {
    if (mcapSol < ceiling) return total;
  }
  return 30; // 98,240 SOL and above
}

/** What share of a PumpSwap fee goes to the creator at this market cap. */
function pumpswapCreatorShare(mcapSol: number): number {
  for (const [ceiling, creator, total] of PUMPSWAP_FEE_TIERS) {
    if (mcapSol < ceiling) return creator / total;
  }
  return 5 / 30; // 98,240 SOL and above
}

/**
 * The fee split pump.fun's fee program STATES for this transaction.
 *
 * It runs as an inner instruction and returns three little-endian u64s —
 * [lp_bps, protocol_bps, creator_bps] — which show up in the logs as
 * "Program return: pfeeUxB6... <base64>". Observed [0,95,30] on the bonding curve and
 * [2,93,30] / [20,5,75] on the AMM: exactly the documented curve rate and two tiers of
 * the published PumpSwap schedule.
 *
 * Needed because the TradeEvent's creator_fee field is NOT always populated even when
 * the creator fee is genuinely charged. Verified on ydHbdpZk...pump: the event reports
 * creator_fee = 0 on all 1503 of its trades, yet the chain moved 0.023703704 SOL to
 * gUeCkAuC... on a 7.901235 SOL buy — exactly the 30 bps this return declares. Trusting
 * the event field alone lost 0.30% of every one of that coin's trades.
 */
/**
 * Find a native-SOL transfer in this transaction matching `expected`, and return what
 * actually moved — or 0 if nothing did.
 *
 * This is the difference between a fee that was declared and a fee that was paid.
 * Verified on ydHbdpZk...pump once it stopped trading: 561.1667 SOL of volume, of
 * which the protocol took exactly 95.00 bps, while the creator took 7.50 bps — a
 * quarter of the 30 bps the fee program declared on those same trades.
 */
/**
 * Same idea for a fee that arrives SPLIT across legs. The protocol fee lands as two
 * transfers of half each (observed: 0.333086420 + 0.333086420 against a declared
 * 0.666173), so a single-leg match finds nothing and would wrongly report zero.
 * Returns what actually moved, or 0 if the fee was declared but never transferred.
 */
function measuredFeeSplit(tx: any, expected: number): number {
  if (!(expected > 0)) return 0;
  const pre: number[] = tx?.meta?.preBalances || [];
  const post: number[] = tx?.meta?.postBalances || [];
  if (pre.length !== post.length || !pre.length) return 0;
  const gains: number[] = [];
  for (let i = 0; i < pre.length; i++) {
    const d = (post[i] - pre[i]) / 1e9;
    if (d > 0) gains.push(d);
  }
  const tol = 0.05;
  for (const d of gains) if (Math.abs(d - expected) <= expected * tol) return d;
  const half = expected / 2;
  const halves = gains.filter((d) => Math.abs(d - half) <= half * tol);
  if (halves.length >= 2) return halves[0] + halves[1];
  if (halves.length === 1) return halves[0];
  return 0;
}

function measuredFeeLeg(tx: any, expected: number): number {
  if (!(expected > 0)) return 0;
  const pre: number[] = tx?.meta?.preBalances || [];
  const post: number[] = tx?.meta?.postBalances || [];
  if (pre.length !== post.length || !pre.length) return 0;
  // 5%: the observed creator legs cluster at 30.14 bps with a 0.58 spread, so a real
  // payment can sit ~2% off the declared amount through curve rounding. 2% was cutting
  // genuine payments — the chain shows a creator leg on 9 of 9 sampled swaps while we
  // were crediting only 68%. A fee that was skipped is absent entirely, not 5% off, so
  // this cannot let a dodged fee through.
  const tol = expected * 0.05;
  let best = 0, bestOff = Infinity;
  for (let i = 0; i < pre.length; i++) {
    const d = (post[i] - pre[i]) / 1e9;
    if (d <= 0) continue;
    const off = Math.abs(d - expected);
    if (off < bestOff) { bestOff = off; best = d; }
  }
  return bestOff <= tol ? best : 0;
}

const FEE_PROGRAM_ID = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
const FEE_RETURN_PREFIX = `Program return: ${FEE_PROGRAM_ID} `;

function feeBpsFromLogs(logs: string[] | undefined): { protocolBps: number; creatorBps: number } | null {
  if (!logs?.length) return null;
  for (const line of logs) {
    if (!line.startsWith(FEE_RETURN_PREFIX)) continue;
    try {
      const b = Buffer.from(line.slice(FEE_RETURN_PREFIX.length).trim(), "base64");
      if (b.length < 24) continue;
      return { protocolBps: Number(b.readBigUInt64LE(8)), creatorBps: Number(b.readBigUInt64LE(16)) };
    } catch { /* malformed return, try the next line */ }
  }
  return null;
}

async function resolveImage(mint: string, uri: string) {
  if (!uri) return;
  const attach = (img: string) => {
    const t = anyToken(mint);
    if (!t) return;
    if (img && !t.logoUri) t.logoUri = img;
    // Socials ride along on EVERY attach, not just the cold fetch.
    applySocials(t, socialsCache.get(uri));
  };
  const cached = state.imageCache.get(uri);
  if (cached === "") return;                        // in-flight — don't duplicate the fetch
  // Metadata fetched fine but carries no image. It can still carry a Twitter, so
  // attach what we know instead of returning empty-handed.
  if (cached === NO_IMAGE) { attach(""); return; }
  if (cached) { attach(cached); return; }           // already resolved — (re)attach
  state.imageCache.set(uri, "");                     // mark in-flight
  try {
    const j = await fetchMetadata(uri);
    if (!j) throw new Error("metadata unavailable");
    const img = typeof j?.image === "string" ? j.image : "";
    // Socials live in the same metadata JSON. Cache them by uri BEFORE the early
    // return below, so a coin whose metadata has no image still gets its links.
    const socials = readSocials(j);
    socialsCache.set(uri, socials);
    const t = anyToken(mint);
    if (t) applySocials(t, socials);
    // Successful fetch but the metadata genuinely has no image -> cache a sentinel
    // so we STOP retrying it. A network/fetch error (catch) DELETES the marker so
    // the list-getter retry re-attempts it (transient blips like slow IPFS recover).
    if (!img) { state.imageCache.set(uri, NO_IMAGE); return; }
    state.imageCache.set(uri, img);
    attach(img);
    // Pull the bytes to our own disk NOW, while the coin is seconds old. By the
    // time it reaches a user's screen /img serves it from local NVMe instead of
    // paying an IPFS gateway round trip in front of the user.
    prefetch(img);
    // Persist the resolved logo to ClickHouse so CH-served lists (new-pairs,
    // graduated) show it too — not just the in-memory (final-stretch) list. The
    // tokens table is a ReplacingMergeTree, so re-inserting the same mint with the
    // image replaces the empty-image row on read.
    if (t) recordToken({
      mint, name: t.name, symbol: t.symbol, uri, image: img, creator: devOf.get(mint) || "",
      // Socials ride along on the same write — otherwise the CH-served lists (which
      // is most rows) would never learn a coin has a Twitter, even though we just
      // read it out of the metadata two lines above.
      twitter: t.twitter || "", telegram: t.telegram || "", website: t.website || "",
      created_at: chDateTime(t.createdAt), created_slot: createSlotOf.get(mint) || 0,
    });
  } catch {
    state.imageCache.delete(uri);
  }
}

// Re-route logos through our own /img proxy so browsers don't block the IPFS gateways
// cross-origin (see the proxy route in index.ts). Applied at output time only.
const PUBLIC_API_URL = process.env.PUBLIC_API_URL || "https://api.polyx.trade";
// proxyImg is shared with the ClickHouse query layer — see ../lib/imgurl.


// ---- Polyx launches --------------------------------------------------------
// Coins created through the app's /launch flow. The web server tags the mint at
// launch time (POST /api/feed/polyx-launch); the set persists to disk so the
// badge survives restarts. usd() applies the tag on every serialization, so it
// also covers coins that get tagged after they were first seen.
const POLYX_LAUNCH_FILE = require("path").join(process.cwd(), ".polyx-launches.json");
const polyxMints = new Set<string>((() => {
  try { return JSON.parse(require("fs").readFileSync(POLYX_LAUNCH_FILE, "utf8")) as string[]; }
  catch { return []; }
})());

// ---- Jito bribes ------------------------------------------------------------
// meta.fee covers base + priority fees ONLY. Jito tips ("bribes") are plain SOL
// transfers to one of Jito's 8 tip accounts, so they have to be read off the
// balance deltas. Compared as raw bytes — no base58 encode on the hot path.
const JITO_TIP_ACCOUNTS: Uint8Array[] = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
].map((a) => bs58.decode(a));

function isJitoTipAccount(key: Uint8Array): boolean {
  if (!key || key.length !== 32) return false;
  outer: for (const t of JITO_TIP_ACCOUNTS) {
    for (let i = 0; i < 32; i++) if (key[i] !== t[i]) continue outer;
    return true;
  }
  return false;
}

/** SOL tipped to Jito in this tx (0 for the overwhelming majority). */
function jitoTipSol(tx: any): number {
  const pre = tx.meta?.preBalances, post = tx.meta?.postBalances;
  if (!pre || !post) return 0;
  const keys: Uint8Array[] = [
    ...(tx.transaction?.message?.accountKeys || []),
    ...(tx.meta?.loadedWritableAddresses || []),
    ...(tx.meta?.loadedReadonlyAddresses || []),
  ];
  let tip = 0;
  for (let i = 0; i < keys.length; i++) {
    if (!isJitoTipAccount(keys[i])) continue;
    const d = Number(post[i] ?? 0) - Number(pre[i] ?? 0);
    if (d > 0) tip += d / 1e9;
  }
  return tip;
}

// ---- Platform (terminal) fees ----------------------------------------------
// What Axiom calls "Platform Fees": the ~1% a trading terminal/bot (Axiom, Photon,
// GMGN, BullX, Trojan...) skims in the swap tx as a plain SOL transfer to its fee
// wallet. NOT pump.fun's protocol/creator fee — counting those made our Global
// Fees Paid several times everyone else's. Detected without a wallet list: SOL
// that landed on an existing account that isn't a signer, a token account, a Jito
// tip account, or any account a pump.fun/PumpSwap instruction touched (curve,
// pool, fee recipient, creator vault, user, volume accumulators).
function toIdx(a: any): ArrayLike<number> {
  if (!a) return [];
  return typeof a === "string" ? Buffer.from(a, "base64") : a;
}
function platformFeeSol(tx: any, keys: Uint8Array[]): number {
  const pre = tx.meta?.preBalances, post = tx.meta?.postBalances;
  if (!pre || !post) return 0;
  const skip = new Set<number>();
  const signers = Number(tx.transaction?.message?.header?.numRequiredSignatures ?? 1) || 1;
  for (let i = 0; i < signers; i++) skip.add(i);
  for (const b of [...(tx.meta.preTokenBalances || []), ...(tx.meta.postTokenBalances || [])]) skip.add(Number(b.accountIndex));
  const ixs: any[] = [...(tx.transaction?.message?.instructions || [])];
  for (const g of tx.meta.innerInstructions || []) for (const ix of g.instructions || []) ixs.push(ix);
  for (const ix of ixs) {
    const pk = keys[ix.programIdIndex];
    // Polyx too: its curve and creator vault take SOL on every buy, and counted here
    // they showed up as a "platform fee" on a coin with no tax.
    if (!pk || !(bytesEqual(pk, PUMP_FUN_PROGRAM_BYTES) || bytesEqual(pk, PUMPSWAP_PROGRAM_BYTES) || bytesEqual(pk, POLYX_PROGRAM_BYTES))) continue;
    const accs = toIdx(ix.accounts);
    for (let j = 0; j < accs.length; j++) skip.add(accs[j]);
  }
  let lamports = 0;
  for (let i = 0; i < keys.length; i++) {
    if (skip.has(i) || isJitoTipAccount(keys[i])) continue;
    const p0 = Number(pre[i] ?? 0);
    if (!(p0 > 0)) continue; // brand-new account = rent/funding, not a fee
    const d = Number(post[i] ?? 0) - p0;
    if (d > 0) lamports += d;
  }
  return lamports / 1e9;
}
/** Hand out a tx's platform fee across its trade events, capped at 2% of each
 *  trade's SOL so an unrelated transfer bundled into the tx can't pose as a fee. */
type PlatformPool = { left: number };
function takePlatform(pool: PlatformPool | undefined, tradeSol: number): number {
  if (!pool || pool.left <= 0) return 0;
  const t = Math.min(pool.left, tradeSol * 0.02);
  pool.left -= t;
  return t;
}

// ---- Holder book (balances, dev wallet, first-buy slot) ----------------------
// Feeds the holders panel / bubble map. No provider we have will serve a coin's
// top holders (PublicNode blocks the indexed call, Moralis dropped it), so the
// book is built from the trades this feed already decodes: every buy/sell carries
// the wallet and token amount. Wallets whose first buy shares a slot are the
// bundle signal. Bounded: 2000 wallets per coin, 3000 coins, oldest dropped.
interface HolderBook { bal: Map<string, number>; first: Map<string, number>; curve?: number; pool?: number }
const devOf = new Map<string, string>();
/** Slot each coin was created in: block 0, for the sniper stat. Bounded like devOf. */
const createSlotOf = new Map<string, number>();
const books = new Map<string, HolderBook>();
function bookOf(mint: string): HolderBook {
  let b = books.get(mint);
  if (!b) {
    b = { bal: new Map(), first: new Map() };
    books.set(mint, b);
    if (books.size > 3000) books.delete(books.keys().next().value as string);
  }
  return b;
}
function noteHolderTrade(mint: string, trader: string, tokens: number, isBuy: boolean, slot: number) {
  if (!trader || !(tokens > 0)) return;
  const b = bookOf(mint);
  const next = (b.bal.get(trader) || 0) + (isBuy ? tokens : -tokens);
  if (next > 1e-6) {
    if (b.bal.has(trader) || b.bal.size < 2000) b.bal.set(trader, next);
  } else b.bal.delete(trader);
  if (isBuy && slot && !b.first.has(trader) && b.first.size < 2000) b.first.set(trader, slot);
}
export function getHolderContext(mint: string) {
  const b = books.get(mint);
  const t = anyToken(mint);
  return {
    dev: devOf.get(mint),
    supply: t ? supplyOf(t) : TOTAL_SUPPLY,
    balances: b?.bal || new Map<string, number>(),
    firstSlot: b?.first || new Map<string, number>(),
    curve: b?.curve,
    pool: b?.pool,
  };
}

// ---- Wallet tracking -------------------------------------------------------
// Union of every wallet any connected client is tracking. The websocket layer
// recomputes this as clients come and go; the hot decode path pays one Set
// lookup per trade and only builds an event object on a hit.
const watchedTraders = new Set<string>();
export function setWatchedTraders(all: Iterable<string>): void {
  watchedTraders.clear();
  for (const a of all) watchedTraders.add(a);
}

export function tagPolyxLaunch(mint: string): void {
  if (polyxMints.has(mint)) return;
  polyxMints.add(mint);
  recordPolyxLaunch(mint).catch((e) => console.error("[pulse] polyx tag persist:", (e as Error).message));
  try { require("fs").writeFileSync(POLYX_LAUNCH_FILE, JSON.stringify([...polyxMints])); }
  catch { /* best effort — the in-memory tag still works */ }
  console.log(`[pulse] tagged polyx launch: ${mint} (${polyxMints.size} total)`);
}

/** Oldest entry that may be evicted. Polyx coins never are: there are few of them,
 *  and the Polyx filter and their pages rely on them staying in memory. */
/**
 * Which coin leaves a full New list. Coins past the New window go first (quiet ones
 * before pumpers), then the oldest quiet coin, never the one just created.
 *
 * It used to evict the oldest coin under NOTABLE_MCAP_USD, anywhere. After a few
 * hours every slot held a coin that had once pumped past $10K, so the only quiet coin
 * left was the one just launched: each new coin evicted itself and New showed only
 * the pinned Polyx coins.
 */
function newPairVictim(justAdded: string): string | undefined {
  const cutoff = Date.now() - NEW_PAIRS_MAX_AGE_MS;
  let staleQuiet: PulseToken | undefined, stale: PulseToken | undefined, quiet: PulseToken | undefined, any: PulseToken | undefined;
  const older = (a: PulseToken | undefined, b: PulseToken) => !a || b.createdAt < a.createdAt;
  for (const [m, t] of state.newTokens) {
    if (m === justAdded || t.launchpad) continue;
    const isQuiet = (t.peakMcapUsd || 0) < NOTABLE_MCAP_USD;
    if (t.createdAt < cutoff) {
      if (isQuiet && older(staleQuiet, t)) staleQuiet = t;
      if (older(stale, t)) stale = t;
    }
    if (isQuiet && older(quiet, t)) quiet = t;
    if (older(any, t)) any = t;
  }
  return (staleQuiet || stale || quiet || any)?.address;
}

function oldestEvictable(map: Map<string, PulseToken>): string | undefined {
  for (const [m, t] of map) if (!t.launchpad) return m;
  return undefined;
}

/**
 * A pulse column with every Polyx coin that belongs in it. The columns are
 * otherwise the newest N coins, and pump.fun's launch rate pushes ours out of that
 * window within minutes, which left the Polyx filter empty. A Polyx coin already in
 * the list is swapped for the live copy (it carries the launchpad tag).
 */
export function withPolyx<T extends { address: string }>(list: T[], column: "new" | "final" | "migrated"): (T | PulseToken)[] {
  const map = column === "new" ? state.newTokens : column === "final" ? state.graduatingTokens : state.graduatedTokens;
  const mine: PulseToken[] = [];
  for (const t of map.values()) if (t.launchpad) mine.push(usd(t));
  if (!mine.length) return list;
  const byAddr = new Map(mine.map((t) => [t.address, t]));
  const out: (T | PulseToken)[] = list.map((t) => byAddr.get(t.address) ?? t);
  const listed = new Set(list.map((t) => t.address));
  for (const t of mine) if (!listed.has(t.address)) out.push(t);
  return out;
}

function usd(token: PulseToken): PulseToken {
  const p = state.solPrice;
  return {
    ...token,
    source: polyxMints.has(token.address) ? "polyx" : token.mayhem ? "mayhem" : token.source,
    dev: devOf.get(token.address),
    marketCap: token.marketCapSol * p,
    price: (token.priceSol || 0) * p,
    migrationMc: MIGRATION_MC_SOL * p,
    logoUri: proxyImg(token.logoUri),
  };
}

/** A coin's own supply, falling back to the standard pump.fun 1B. */
function supplyOf(t?: PulseToken | null): number {
  return t?.supply || TOTAL_SUPPLY;
}

/**
 * Classify mints by reading them on-chain, in batches.
 *
 * An earlier version guessed from the transaction's account keys (Token-2022
 * present => Mayhem). That was wrong: Token-2022 rides along in most
 * transactions' address lookup tables, so it tagged ~97% of all coins and
 * doubled every market cap. The mint account itself is the only authoritative
 * answer, and it also carries the REAL supply, so nothing has to be assumed.
 *
 * Until a coin is classified its supply is undefined and supplyOf() falls back
 * to the standard 1B, which is the correct default for standard launches.
 */
const classifyFailed = new Set<string>();

async function classifyMints() {
  const todo: string[] = [];
  for (const m of [state.newTokens, state.graduatingTokens, state.graduatedTokens]) {
    for (const [mint, t] of m) {
      if (t.supply === undefined && !classifyFailed.has(mint)) todo.push(mint);
    }
  }
  if (!todo.length) return;
  const rpcUrl = process.env.SOLANA_RPC_URL || "https://solana-rpc.publicnode.com";
  const conn = new Connection(rpcUrl, "confirmed");
  {
    const batch = todo.slice(0, 200);
    try {
      const infos = await getParsedMints(conn, batch);
      infos.forEach((info, i) => {
        if (info === undefined) return; // that chunk errored; retried next tick
        const mint = batch[i];
        const t = anyToken(mint);
        if (!t) return;
        const parsed: any = info?.data && "parsed" in (info.data as any) ? (info.data as any).parsed : null;
        const dec = Number(parsed?.info?.decimals);
        const rawSupply = Number(parsed?.info?.supply);
        if (!parsed || !Number.isFinite(dec) || !Number.isFinite(rawSupply) || rawSupply <= 0) {
          classifyFailed.add(mint); // not a mint account we understand; stop asking
          return;
        }
        t.supply = rawSupply / 10 ** dec;
        supplyCache.set(mint, t.supply);
        // Token-2022 ownership is NOT a Mayhem signal: pump.fun now mints every
        // new coin under Token-2022 (checked against 10 consecutive live pairs,
        // all of them Token-2022). What still separates them is supply. A
        // standard pump.fun launch is exactly 1B; Mayhem launches come in at
        // other sizes, 2B most often. HEURISTIC, not an on-chain flag: pump.fun
        // publishes no program id, curve math or launch-type field, so if this
        // ever mislabels a coin the rule is what needs revisiting.
        t.mayhem = t.mayhem || Math.abs(t.supply - TOTAL_SUPPLY) / TOTAL_SUPPLY > 0.02;
        // Restate market cap on the real supply.
        t.marketCapSol = (t.priceSol || 0) * t.supply;
      });
    } catch {
      return; // transient RPC trouble; try again next tick
    }
  }
}

/**
 * getMultipleParsedAccounts in chunks of 10, aligned with `mints`.
 * publicnode (our SOLANA_RPC_URL) rejects more than 10 accounts per call; asking for
 * 100 at once failed every time, silently, so no supply was ever read and older
 * coins served from ClickHouse were never tagged Mayhem. A chunk that errors leaves
 * `undefined` (retry later); a missing account is `null`.
 */
async function getParsedMints(conn: Connection, mints: string[]): Promise<(any | null | undefined)[]> {
  const CHUNK = 10, PARALLEL = 4;
  const out: (any | null | undefined)[] = new Array(mints.length).fill(undefined);
  const starts: number[] = [];
  for (let i = 0; i < mints.length; i += CHUNK) starts.push(i);
  for (let k = 0; k < starts.length; k += PARALLEL) {
    await Promise.all(starts.slice(k, k + PARALLEL).map(async (i) => {
      try {
        const part = mints.slice(i, i + CHUNK);
        const r = await conn.getMultipleParsedAccounts(part.map((m) => new PublicKey(m)), { commitment: "confirmed" });
        r.value.forEach((v, j) => { out[i + j] = v ?? null; });
      } catch { /* leave undefined */ }
    }));
  }
  return out;
}

function newToken(mint: string, name: string, symbol: string, uri: string): PulseToken {
  return {
    address: mint,
    symbol: symbol || mint.slice(0, 6),
    name: name || symbol || mint.slice(0, 8),
    logoUri: null,
    price: 0,
    priceChange24h: 0,
    volume24h: 0,
    liquidity: 0,
    marketCap: INITIAL_MC_SOL * state.solPrice,
    marketCapSol: INITIAL_MC_SOL,
    migrationMc: MIGRATION_MC_SOL * state.solPrice,
    txCount: 0,
    buys: 0,
    sells: 0,
    feesPaidSol: 0,
    feesPrioritySol: 0,
    feesBribeSol: 0,
    feesPlatformSol: 0,
    createdAt: Date.now(),
    source: "pump.fun",
    complete: false,
    progress: 0,
    priceSol: 0,
    uri,
  };
}

// The transaction being decoded right now, split for the fee buckets. Set at the
// top of handleTransaction; decoding is synchronous, so nothing interleaves.
let txFeeNow = 0, txJitoNow = 0;
function chargeFees(token: PulseToken, gasSol: number, platformSol: number) {
  token.feesPaidSol = (token.feesPaidSol || 0) + gasSol + platformSol;
  if (gasSol > 0) {
    token.feesPrioritySol = (token.feesPrioritySol || 0) + txFeeNow;
    token.feesBribeSol = (token.feesBribeSol || 0) + txJitoNow;
  }
  token.feesPlatformSol = (token.feesPlatformSol || 0) + platformSol;
}

/** One decoded bonding-curve trade, pump.fun's or Polyx's: both curves report the
 *  same reserves after the trade, so one path prices, charts and persists them. */
interface CurveTrade {
  mint: string; signature: string; slot: number; tsSec: number;
  isBuy: boolean; trader: string; solLamports: number; tokenRaw: number;
  vSol: number; vTok: number; realSol: number; realTok: number;
  feeSol: number; creatorFeeSol: number;
}
interface CurveTradeCtx {
  gasCharged: Set<string>; txGasSol: number; platform?: PlatformPool; curveMints?: Set<string>;
  /** Set when rebuilding a coin from RPC history: chart at this block time, and skip
   *  ClickHouse and the sockets (the trade already happened; nobody needs it pushed). */
  replayMs?: number;
}
function applyCurveTrade(t: CurveTrade, cx: CurveTradeCtx): void {
  const { mint, signature, slot, tsSec, isBuy, trader, solLamports, tokenRaw, vSol, vTok, realSol, realTok, feeSol, creatorFeeSol } = t;
  if (vTok <= 0) return;
  // Include graduatedTokens: a coin can get a (sometimes premature) complete
  // event yet keep trading on the bonding curve. Without this lookup its price
  // froze the moment it was marked complete (the "nukes/stops working" bug).
  const token = state.newTokens.get(mint) || state.graduatingTokens.get(mint) || state.graduatedTokens.get(mint);
  const priceSol = (vSol / 1e9) / (vTok / 1e6);
  if (!token) {
    // NOT tracked in memory — evicted by the MAX_NEW_TOKENS cap (~15 min of
    // coins at current launch rate), or created before this process started.
    // We still RECEIVED the trade, so throwing it away was manufacturing holes
    // in the chart out of data we already had. The in-memory state needs a
    // token object; ClickHouse does not. Persist it and move on.
    if (priceSol > 0 && !cx.replayMs) {
      recordTrade({
        mint, signature, slot,
        ts: chDateTime(tsSec > 0 ? tsSec * 1000 : Date.now()),
        is_buy: isBuy ? 1 : 0,
        sol_amount: solLamports / 1e9,
        token_amount: tokenRaw / 1e6,
        price_sol: priceSol,
        mcap_sol: priceSol * supplyOf(anyToken(mint)),
        real_token_reserves: realTok,
        real_sol: realSol / 1e9,
        fee_sol: feeSol,
        creator_fee_sol: creatorFeeSol,
        gas_fee_sol: txFeeNow,
        trader,
      });
      state.stats.trades++;
    }
    return;
  }
  token.priceSol = priceSol;
  token.marketCapSol = priceSol * supplyOf(token);
  const mcapUsd = token.marketCapSol * state.solPrice;
  if (mcapUsd > (token.peakMcapUsd || 0)) token.peakMcapUsd = mcapUsd; // mark notable coins for retention
  // Liquidity = what the curve actually holds: its real SOL plus its token
  // balance (tradable reserves + the 206.9M set aside for migration) at the
  // current price. A curve is not a 50/50 pool, so "SOL side x2" came out at
  // less than half of it (11.13 SOL + $2.24K of tokens showed as $1.3K).
  token.liquidity = ((realSol / 1e9) + ((realTok + CURVE_RESERVED_TOKEN_RAW) / 1e6) * priceSol) * state.solPrice;
  token.progress = Math.max(0, Math.min(100, (1 - realTok / INITIAL_REAL_TOKEN_RAW) * 100));
  token.lastTradeAt = cx.replayMs || Date.now();
  if (!token.launchPriceSol) token.launchPriceSol = priceSol;
  token.priceChange24h = token.launchPriceSol > 0 ? ((priceSol - token.launchPriceSol) / token.launchPriceSol) * 100 : 0;
  token.volume24h += (solLamports / 1e9) * state.solPrice;
  token.txCount++;
  if (isBuy) token.buys = (token.buys || 0) + 1; else token.sells = (token.sells || 0) + 1;
  // Global fees, axiom-style: priority/base + Jito bribe (once per tx) + the
  // platform's protocol + creator fees (per trade event).
  const gasFeeSol = cx.gasCharged.has(mint) ? 0 : cx.txGasSol;
  cx.gasCharged.add(mint);
  const platformSol = takePlatform(cx.platform, solLamports / 1e9);
  // Global fees, axiom-style: priority + bribe + terminal fees. pump.fun's own
  // protocol/creator fee is NOT part of it (kept separately in fee_sol).
  chargeFees(token, gasFeeSol, platformSol);
  noteHolderTrade(mint, trader, tokenRaw / 1e6, isBuy, slot);
  bookOf(mint).curve = (realTok + CURVE_RESERVED_TOKEN_RAW) / 1e6;
  // Record at RECEIVE time so the 250ms fine candles get real sub-second
  // resolution (block time is only 1s-precise). The stream is smooth end-to-end
  // (verified), so this no longer piles a burst into one wrong bucket.
  if (cx.replayMs) recordCandleAt(mint, priceSol, solLamports / 1e9, cx.replayMs);
  else recordCandle(mint, priceSol, solLamports / 1e9);
  cx.curveMints?.add(mint);
  if (!cx.replayMs) recordTrade({ mint, signature, slot, ts: chDateTime(tsSec > 0 ? tsSec * 1000 : Date.now()), is_buy: isBuy ? 1 : 0, sol_amount: solLamports / 1e9, token_amount: tokenRaw / 1e6, price_sol: priceSol, mcap_sol: token.marketCapSol, real_token_reserves: realTok, real_sol: realSol / 1e9, fee_sol: feeSol, creator_fee_sol: creatorFeeSol, gas_fee_sol: gasFeeSol, platform_fee_sol: platformSol, trader });
  // Per-trade event for the token page's live "recent trades" panel — built +
  // broadcast ONLY when someone actually has this coin's chart open (see hasViewer).
  // Every trade goes out; the client batches them per animation frame so the
  // firehose never blocks its main thread (that's what dropped the socket).
  if (!cx.replayMs && hasViewer(mint)) {
    feedEvents.emit("trade", {
      mint, type: isBuy ? "buy" : "sell", tokenAmount: tokenRaw / 1e6,
      solAmount: solLamports / 1e9, marketCapSol: token.marketCapSol,
      marketCap: token.marketCapSol * state.solPrice,
      priceUsd: priceSol * state.solPrice, solPrice: state.solPrice,
      volume24h: token.volume24h, liquidity: token.liquidity,
      trader, signature,
      timestamp: (tsSec > 0 ? tsSec : Math.floor(Date.now() / 1000)) * 1000,
    });
  }
  if (!cx.replayMs && watchedTraders.has(trader)) {
    feedEvents.emit("wallet:trade", {
      mint, symbol: token.symbol, type: isBuy ? "buy" : "sell",
      solAmount: solLamports / 1e9, marketCap: token.marketCapSol * state.solPrice,
      trader, signature, timestamp: Date.now(),
    });
  }
  state.stats.trades++;
  if (token.progress >= FINAL_STRETCH_PROGRESS && state.newTokens.has(mint)) {
    state.newTokens.delete(mint);
    token.graduatingSince = Date.now();
    state.graduatingTokens.set(mint, token);
    if (state.graduatingTokens.size > MAX_GRADUATING) {
      // Drop the oldest graduating coin (hit final stretch long ago, never
      // graduated — dumped/stalled) so checkGraduations' RPC load stays bounded.
      const oldest = oldestEvictable(state.graduatingTokens);
      if (oldest && oldest !== mint) state.graduatingTokens.delete(oldest);
    }
  }
}

function handleTransaction(update: any) {
  const tx = update.transaction?.transaction;
  if (!tx?.meta) return;
  // Real slot, not 0. Every trade row was landing with slot=0, which threw away the
  // only on-chain ordering signal we had inside a second.
  const slot = Number(update.transaction?.slot ?? 0) || 0;
  // Mints this transaction already accounted for via a bonding-curve TradeEvent, so
  // the PumpSwap pass below cannot record the same swap a second time.
  const curveMints = new Set<string>();
  // Gas (base+priority) + Jito tip, computed ONCE per transaction. A bundled tx
  // carries several TradeEvents; charging meta.fee per EVENT multiplied the gas
  // buckets 2-7x on sniper-heavy coins (BEAST: 9 SOL shown vs 2.86 real).
  txFeeNow = Number(tx.meta?.fee ?? 0) / 1e9;
  txJitoNow = jitoTipSol(tx);
  const txGasSol = txFeeNow + txJitoNow;
  const gasCharged = new Set<string>(); // mints already billed this tx's gas
  // FULL account list, in runtime order: static keys, then the addresses resolved
  // from Address Lookup Tables (writable, then readonly). PumpSwap swaps put the
  // program + pool accounts in an ALT, so a static-only key list makes us miss every
  // migrated-coin trade — the tx is delivered by the mint filter but our own router
  // (and any programIdIndex lookup) can't see the PumpSwap program. This is why
  // charts froze the instant a coin migrated.
  const keys: Uint8Array[] = [
    ...(tx.transaction?.message?.accountKeys || []),
    ...(tx.meta?.loadedWritableAddresses || []),
    ...(tx.meta?.loadedReadonlyAddresses || []),
  ];
  const signature = tx.signature ? bs58.encode(Buffer.from(tx.signature)) : "";
  const platform: PlatformPool = { left: platformFeeSol(tx, keys) };
  const outer = tx.transaction?.message?.instructions || [];
  const inner: any[] = [];
  for (const g of tx.meta.innerInstructions || []) for (const ix of g.instructions || []) inner.push(ix);

  for (const ix of [...outer, ...inner]) {
    const progIdx = ix.programIdIndex;
    if (progIdx === undefined || !ix.data) continue;
    const pk = keys[progIdx];
    if (pk && bytesEqual(pk, POLYX_PROGRAM_BYTES)) {
      const data = typeof ix.data === "string" ? Buffer.from(ix.data, "base64") : Buffer.from(ix.data);
      handlePolyxEvent(data, { signature, slot, gasCharged, txGasSol, platform, curveMints });
      continue;
    }
    if (!pk || !bytesEqual(pk, PUMP_FUN_PROGRAM_BYTES)) continue;
    const data = typeof ix.data === "string" ? Buffer.from(ix.data, "base64") : Buffer.from(ix.data);
    if (data.length < 16 || data.slice(0, 8).toString("hex") !== SELF_CPI_DISC) continue;
    const disc = data.slice(8, 16).toString("hex");

    try {
      if (disc === CREATE_EVENT_DISC) {
        let o = 16;
        let name: string, symbol: string, uri: string;
        [name, o] = readString(data, o);
        [symbol, o] = readString(data, o);
        [uri, o] = readString(data, o);
        const mint = b58(data.slice(o, o + 32));
        if (state.newTokens.has(mint) || state.graduatingTokens.has(mint) || state.graduatedTokens.has(mint)) continue;
        const token = newToken(mint, name.trim(), symbol.trim(), uri.trim());
        // create_v2's CreateEvent ends with token_program (32) + is_mayhem_mode (1):
        // mint, bonding_curve, user, creator (4x32), timestamp (8), 4 reserve/supply
        // u64s (32), token_program (32) -> the flag sits 200 bytes past the mint.
        // Verified 2026-12-19: DIYMARS (Mayhem) = 01, CRONJOB (standard) = 00. The
        // supply heuristic can't see it this early: Mayhem's extra 1B is minted after
        // the create, so the coin flashed onto Pulse as a normal launch first.
        if (data.length > o + 200 && data[o + 200] === 1) token.mayhem = true;
        // creator sits after mint, bonding_curve, user (3x32).
        if (data.length >= o + 128) {
          devOf.set(mint, b58(data.slice(o + 96, o + 128)));
          if (devOf.size > 5000) devOf.delete(devOf.keys().next().value as string);
        }
        if (slot) {
          createSlotOf.set(mint, slot);
          if (createSlotOf.size > 5000) createSlotOf.delete(createSlotOf.keys().next().value as string);
        }
        state.newTokens.set(mint, token);
        state.lastCreateAt = Date.now();
        recordToken({ mint, name: name.trim(), symbol: symbol.trim(), uri: uri.trim(), image: "", creator: devOf.get(mint) || "", created_at: chDateTime(Date.now()), created_slot: slot || 0 });
        if (uri.trim()) resolveImage(mint, uri.trim());
        if (state.newTokens.size > MAX_NEW_TOKENS) {
          const victim = newPairVictim(mint);
          if (victim) { state.newTokens.delete(victim); dropCandles(victim); }
        }
        state.stats.creates++;
        feedEvents.emit("new", usd(token));
      } else if (disc === TRADE_EVENT_DISC) {
        let o = 16;
        const mint = b58(data.slice(o, o + 32)); o += 32;
        const solLamports = Number(data.readBigUInt64LE(o)); o += 8;
        const tokenRaw = Number(data.readBigUInt64LE(o)); o += 8; // token amount (6 decimals)
        const isBuy = data.readUInt8(o) === 1; o += 1;
        const trader = b58(data.slice(o, o + 32)); o += 32; // user
        const tsSec = Number(data.readBigInt64LE(o)); o += 8; // on-chain block time (i64 seconds)
        sampleFeedLag(tsSec);
        const vSol = Number(data.readBigUInt64LE(o)); o += 8;
        const vTok = Number(data.readBigUInt64LE(o)); o += 8;
        const realSol = Number(data.readBigUInt64LE(o)); o += 8; // real sol reserves
        const realTok = Number(data.readBigUInt64LE(o)); o += 8;
        // ACTUAL fees, straight off the event. Fees are NOT a fixed cut of volume:
        // pump.fun picks protocol bps from an on-chain market-cap tier table and adds a
        // separate creator fee, and some routes pay literally ZERO (verified live: one
        // trade came through with fee_bps=95/fee=1876032, the next with fee=0 on real
        // volume). Deriving fees from volume would invent fees those trades never paid.
        //   fee_recipient: Pubkey(32) | fee_bps: u64 | fee: u64
        //   creator: Pubkey(32)       | creator_fee_bps: u64 | creator_fee: u64
        let feeSol = 0, creatorFeeSol = 0;
        if (data.length >= o + 96) {
          o += 32;                                                  // fee_recipient
          o += 8;                                                   // fee_basis_points
          feeSol = Number(data.readBigUInt64LE(o)) / 1e9; o += 8;    // fee (lamports)
          // Declared, not necessarily charged — same as the creator fee. Keep only
          // what actually moved.
          feeSol = measuredFeeSplit(tx, feeSol);
          o += 32;                                                  // creator
          o += 8;                                                   // creator_fee_basis_points
          creatorFeeSol = Number(data.readBigUInt64LE(o)) / 1e9; o += 8;
        }
        // The event's creator_fee is unreliable — some coins report 0 on every trade
        // while the chain plainly moves the money — so MEASURE it from the lamports
        // that changed hands.
        //
        // It cannot be taken from the declared rate. The fee program announces 30 bps
        // on essentially every trade, but announcing is not charging: on
        // ydHbdpZk...pump the creator fee actually paid came to 7.50 bps of volume,
        // exactly a QUARTER of the declared 30 — three trades in four paid the creator
        // nothing. Crediting the declared rate overstated that coin by 1.26 SOL.
        // Protocol fees are not like this: they measured 95.00 bps, dead on.
        if (creatorFeeSol === 0) {
          const bps = feeBpsFromLogs(tx.meta?.logMessages);
          if (bps && bps.creatorBps > 0) {
            creatorFeeSol = measuredFeeLeg(tx, (solLamports / 1e9) * (bps.creatorBps / 10000));
          }
        }
        applyCurveTrade(
          { mint, signature, slot, tsSec, isBuy, trader, solLamports, tokenRaw, vSol, vTok, realSol, realTok, feeSol, creatorFeeSol },
          { gasCharged, txGasSol, platform, curveMints },
        );
      } else if (disc === COMPLETE_EVENT_DISC) {
        const mint = b58(data.slice(16 + 32, 16 + 64));
        const token = state.newTokens.get(mint) || state.graduatingTokens.get(mint);
        if (!token || state.graduatedTokens.has(mint)) continue;
        state.newTokens.delete(mint);
        state.graduatingTokens.delete(mint);
        token.complete = true;
        token.progress = 100;
        token.destination = "pumpswap";
    token.graduatedAt = Date.now();
        state.graduatedTokens.set(mint, token);
        recordGraduation({ mint, ts: chDateTime(Date.now()) });
        if (state.graduatedTokens.size > GRADUATED_MAX) {
          const oldest = oldestEvictable(state.graduatedTokens);
          if (oldest) { state.graduatedTokens.delete(oldest); dropCandles(oldest); }
        }
        state.stats.graduations++;
        feedEvents.emit("graduated", usd(token));
      }
    } catch { /* skip malformed */ }
  }

  // PumpSwap (post-graduation AMM). A token we track trading here = it MIGRATED.
  //
  // Skipped for a mint that already produced a bonding-curve TradeEvent above. A
  // migration or a bundled buy touches BOTH programs in one transaction, and this used
  // to record the same swap twice — once from the curve event and once from the pool
  // deltas. Verified on 7WbM...SJDU, whose 35.26 SOL bundle buy appears in both sets
  // under one signature. Every double count inflates that coin's volume and its fees.
  if (keys.some((k) => bytesEqual(k, PUMPSWAP_PROGRAM_BYTES))) {
    handlePumpSwap(tx, signature, keys, slot, curveMints, txGasSol, gasCharged, platform);
  }
}

// Price from pool reserves (uiAmount handles decimals) — IDL-independent, robust
// to pump changing their event layout. quote=WSOL(9), base=token.
// Last PumpSwap price of coins NOT in memory, for the outlier check below. Bounded
// LRU: one entry per recently traded coin, never one per coin ever seen.
const ammRef = new Map<string, number>();
const AMM_REF_MAX = 50_000;

function handlePumpSwap(tx: any, signature = "", keys: Uint8Array[] = [], slot = 0, curveMints?: Set<string>, txGasSol = 0, gasCharged?: Set<string>, platform?: PlatformPool) {
  const post = tx.meta.postTokenBalances || [];
  if (!post.length) return;
  const mints = [...new Set(post.map((b: any) => b.mint))].filter((m: any) => m && m !== WSOL) as string[];
  if (mints.length !== 1) return;
  const mint = mints[0];
  if (curveMints?.has(mint)) return; // already recorded from this tx's curve event
  const token = state.newTokens.get(mint) || state.graduatingTokens.get(mint) || state.graduatedTokens.get(mint);
  // "live": a coin we track or someone has open. Only those get in-memory candles and
  // holder books; every other PumpSwap trade is still decoded and stored in ClickHouse,
  // so any coin's full history survives without memory growing with every coin ever.
  const live = !!token || state.watched.has(mint);
  if (!live && !PUMPSWAP_ALL) return;
  // A Polyx coin trades on Polyx's own curve/pool; a PumpSwap pool someone opened
  // for it must not mark it migrated or overwrite its price.
  if (token?.launchpad) return;

  // Price from the actual swap DELTAS (balance changes), NOT absolute max reserves.
  // Otherwise a large unrelated holder or a big wrapped-SOL account gets picked as
  // the "reserve" and spikes the price. Only accounts involved in the swap have a
  // non-zero delta; the pool leg is the largest delta on each side.
  const preByIdx = new Map<number, any>();
  for (const b of (tx.meta.preTokenBalances || [])) preByIdx.set(b.accountIndex, b);
  let tokenDelta = 0, solDelta = 0;
  for (const b of post) {
    const pb = preByIdx.get(b.accountIndex);
    const d = Number(b.uiTokenAmount?.uiAmount || 0) - Number(pb?.uiTokenAmount?.uiAmount || 0);
    if (b.mint === mint) { if (Math.abs(d) > Math.abs(tokenDelta)) tokenDelta = d; }
    else if (b.mint === WSOL) { if (Math.abs(d) > Math.abs(solDelta)) solDelta = d; }
  }
  const absTok = Math.abs(tokenDelta), absSol = Math.abs(solDelta);
  if (absTok <= 0 || absSol <= 0) return;
  const priceSol = absSol / absTok;
  const volSol = absSol;

  /**
   * PumpSwap fees, read off the SOL that actually moved — not a rate we assumed.
   *
   * This handler decodes balance deltas rather than the program's event, so there was
   * no fee field and every AMM trade stored fee_sol = 0. Over 6h that summed to exactly
   * zero across every migrated coin — tens of thousands of trades, thousands of SOL of
   * volume — which left a graduated coin's headline "fees paid" being nothing but the
   * one bundle buy that completed its bonding curve. That is how a coin with no real
   * trading since migration cleared a 0.5 SOL fee filter.
   *
   * Both parties to a swap touch the COIN: the pool holds it, the trader receives or
   * sends it. Fee recipients only ever touch WSOL. So the fee is every WSOL gain whose
   * owner has no token account for this mint in the transaction.
   *
   * Verified against a live swap: 0.00952 + 0.000317 + 0.000317 = 0.010154 SOL against
   * a 1.2718 SOL pool leg (~0.8%), matching the 20/5/75 bps the fee program returns.
   * Taking "all gains but the largest" instead reported 12-14% of volume, because a
   * trader who wraps SOL owns a WSOL account too and their wrap dwarfs the pool leg.
   */
  /**
   * A pool being FILLED is not a trade.
   *
   * At migration the bonding curve hands the new pool both sides at once — for
   * 7WbM...SJDU that was 206,900,000 tokens and 67.405853768 SOL to owner 5Liv6AQrg8,
   * which this decoder read as a 67 SOL swap. It is the single largest "trade" that
   * coin ever had, and the same 206.9M/67.4 pair shows up on every migration because
   * it is the standard seeding amount. Counted as volume it invents fees that nobody
   * paid, on top of distorting the chart.
   *
   * In a swap the pool gives one asset and takes the other. Only a liquidity event
   * moves both the same way for the same account.
   */
  //
  // Matched narrowly: ONE account must receive BOTH full sides — the largest coin
  // delta and the largest WSOL delta, both incoming. A first attempt only required
  // "gained coin and gained some WSOL", which also describes an ordinary buyer who
  // wrapped SOL and kept the change; that dropped every AMM trade on the floor.
  let isLiquidityEvent = false;
  for (const b of post) {
    if (isLiquidityEvent) break;
    if (b.mint !== mint || !b.owner) continue;
    const coinD = Number(b.uiTokenAmount?.uiAmount || 0) - Number(preByIdx.get(b.accountIndex)?.uiTokenAmount?.uiAmount || 0);
    if (coinD <= 0 || coinD !== tokenDelta) continue; // must be THE coin leg, incoming
    for (const w of post) {
      if (w.mint !== WSOL || w.owner !== b.owner) continue;
      const solD = Number(w.uiTokenAmount?.uiAmount || 0) - Number(preByIdx.get(w.accountIndex)?.uiTokenAmount?.uiAmount || 0);
      if (solD > 0 && solD === solDelta) { isLiquidityEvent = true; break; } // and THE sol leg
    }
  }
  if (isLiquidityEvent) return;

  const coinOwners = new Set<string>();
  for (const b of post) if (b.mint === mint && b.owner) coinOwners.add(b.owner);
  for (const b of (tx.meta.preTokenBalances || [])) if (b.mint === mint && b.owner) coinOwners.add(b.owner);
  let feeSol = 0;
  const feeLegs: number[] = [];
  for (const b of post) {
    if (b.mint !== WSOL || !b.owner || coinOwners.has(b.owner)) continue;
    const pb = preByIdx.get(b.accountIndex);
    const d = Number(b.uiTokenAmount?.uiAmount || 0) - Number(pb?.uiTokenAmount?.uiAmount || 0);
    if (d > 0) { feeSol += d; feeLegs.push(d); }
  }
  // A fee is a fraction of the trade. Anything near the trade size is a misread of a
  // routing hop, and storing it would poison the column all over again.
  if (!(feeSol > 0) || feeSol > volSol * 0.05) feeSol = 0;
  // Leg measurement misses whole classes of trades (fee paid in native SOL,
  // owner overlap, bundles tripping the 5% guard), and those were billed ZERO,
  // which is why our platform-fee totals ran ~half the reference's. The venue's
  // published schedule is what those trades actually paid, so estimate from it
  // whenever measurement comes up empty.
  if (feeSol === 0 && volSol > 0) {
    feeSol = volSol * (pumpswapTotalBps(priceSol * supplyOf(anyToken(mint))) / 10000);
  }

  // The creator's slice OF WHAT WAS ACTUALLY PAID. feeSol above is measured from the
  // SOL that moved, so a trade routed to dodge fees contributes nothing here instead
  // of being billed at a rate it never paid.
  //
  // feeSol is the TOTAL fee, so the protocol column has to be the remainder. Storing
  // the total in fee_sol AND a share of it in creator_fee_sol counted the creator
  // portion twice: every consumer sums the two columns, which put this venue at
  // 177.32 bps when 125 is the documented ceiling. The bonding curve never had the
  // problem because its event reports protocol and creator as separate amounts.
  const creatorFeeSol = feeSol * pumpswapCreatorShare(priceSol * supplyOf(anyToken(mint)));
  const protocolFeeSol = Math.max(0, feeSol - creatorFeeSol);

  // Safety net: drop an egregious outlier so one bad decode can't spike the chart.
  const ref = lastPrice.get(mint) ?? ammRef.get(mint);
  if (ref && ref > 0 && (priceSol > ref * 20 || priceSol < ref * 0.05)) return;
  if (!live) {
    ammRef.delete(mint);
    ammRef.set(mint, priceSol);
    if (ammRef.size > AMM_REF_MAX) ammRef.delete(ammRef.keys().next().value as string);
  }

  // Gas + tip for THIS tx, at most once per coin (handleTransaction shares the set).
  const gasFeeSolAmm = gasCharged?.has(mint) ? 0 : txGasSol;
  gasCharged?.add(mint);
  const platformSolAmm = takePlatform(platform, volSol);

  if (token) {
    // Migration: was on the bonding curve, now trading on PumpSwap.
    if (state.newTokens.has(mint) || state.graduatingTokens.has(mint)) {
      state.newTokens.delete(mint);
      state.graduatingTokens.delete(mint);
      token.complete = true;
      token.progress = 100;
      token.destination = "pumpswap";
      // Global Fees Paid is WHOLE-LIFE (bonding curve + AMM), matching the
      // reference trackers. The old reset-at-migration made our number a
      // fraction of everyone else's for every migrated coin.
    token.graduatedAt = Date.now();
      state.graduatedTokens.set(mint, token);
      feedEvents.emit("graduated", usd(token));
    }
    token.priceSol = priceSol;
    token.marketCapSol = priceSol * supplyOf(token);
    if (!token.launchPriceSol) token.launchPriceSol = priceSol;
    token.priceChange24h = token.launchPriceSol > 0 ? ((priceSol - token.launchPriceSol) / token.launchPriceSol) * 100 : 0;
    token.volume24h += volSol * state.solPrice;
    chargeFees(token, gasFeeSolAmm, platformSolAmm);
    token.txCount++;
  }
  if (live) recordCandle(mint, priceSol, volSol); // keep charting under the same mint
  // Per-trade event for the live trades panel. Buy/sell from the pool's token
  // reserve change (pool = largest token holder): pool loses tokens => user bought.
  let poolPre = 0, poolPost = -1, poolOwner = "";
  for (const b of post) {
    if (b.mint !== mint) continue;
    const amt = Number(b.uiTokenAmount?.uiAmount || 0);
    if (amt > poolPost) { poolPost = amt; poolPre = Number(preByIdx.get(b.accountIndex)?.uiTokenAmount?.uiAmount || 0); poolOwner = b.owner || ""; }
  }
  const isBuy = poolPost < poolPre;
  // The pool's SOL side: the WSOL account owned by the same pool authority as its coin
  // vault. Liquidity = both sides at the current price. Without this a migrated coin
  // kept the curve's liquidity from the moment it graduated, forever.
  let poolSol = 0;
  if (poolOwner) {
    for (const b of post) {
      if (b.mint === WSOL && b.owner === poolOwner) poolSol = Math.max(poolSol, Number(b.uiTokenAmount?.uiAmount || 0));
    }
  }
  if (token && poolSol > 0 && poolPost > 0) token.liquidity = (poolSol + poolPost * priceSol) * state.solPrice;
  const trader = keys[0] ? b58(Buffer.from(keys[0])) : "";
  if (live) {
    noteHolderTrade(mint, trader, absTok, isBuy, slot);
    if (poolPost >= 0) { const hb = bookOf(mint); hb.pool = poolPost; hb.curve = undefined; }
  }
  // Persist post-migration trades too, so ClickHouse holds a graduated coin's full
  // history (not just its bonding-curve life) and the chart's durable fallback works
  // after migration. real_token_reserves isn't tracked on PumpSwap (pool AMM) -> 0.
  const gasFeeSolTrade = gasFeeSolAmm; // already once-per-tx-per-mint (0 on repeats)
  recordTrade({
    mint, signature, slot, ts: chDateTime(Date.now()), is_buy: isBuy ? 1 : 0,
    sol_amount: volSol, token_amount: absTok, price_sol: priceSol,
    mcap_sol: priceSol * supplyOf(token), real_token_reserves: 0, real_sol: poolSol, trader,
    fee_sol: protocolFeeSol, creator_fee_sol: creatorFeeSol,
    gas_fee_sol: gasFeeSolTrade, platform_fee_sol: platformSolAmm,
  });
  if (hasViewer(mint)) {
    feedEvents.emit("trade", {
      mint, type: isBuy ? "buy" : "sell", tokenAmount: absTok,
      solAmount: volSol, marketCapSol: priceSol * supplyOf(token),
      marketCap: priceSol * supplyOf(token) * state.solPrice,
      priceUsd: priceSol * state.solPrice, solPrice: state.solPrice,
      volume24h: token?.volume24h ?? 0, liquidity: token?.liquidity ?? 0,
      trader, signature, timestamp: Date.now(),
    });
  }
  if (watchedTraders.has(trader)) {
    feedEvents.emit("wallet:trade", {
      mint, symbol: token?.symbol ?? mint.slice(0, 6), type: isBuy ? "buy" : "sell",
      solAmount: volSol, marketCap: priceSol * supplyOf(token) * state.solPrice,
      trader, signature, timestamp: Date.now(),
    });
  }
  state.stats.pumpswap++;
}

// ---- gRPC subscription (bonding-curve firehose + scoped PumpSwap) ----------
// CommitmentLevel loads lazily with the client; stash it so we can re-write the
// subscription when the set of migrated tokens changes.
let commitmentLevel: any = null;
let lastSubSig = "";
// Keep tracking this many most-recent migrated coins CONTINUOUSLY (hours of
// retention at real graduation rates), so a chart doesn't freeze after migration.
// Bounded, not infinite, on purpose: subscribing to ALL PumpSwap trades (every
// migrated coin ever) is the firehose that overloaded the single decoder and lagged
// new pairs by minutes. A few hundred recent, mostly-quiet mints is cheap; the whole
// program is not. The gap-backfill only covers coins older than this window.
const GRADUATED_MAX = 120;
// Was a hard 180 to stay inside the trial provider's ~50 TPS ceiling. On our own
// node the provider ceiling is gone (the geyser filter limits are ours to set), so
// this is env-tunable — but raise it deliberately: the remaining constraint is the
// single Node decoder in this process, not the node. See the note in pumpswapWatchMints.
// 180 was sized for the rented trial node (~50 TPS) whose geyser capped a filter at
// 10 accounts. We own the node now and set its filter limits ourselves (1000), so the
// only real constraint is this process keeping up — watch feedLag after changing it.
const MAX_SUB_MINTS = Number(process.env.PULSE_MAX_SUB_MINTS || 500);
// Subscribe to the WHOLE PumpSwap program, so every migrated coin's trades are
// stored for good, not just the coins migrated in the last few hours or open on
// someone's screen. Measured 2026-12-22 at ~31 tx/s next to pump.fun's ~14: well
// within one decoder now that the trial provider's 50 TPS ceiling is gone. Set
// PULSE_PUMPSWAP_ALL=false to go back to the per-mint watch list.
const PUMPSWAP_ALL = String(process.env.PULSE_PUMPSWAP_ALL ?? "true").toLowerCase() !== "false";

// Mints trading on PumpSwap (post-migration). We watch ONLY these, never the full
// PumpSwap firehose — that's what blows the rate limit. Scoped like this it's tiny.
//
// Priority matters: `watched` (a user is looking at the chart) and `graduating`
// (about to migrate) are EXPLICIT intent and must never be evicted by capacity —
// otherwise an open chart silently stops updating. We keep all of those, then fill
// the remaining slots with the MOST-RECENT graduated coins. (The old version built
// one graduated-first Set and sliced the tail, which dropped viewed/just-migrated
// coins once the union passed the cap — that was the "stops tracking after
// migration" bug.)
function pumpswapWatchMints(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (m: string) => { if (!seen.has(m)) { seen.add(m); out.push(m); } };
  // ONLY coins someone is actively viewing + coins about to migrate. On the trial gRPC
  // (~50 TPS) the pump.fun firehose plus a WIDE PumpSwap subscription leaves no headroom,
  // so one high-volume coin tips the whole stream over and the relay RST_STREAMs it —
  // wiping EVERY coin for that window. Keeping PumpSwap scoped to just viewed+graduating
  // keeps baseline load low so a spike doesn't kill the stream. A migrated coin is added
  // live the instant someone opens it (watchMint -> immediate resubscribe).
  for (const m of state.watched) add(m);              // explicit view — always keep
  for (const m of state.graduatingTokens.keys()) add(m); // about to migrate — always keep
  // Coins that JUST migrated. Their trading moves to PumpSwap the moment they
  // graduate, and without this we saw almost none of it — one coin had 100+ on-chain
  // transactions in two minutes while we captured 2. That is why migrated coins showed
  // near-zero fees, volume and txns: we were only watching coins someone had open.
  // Newest-first and capped, so this stays bounded no matter how many migrate.
  const recent = Array.from(state.graduatedTokens.values())
    .filter((t) => (t.graduatedAt ?? 0) > Date.now() - MIGRATED_WATCH_MINUTES * 60_000)
    .sort((a, b) => (b.graduatedAt ?? 0) - (a.graduatedAt ?? 0));
  for (const t of recent) add(t.address);
  return out.slice(0, MAX_SUB_MINTS);
}

// Explicitly watch a mint's PumpSwap trades on-demand (e.g. a user opened an
// already-migrated coin we didn't see graduate). Picked up by maybeResubscribe().
const MAX_WATCHED = Number(process.env.PULSE_MAX_WATCHED || 120);
export function watchMint(mint: string) {
  const isNew = !state.watched.has(mint);
  // Refresh recency (delete + re-add moves it to the end) so a chart that's polling
  // getCandles every second stays newest and is never evicted while it's open.
  state.watched.delete(mint);
  state.watched.add(mint);
  if (state.watched.size > MAX_WATCHED) {
    const oldest = state.watched.values().next().value;
    if (oldest) state.watched.delete(oldest);
  }
  // A brand-new watched mint isn't in the live gRPC subscription yet — rewrite it NOW
  // instead of waiting up to 3s for the next resubscribe tick. That tick delay (plus
  // propagation) is why opening an already-migrated coin took ~10s to start charting;
  // new pairs are instant only because the whole pump.fun program is always subscribed.
  if (isNew) maybeResubscribe().catch(() => {});
}

// Mints with a live chart open right now — maintained by the websocket layer via
// subscribe:token / unsubscribe:token (ref-counted so multiple viewers of the same
// coin count correctly). The decoder builds + broadcasts a per-trade event ONLY for
// these. Under a volume storm it was doing that allocation + socket.io broadcast for
// ALL ~400+ tracked coins on every single trade — almost all with nobody watching —
// which is what pushed the single decode thread behind (feedLag). Candle building and
// ClickHouse persistence still run for every coin, so history is never lost.
const viewerCounts = new Map<string, number>();
export function addViewer(mint: string) {
  viewerCounts.set(mint, (viewerCounts.get(mint) || 0) + 1);
}
export function removeViewer(mint: string) {
  const n = (viewerCounts.get(mint) || 0) - 1;
  if (n <= 0) viewerCounts.delete(mint);
  else viewerCounts.set(mint, n);
}
export function hasViewer(mint: string): boolean {
  return viewerCounts.has(mint);
}

function buildSubscribeRequest() {
  const transactions: any = {
    // Bonding-curve activity: creates / trades / graduations.
    pump: { vote: false, failed: false, accountInclude: [PUMP_FUN_PROGRAM], accountExclude: [], accountRequired: [] },
    // Polyx's own launchpad: every create, trade and graduation on it.
    polyx: { vote: false, failed: false, accountInclude: [POLYX_PROGRAM], accountExclude: [], accountRequired: [] },
  };
  const mints = pumpswapWatchMints();
  if (PUMPSWAP_ALL) {
    transactions.pumpswap = { vote: false, failed: false, accountInclude: [PUMPSWAP_PROGRAM], accountExclude: [], accountRequired: [] };
  } else if (mints.length > 0) {
    // Post-migration trades for tokens we track/view. Per-mint (NOT the whole
    // PumpSwap program) — subscribing to the entire AMM firehose overloads the
    // single decoder and backs up the pump.fun (new-pairs) stream.
    transactions.pumpswap = { vote: false, failed: false, accountInclude: mints, accountExclude: [], accountRequired: [] };
  }
  return {
    slots: {}, accounts: {}, transactions,
    transactionsStatus: {}, blocks: {}, blocksMeta: {}, entry: {},
    commitment: commitmentLevel, accountsDataSlice: [],
  };
}

function writeSubscription(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!state.stream) return resolve();
    state.stream.write(buildSubscribeRequest(), (err: Error | null) => (err ? reject(err) : resolve()));
  });
}

// When a token is watched/migrates, re-write the subscription so its PumpSwap trades
// start streaming. Only re-writes when the watched-mint set actually changes.
async function maybeResubscribe() {
  if (PUMPSWAP_ALL) return; // the subscription is the whole program; nothing to update
  if (!state.connected || !state.stream) return;
  // Sort so a pure reordering (same membership) doesn't churn the subscription;
  // we only re-write when the SET of watched mints actually changes.
  const sig = [...pumpswapWatchMints()].sort().join(",");
  if (sig === lastSubSig) return;
  lastSubSig = sig;
  try { await writeSubscription(); } catch { /* retry next tick */ }
}

// ---- connection ------------------------------------------------------------
async function connect(endpoint: string, token?: string) {
  if (state.connected || state.connecting) return;
  state.connecting = true;
  try {
    await refreshSolPrice();
    const { default: Client, CommitmentLevel } = await import("@triton-one/yellowstone-grpc");
    // PROCESSED for lowest latency. The stream itself is real-time (verified 0-lag
    // through the relay); keeping the API able to keep up is about NOT choking the
    // event loop — see the bounded candle memory (MAX_1S) and cheap decode hot path.
    commitmentLevel = CommitmentLevel.PROCESSED;
    const client = new Client(endpoint, token || undefined, { "grpc.max_receive_message_length": 64 * 1024 * 1024 });
    const stream = await client.subscribe();
    state.stream = stream;
    state.lastDataAt = Date.now();
    // A replaced stream can still emit error/end after the watchdog swapped it out;
    // without this check that late event tears down the NEW connection.
    const current = () => state.stream === stream;
    stream.on("data", (u: any) => { if (!current()) return; state.lastDataAt = Date.now(); try { handleTransaction(u); } catch {} });
    stream.on("error", (e: Error) => { if (!current()) return; console.error("[pulse] stream error:", e.message); teardown(endpoint, token); });
    stream.on("end", () => { if (!current()) return; console.warn("[pulse] stream ended"); teardown(endpoint, token); });
    // Bonding-curve firehose + PumpSwap trades scoped to tokens we already track
    // (post-migration). maybeResubscribe() re-writes this as new tokens migrate.
    await writeSubscription();
    lastSubSig = [...pumpswapWatchMints()].sort().join(",");
    state.connected = true;
    state.connecting = false;
    state.reconnectAttempts = 0;
    console.log(`[pulse] connected to ${endpoint} — one gRPC stream for everyone`);
  } catch (err) {
    console.error("[pulse] connect failed:", (err as Error).message);
    state.connecting = false;
    teardown(endpoint, token);
  }
}

function teardown(endpoint: string, token?: string) {
  state.connected = false;
  state.connecting = false;
  state.stream = null;
  state.reconnectAttempts++;
  const delay = Math.min(1000 * 2 ** state.reconnectAttempts, MAX_RECONNECT_DELAY);
  setTimeout(() => connect(endpoint, token), delay);
}

// Cheap, targeted migration check: read ONLY the graduating tokens' bonding-curve
// accounts and look at the on-chain `complete` flag. Definitive, and avoids
// subscribing to the whole PumpSwap firehose (which blows the trial rate limit).
// Bonding curve layout: [8 disc][vTok u64][vSol u64][realTok u64][realSol u64]
//                       [supply u64][complete bool @ offset 48].
function bondingCurvePda(mint: string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()],
    new PublicKey(PUMP_FUN_PROGRAM)
  )[0];
}

let checkingGrads = false;
async function checkGraduations() {
  // Guard: never let two passes overlap — with a large graduating set the RPC calls
  // pile up faster than 15s and the passes stack, hammering the RPC until detection
  // stalls entirely (that's what made the migrated list go empty).
  if (checkingGrads || state.graduatingTokens.size === 0) return;
  checkingGrads = true;
  try {
    // Prune stalled coins FIRST. A coin stuck in "final stretch" for over 40 min without
    // graduating has dumped or died — there's otherwise no exit from graduatingTokens
    // except graduating, so the list rotted with hours-old corpses. Evicting them keeps
    // the list fresh and shrinks the RPC check below.
    const nowMs = Date.now();
    const MAX_FINAL_STRETCH_MS = 90 * 60 * 1000; // 1h30m hard cap
    const INACTIVE_MS = 20 * 60 * 1000; // no trade in 20m => dead, drop it
    for (const [m, t] of state.graduatingTokens) {
      if (t.graduatingSince == null) t.graduatingSince = nowMs; // backfill pre-restart
      const tooOld = nowMs - t.graduatingSince > MAX_FINAL_STRETCH_MS;
      const dead = nowMs - (t.lastTradeAt ?? t.graduatingSince) > INACTIVE_MS;
      if ((tooOld || dead) && !t.launchpad) {
        state.graduatingTokens.delete(m);
        dropCandles(m);
      }
    }
    if (state.graduatingTokens.size === 0) return;
    const rpc = process.env.SOLANA_RPC_URL || "https://solana-rpc.publicnode.com";
    const conn = new Connection(rpc, "confirmed");
    const entries = [...state.graduatingTokens];
    const CONC = 12; // bounded concurrency instead of one-at-a-time
    for (let i = 0; i < entries.length; i += CONC) {
      await Promise.all(entries.slice(i, i + CONC).map(async ([mint, token]) => {
        // Polyx coins have no pump.fun curve, so the missing account below would read
        // as "migrated to PumpSwap". Their own Graduated event moves them instead.
        if (token.launchpad) return;
        try {
          // Per-call timeout: a single hung RPC call must NOT hang the whole pass
          // (that would leave checkingGrads=true forever and kill graduation detection).
          const info = await Promise.race([
            conn.getAccountInfo(bondingCurvePda(mint)),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error("rpc-timeout")), 8000)),
          ]);
          // Account gone (migrated) OR complete flag set → graduated.
          const complete = !info || info.data.length <= 48 || info.data[48] === 1;
          if (!complete) return;
          state.graduatingTokens.delete(mint);
          token.complete = true;
          token.progress = 100;
          token.destination = "pumpswap";
          token.graduatedAt = Date.now();
          state.graduatedTokens.set(mint, token);
          recordGraduation({ mint, ts: chDateTime(Date.now()) }); // persist to ClickHouse (was missing!)
          state.stats.graduations++;
          feedEvents.emit("graduated", usd(token));
          if (state.graduatedTokens.size > GRADUATED_MAX) {
            const oldest = oldestEvictable(state.graduatedTokens);
            if (oldest) { state.graduatedTokens.delete(oldest); dropCandles(oldest); }
          }
        } catch { /* try next tick */ }
      }));
    }
  } finally {
    checkingGrads = false;
  }
}

// ---- Polyx launchpad --------------------------------------------------------
interface PolyxCtx extends CurveTradeCtx { signature: string; slot: number }

/** Decode one Polyx self-CPI event (create / trade / graduate) into the feed. */
function handlePolyxEvent(data: Buffer, cx: PolyxCtx): void {
  if (data.length < 16 || data.slice(0, 8).toString("hex") !== SELF_CPI_DISC) return;
  const disc = data.slice(8, 16).toString("hex");
  try {
    if (disc === POLYX_CREATED_DISC) {
      // mint | creator | creator_fee_bps u16 | name | symbol | uri | bonding_curve | timestamp i64 | ...
      let o = 16;
      const mint = b58(data.slice(o, o + 32)); o += 32;
      const creator = b58(data.slice(o, o + 32)); o += 32;
      const creatorFeeBps = data.readUInt16LE(o); o += 2;
      let name: string, symbol: string, uri: string;
      [name, o] = readString(data, o);
      [symbol, o] = readString(data, o);
      [uri, o] = readString(data, o);
      o += 32;
      const tsSec = Number(data.readBigInt64LE(o));
      // Creator and fee rate first: after a restart the coin is usually back in memory
      // before the replay reaches its launch, and returning early here left it with no
      // creator, so the Launched tab (which lists coins by creator) came up empty.
      devOf.set(mint, creator);
      const existing = anyToken(mint);
      if (existing) {
        existing.creatorFeeBps = creatorFeeBps;
        existing.launchpad = "polyx";
        return;
      }
      const createdMs = tsSec > 0 ? tsSec * 1000 : Date.now();
      const token = newToken(mint, name.trim(), symbol.trim(), uri.trim());
      token.launchpad = "polyx";
      token.source = "polyx";
      token.creatorFeeBps = creatorFeeBps;
      token.createdAt = createdMs;
      devOf.set(mint, creator);
      notPolyx.delete(mint);
      state.newTokens.set(mint, token);
      // tokens is a ReplacingMergeTree keyed by mint, so a replay rewriting it is harmless.
      recordToken({ mint, name: name.trim(), symbol: symbol.trim(), uri: uri.trim(), image: "", creator, created_at: chDateTime(createdMs), created_slot: cx.slot });
      if (uri.trim()) resolveImage(mint, uri.trim());
      tagPolyxLaunch(mint);
      state.stats.creates++;
      if (!cx.replayMs) feedEvents.emit("new", usd(token));
    } else if (disc === POLYX_TRADED_DISC) {
      // mint | user | is_buy | sol_amount | token_amount | creator_fee | v_sol | v_tok
      // | real_sol | real_tok | creator | creator_fee_bps u16 | creator_fee_accrued | timestamp
      let o = 16;
      const mint = b58(data.slice(o, o + 32)); o += 32;
      const trader = b58(data.slice(o, o + 32)); o += 32;
      const isBuy = data[o] === 1; o += 1;
      const u64 = () => { const v = Number(data.readBigUInt64LE(o)); o += 8; return v; };
      const solLamports = u64();
      const tokenRaw = u64();
      const creatorFee = u64();
      const vSol = u64();
      const vTok = u64();
      const realSol = u64();
      const realTok = u64();
      o += 32;
      const creatorFeeBps = data.readUInt16LE(o); o += 2 + 8;
      const tsSec = Number(data.readBigInt64LE(o));
      notePolyxTrade(trader, {
        mint, signature: cx.signature, isBuy,
        // What the wallet actually paid / got: the fee rides on top of a buy and
        // comes out of a sale.
        solAmount: (isBuy ? solLamports + creatorFee : solLamports - creatorFee) / 1e9,
        tokenAmount: tokenRaw / 1e6,
        ts: (tsSec > 0 ? tsSec * 1000 : cx.replayMs || Date.now()),
      });
      if (!anyToken(mint)) {
        // Created before this process was listening. Rebuild the coin from chain,
        // and hold this trade until that is done in case the history misses it.
        if (cx.replayMs) return;
        const q = polyxPending.get(mint) || [];
        if (q.length < 500) q.push({ data, cx: { ...cx, gasCharged: new Set() }, fee: txFeeNow });
        polyxPending.set(mint, q);
        notPolyx.delete(mint);
        ensurePolyxCoin(mint).catch(() => {});
        return;
      }
      const known = anyToken(mint);
      if (known) known.creatorFeeBps = creatorFeeBps;
      applyCurveTrade(
        { mint, signature: cx.signature, slot: cx.slot, tsSec, isBuy, trader, solLamports, tokenRaw, vSol, vTok, realSol, realTok,
          // No protocol fee on Polyx; the creator fee is exact on the event.
          feeSol: 0, creatorFeeSol: creatorFee / 1e9 },
        cx,
      );
    } else if (disc === POLYX_GRADUATED_DISC) {
      // mint | real_sol | real_tok | user | bonding_curve | timestamp
      const mint = b58(data.slice(16, 48));
      const tsSec = Number(data.readBigInt64LE(16 + 32 + 8 + 8 + 32 + 32));
      const token = state.newTokens.get(mint) || state.graduatingTokens.get(mint);
      if (!token || state.graduatedTokens.has(mint)) return;
      state.newTokens.delete(mint);
      state.graduatingTokens.delete(mint);
      token.complete = true;
      token.progress = 100;
      token.destination = "polyx";
      token.graduatedAt = tsSec > 0 ? tsSec * 1000 : Date.now();
      state.graduatedTokens.set(mint, token);
      recordGraduation({ mint, ts: chDateTime(token.graduatedAt) });
      state.stats.graduations++;
      if (!cx.replayMs) feedEvents.emit("graduated", usd(token));
    }
  } catch { /* skip malformed */ }
}

// Every Polyx curve trade, per wallet. Rebuilt from chain with the coins, so a
// wallet's Polyx positions are right on any device, including trades it made
// before the app logged them locally (a launch's own first buy, for one).
interface PolyxWalletTrade { mint: string; signature: string; isBuy: boolean; solAmount: number; tokenAmount: number; ts: number }
const polyxTradesByWallet = new Map<string, PolyxWalletTrade[]>();
const polyxTradeKeys = new Set<string>();
function notePolyxTrade(wallet: string, t: PolyxWalletTrade) {
  const key = `${t.signature}:${t.mint}:${t.isBuy ? 1 : 0}:${t.tokenAmount}`;
  if (!t.signature || polyxTradeKeys.has(key)) return;
  polyxTradeKeys.add(key);
  const list = polyxTradesByWallet.get(wallet) || [];
  list.push(t);
  polyxTradesByWallet.set(wallet, list);
}
/** Polyx coins this wallet created (from the launch events this feed decoded). */
export async function getPolyxLaunchesBy(creator: string): Promise<string[]> {
  const mints = new Set<string>(polyxMints);
  for (const m of [state.newTokens, state.graduatingTokens, state.graduatedTokens]) {
    for (const t of m.values()) if (t.launchpad === "polyx") mints.add(t.address);
  }
  const unknown = [...mints].filter((m) => !devOf.has(m)).slice(0, 50);
  await Promise.all(unknown.map((m) => fillPolyxCreator(m).catch(() => {})));
  return [...mints].filter((m) => devOf.get(m) === creator);
}

export function getPolyxTradesFor(wallet: string): PolyxWalletTrade[] {
  return [...(polyxTradesByWallet.get(wallet) || [])].sort((a, b) => a.ts - b.ts);
}

const notPolyx = new Set<string>();
const polyxRebuilding = new Map<string, Promise<boolean>>();
const polyxPending = new Map<string, { data: Buffer; cx: PolyxCtx; fee: number }[]>();

function polyxCurvePda(mint: string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bonding_curve"), new PublicKey(mint).toBuffer()],
    new PublicKey(POLYX_PROGRAM),
  )[0];
}

function polyxConn(): Connection {
  // Rebuilding a Polyx coin needs getProgramAccounts / getSignaturesForAddress, which
  // publicnode refuses without a personal token: use the indexing RPC when set.
  return new Connection(process.env.POLYX_INDEX_RPC_URL || process.env.SOLANA_RPC_URL || process.env.POLYX_LAUNCHPAD_RPC || "https://solana-rpc.publicnode.com", "confirmed");
}

/** Our program's events in one RPC-fetched transaction, in execution order. */
function polyxEventsInTx(tx: any): Buffer[] {
  const msg = tx?.transaction?.message;
  if (!msg || tx.meta?.err) return [];
  const str = (k: any) => (k?.toBase58 ? k.toBase58() : String(k));
  const keys: string[] = [
    ...(msg.staticAccountKeys || msg.accountKeys || []).map(str),
    ...(tx.meta?.loadedAddresses?.writable || []).map(str),
    ...(tx.meta?.loadedAddresses?.readonly || []).map(str),
  ];
  const out: Buffer[] = [];
  for (const g of tx.meta?.innerInstructions || []) {
    for (const ix of g.instructions || []) {
      if (keys[ix.programIdIndex] !== POLYX_PROGRAM || !ix.data) continue;
      const b = Buffer.from(bs58.decode(ix.data));
      if (b.length >= 16 && b.slice(0, 8).toString("hex") === SELF_CPI_DISC) out.push(b);
    }
  }
  return out;
}

/**
 * Make sure a Polyx coin is in memory, rebuilding it from its on-chain history if
 * it is not (created before this process started, or evicted). Resolves false for
 * a mint that is not a Polyx coin. Concurrent callers share one rebuild.
 */
export function ensurePolyxCoin(mint: string): Promise<boolean> {
  const known = anyToken(mint);
  if (known) {
    // In memory but restored without its tag (snapshot / ClickHouse row): the
    // Polyx filter and withPolyx only see coins whose launchpad is set.
    if (!devOf.has(mint) || known.launchpad !== "polyx") fillPolyxCreator(mint).catch(() => {});
    return Promise.resolve(true);
  }
  if (notPolyx.has(mint)) return Promise.resolve(false);
  let p = polyxRebuilding.get(mint);
  if (!p) {
    p = rebuildPolyxCoin(mint).finally(() => polyxRebuilding.delete(mint));
    polyxRebuilding.set(mint, p);
  }
  return p;
}

/**
 * A coin restored into memory without its launch event (snapshot, or a replay that
 * found it already present) has no creator, and the Launched tab lists coins by
 * creator. The curve account stores both: creator at byte 40, creator_fee_bps at
 * 113 (8 disc | mint | creator | 5 x u64 | complete u8 | creator_fee_bps u16 | ...).
 */
async function fillPolyxCreator(mint: string): Promise<void> {
  const info = await polyxConn().getAccountInfo(polyxCurvePda(mint));
  if (!info || info.owner.toBase58() !== POLYX_PROGRAM || info.data.length < 115) return;
  devOf.set(mint, b58(info.data.subarray(40, 72)));
  const t = anyToken(mint);
  if (t) { t.creatorFeeBps = info.data.readUInt16LE(113); t.launchpad = "polyx"; }
}

const POLYX_MAX_HISTORY = 3000;

/** Curve layout: disc 8 | mint 32 | creator 32 | v_tok | v_sol | real_tok | real_sol
 *  | total_supply (u64s) | complete u8 | creator_fee_bps u16 | ... */
async function restorePolyxFromCurve(mint: string, d: Buffer): Promise<void> {
  if (d.length < 115 || !clickhouseEnabled()) return;
  const row: any = await getTokenData(mint, state.solPrice);
  if (!row?.symbol) return;
  const creator = b58(d.subarray(40, 72));
  const vTok = Number(d.readBigUInt64LE(72));
  const vSol = Number(d.readBigUInt64LE(80));
  const realTok = Number(d.readBigUInt64LE(88));
  const realSol = Number(d.readBigUInt64LE(96));
  const complete = d[112] === 1;
  if (vTok <= 0 || anyToken(mint)) return;
  const token = newToken(mint, String(row.name || ""), String(row.symbol || ""), "");
  token.launchpad = "polyx";
  token.source = "polyx";
  token.creatorFeeBps = d.readUInt16LE(113);
  token.createdAt = Number(row.createdAt) || Date.now();
  token.logoUri = row.logoUri || null;
  const priceSol = (vSol / 1e9) / (vTok / 1e6);
  token.priceSol = priceSol;
  token.marketCapSol = priceSol * supplyOf(token);
  token.liquidity = ((realSol / 1e9) + ((realTok + CURVE_RESERVED_TOKEN_RAW) / 1e6) * priceSol) * state.solPrice;
  token.progress = complete ? 100 : Math.max(0, Math.min(100, (1 - realTok / INITIAL_REAL_TOKEN_RAW) * 100));
  token.complete = complete;
  devOf.set(mint, creator);
  notPolyx.delete(mint);
  polyxMints.add(mint);
  (complete ? state.graduatedTokens : token.progress >= FINAL_STRETCH_PROGRESS ? state.graduatingTokens : state.newTokens).set(mint, token);
}

async function rebuildPolyxCoin(mint: string): Promise<boolean> {
  let curve: PublicKey;
  try { curve = polyxCurvePda(mint); } catch { return false; }
  const conn = polyxConn();
  let info;
  try { info = await conn.getAccountInfo(curve); } catch { return false; } // RPC trouble: ask again later
  if (!info || info.owner.toBase58() !== POLYX_PROGRAM) {
    notPolyx.add(mint);
    if (notPolyx.size > 20000) notPolyx.delete(notPolyx.values().next().value as string);
    return false;
  }
  // Every signature on the curve, newest first, then replayed oldest first.
  const sigs: { signature: string; err: any; blockTime?: number | null }[] = [];
  let before: string | undefined;
  while (sigs.length < POLYX_MAX_HISTORY) {
    const page = await conn.getSignaturesForAddress(curve, { before, limit: 1000 });
    sigs.push(...page);
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  const ordered = sigs.filter((s) => !s.err).reverse();
  const seen = new Set<string>();
  const CONC = 8;
  let trades = 0;
  for (let i = 0; i < ordered.length; i += CONC) {
    const chunk = ordered.slice(i, i + CONC);
    const txs = await Promise.all(chunk.map((s) =>
      conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null)));
    chunk.forEach((s, j) => {
      const tx = txs[j];
      seen.add(s.signature);
      if (!tx) return;
      txFeeNow = Number(tx.meta?.fee ?? 0) / 1e9;
      txJitoNow = 0;
      const replayMs = ((tx.blockTime ?? s.blockTime ?? 0) * 1000) || Date.now();
      const cx: PolyxCtx = { signature: s.signature, slot: tx.slot, gasCharged: new Set(), txGasSol: txFeeNow, replayMs };
      for (const ev of polyxEventsInTx(tx)) { handlePolyxEvent(ev, cx); trades++; }
    });
  }
  // Trades that arrived live while this ran, unless the history already had them.
  const pending = polyxPending.get(mint) || [];
  polyxPending.delete(mint);
  for (const p of pending) {
    if (seen.has(p.cx.signature)) continue;
    txFeeNow = p.fee; txJitoNow = 0;
    handlePolyxEvent(p.data, p.cx);
  }
  // The free RPCs prune old history, so an older coin's launch may not be in it.
  // Its curve account is still live: rebuild the coin from that plus the name,
  // ticker and image ClickHouse kept when it launched.
  if (!anyToken(mint)) await restorePolyxFromCurve(mint, info.data).catch(() => {});
  const ok = !!anyToken(mint);
  console.log(`[pulse] polyx rebuild ${mint.slice(0, 8)}: ${ordered.length} txs, ${trades} events, ${ok ? "ok" : "no create found"}`);
  return ok;
}

/** Every Polyx coin we know of, rebuilt from chain. Bonding curves are 133-byte
 *  accounts owned by the program; the tagged-launch file is the fallback when the
 *  RPC will not serve getProgramAccounts. */
async function rebuildPolyxCoins(): Promise<void> {
  // Launch tags persist in ClickHouse; the disk file does not survive a deploy.
  if (clickhouseEnabled()) {
    try { for (const m of await getPolyxLaunches()) polyxMints.add(m); }
    catch (e) { console.error("[pulse] polyx tags load:", (e as Error).message); }
  }
  let mints: string[] = [];
  try {
    const accts = await polyxConn().getProgramAccounts(new PublicKey(POLYX_PROGRAM), {
      filters: [{ dataSize: 133 }],
      dataSlice: { offset: 8, length: 32 },
    });
    mints = accts.map((a) => b58(Buffer.from(a.account.data)));
  } catch { /* RPC without getProgramAccounts: the tags below still cover them */ }
  mints = [...new Set([...mints, ...polyxMints])];
  for (const m of mints.slice(0, 300)) await ensurePolyxCoin(m).catch(() => false);
}

// ---- on-demand RPC backfill (past coins) -----------------------------------
const backfilling = new Set<string>();
const backfilled = new Set<string>();

function decodeBondingTrade(tx: any, _mint: string): { priceSol: number; solAmount: number } | null {
  try {
    const msg = tx?.transaction?.message;
    if (!msg) return null;
    const keys = (msg.staticAccountKeys || msg.accountKeys || []).map((k: any) => (k.toBase58 ? k.toBase58() : k));
    const all = [...(msg.compiledInstructions || msg.instructions || [])];
    for (const g of tx.meta?.innerInstructions || []) all.push(...(g.instructions || []));
    for (const ix of all) {
      const pid = keys[ix.programIdIndex];
      if (pid !== PUMP_FUN_PROGRAM || !ix.data) continue;
      const data = typeof ix.data === "string" ? bs58.decode(ix.data) : Buffer.from(ix.data);
      const b = Buffer.from(data);
      if (b.length < 16 || b.slice(0, 8).toString("hex") !== SELF_CPI_DISC || b.slice(8, 16).toString("hex") !== TRADE_EVENT_DISC) continue;
      let o = 16 + 32; // skip prefix + mint
      const solLamports = Number(b.readBigUInt64LE(o)); o += 8;
      o += 8 + 1 + 32 + 8; // tokenAmount, isBuy, user, ts
      const vSol = Number(b.readBigUInt64LE(o)); o += 8;
      const vTok = Number(b.readBigUInt64LE(o));
      if (vTok <= 0) return null;
      return { priceSol: (vSol / 1e9) / (vTok / 1e6), solAmount: solLamports / 1e9 };
    }
  } catch { /* skip */ }
  return null;
}

// Reconstruct a past token's chart from historical bonding-curve transactions via
// RPC. Rate-capped (~8 req/s) so it can't starve the live feed or blow the trial
// limit. On-demand + cached: runs once per token, then served from candles.
export async function backfillToken(mint: string): Promise<void> {
  if (backfilling.has(mint) || backfilled.has(mint) || hasCandles(mint)) return;
  backfilling.add(mint);
  try {
    const rpc = process.env.SOLANA_RPC_URL || "https://solana-rpc.publicnode.com";
    const conn = new Connection(rpc, "confirmed");
    const sigs = (await conn.getSignaturesForAddress(bondingCurvePda(mint), { limit: 1000 }))
      .slice(0, 200)  // recent 200 txns is plenty for a chart, bounds RPC cost
      .reverse();     // oldest-first so candle eviction keeps the newest
    let n = 0, i = 0;
    for (const s of sigs) {
      try {
        const tx = await conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
        const t = decodeBondingTrade(tx, mint);
        if (t) { recordCandleAt(mint, t.priceSol, t.solAmount * state.solPrice, (s.blockTime || 0) * 1000); n++; }
      } catch { /* skip tx */ }
      if (++i % 8 === 0) await new Promise((r) => setTimeout(r, 1000)); // ~8 req/s
    }
    backfilled.add(mint);
    console.log(`[pulse] backfilled ${mint.slice(0, 8)} — ${n} trades`);
  } catch (e) {
    console.error("[pulse] backfill failed:", (e as Error).message);
  } finally {
    backfilling.delete(mint);
  }
}

export function isBackfilling(mint: string): boolean {
  return backfilling.has(mint) || backfilled.has(mint);
}

// ---- PumpSwap gap backfill (post-migration holes) --------------------------
// A migrated coin that nobody viewed for a while ages out of the PumpSwap filter,
// so we capture NONE of its trades in that window — not in memory, not in
// ClickHouse (CH only holds what the feed saw). Resuming the live subscription
// doesn't fill that hole. When a chart is opened and its newest candle is stale,
// pull the missed PumpSwap trades straight from RPC and fill the gap.
const pumpBackfilling = new Set<string>();
const gapCooldown = new Map<string, number>();
const GAP_STALE_MS = 8000;    // candle older than this => a gap to fill
const GAP_COOLDOWN_MS = 12000; // don't re-scan the same mint more than this often

// Decode a PumpSwap swap from an RPC transaction (same delta math as the live
// handler): the largest token delta vs the largest WSOL delta = the swap price.
function decodePumpSwapTradeRpc(tx: any, mint: string): { priceSol: number; solAmount: number } | null {
  const post = tx?.meta?.postTokenBalances || [];
  if (!post.length) return null;
  const preByIdx = new Map<number, any>();
  for (const b of (tx.meta.preTokenBalances || [])) preByIdx.set(b.accountIndex, b);
  let tokenDelta = 0, solDelta = 0;
  for (const b of post) {
    const pb = preByIdx.get(b.accountIndex);
    const d = Number(b.uiTokenAmount?.uiAmount || 0) - Number(pb?.uiTokenAmount?.uiAmount || 0);
    if (b.mint === mint) { if (Math.abs(d) > Math.abs(tokenDelta)) tokenDelta = d; }
    else if (b.mint === WSOL) { if (Math.abs(d) > Math.abs(solDelta)) solDelta = d; }
  }
  const absTok = Math.abs(tokenDelta), absSol = Math.abs(solDelta);
  if (absTok <= 0 || absSol <= 0) return null;
  return { priceSol: absSol / absTok, solAmount: absSol };
}

async function backfillPumpSwapGap(mint: string, sinceMs: number): Promise<void> {
  if (pumpBackfilling.has(mint)) return;
  pumpBackfilling.add(mint);
  try {
    const rpc = process.env.SOLANA_RPC_URL || "https://solana-rpc.publicnode.com";
    const conn = new Connection(rpc, "confirmed");
    // Most-recent trades touching the mint; keep only those newer than our data
    // (the gap) and replay oldest-first so candle eviction keeps the newest.
    const sigs = (await conn.getSignaturesForAddress(new PublicKey(mint), { limit: 150 }))
      .filter((s) => !s.err && (s.blockTime || 0) * 1000 > sinceMs)
      .reverse();
    let n = 0, i = 0;
    for (const s of sigs) {
      try {
        const tx = await conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
        const t = decodePumpSwapTradeRpc(tx, mint);
        if (t) { recordCandleAt(mint, t.priceSol, t.solAmount * state.solPrice, (s.blockTime || 0) * 1000); n++; }
      } catch { /* skip tx */ }
      if (++i % 8 === 0) await new Promise((r) => setTimeout(r, 1000)); // ~8 req/s
    }
    if (n) console.log(`[pulse] pumpswap-gap ${mint.slice(0, 8)} filled ${n} trades`);
  } catch (e) {
    console.error("[pulse] pumpswap-gap failed:", (e as Error).message);
  } finally {
    pumpBackfilling.delete(mint);
  }
}

// Called when a chart is opened. If this is a migrated coin whose newest candle is
// stale, fill the missed PumpSwap trades from RPC. Cheap-gated: skips coins still on
// the bonding curve (their gaps are handled by backfillToken) and rate-limited per mint.
function maybeFillPumpSwapGap(mint: string) {
  if (PUMPSWAP_ALL) return; // every PumpSwap trade is already captured live
  if (state.newTokens.has(mint) || state.graduatingTokens.has(mint)) return; // still on curve
  const now = Date.now();
  if (now - (gapCooldown.get(mint) || 0) < GAP_COOLDOWN_MS) return;
  const newest = lastTradeAt.get(mint) || 0;
  if (newest && now - newest < GAP_STALE_MS) return; // data is fresh, no gap
  gapCooldown.set(mint, now);
  const since = newest || now - 30 * 60 * 1000; // no data at all => last 30 min
  backfillPumpSwapGap(mint, since).catch(() => {});
}

// ---- public API ------------------------------------------------------------

/**
 * Resolve logos for coins that never got one.
 *
 * recordToken only writes an image when the coin is STILL in memory at the moment its
 * metadata resolves — so anything evicted first (newTokens caps at 400, ~15 min of
 * launches) keeps image='' forever, and the lists are served from ClickHouse. That is
 * why ~25-47% of coins had no logo regardless of age. This sweeps them up.
 */
let imageSweepBusy = false;
async function backfillMissingImages() {
  if (!clickhouseEnabled() || imageSweepBusy) return;
  imageSweepBusy = true;
  try {
    // Five days: as long as a coin can sit in a pulse list. Six hours let a coin that
    // missed its window stay blank for the rest of its life on the page.
    const rows: any[] = await getTokensMissingImages(200, 120);
    let fixed = 0;
    // The resolver is on loopback, so the old batch of 10 every 30s was leaving
    // coins logo-less for minutes when more than half of them were resolvable the
    // whole time — a brand-new coin would sit blank while the sweep worked through
    // the queue. 24 at a time closes that window without stampeding anything.
    for (let i = 0; i < rows.length; i += 24) {
      const batch = rows.slice(i, i + 24);
      await Promise.all(batch.map(async (r) => {
        try {
          const j = await fetchMetadata(String(r.uri));
          const img = typeof j?.image === "string" ? j.image.trim() : "";
          if (!img) return;
          // We already paid for the metadata fetch — take the socials too, and put
          // them in memory as well as ClickHouse (see backfillMissingSocials).
          const s = readSocials(j);
          socialsCache.set(String(r.uri), s);
          const t = anyToken(r.mint);
          if (t) { if (!t.logoUri) t.logoUri = img; applySocials(t, s); }
          recordToken({
            mint: r.mint, name: r.name || "", symbol: r.symbol || "",
            uri: String(r.uri), image: img, creator: devOf.get(r.mint) || "",
            twitter: s.twitter || "", telegram: s.telegram || "", website: s.website || "",
            created_at: chDateTime(Number(r.created_ms) || Date.now()), created_slot: createSlotOf.get(r.mint) || 0,
          });
          prefetch(img);
          fixed++;
        } catch { /* try again next sweep */ }
      }));
    }
    if (fixed) console.log(`[pulse] image backfill: resolved ${fixed}/${rows.length} missing logos`);
  } catch (e) {
    console.error("[pulse] image backfill failed:", (e as Error).message);
  } finally {
    imageSweepBusy = false;
  }
}

/**
 * Backfill socials for coins that resolved a logo before we stored them.
 *
 * The retry rule is the opposite of the image sweep's. A coin with no logo is
 * broken and worth re-attempting; a coin with no Twitter is just a coin with no
 * Twitter, and most of them are — so re-querying them forever would be a permanent
 * pointless load on the IPFS gateways. `socialsChecked` holds every uri we've
 * fetched, so each coin costs exactly one metadata read for the life of the process.
 */
const socialsChecked = new Set<string>();
let socialSweepBusy = false;

/**
 * Copy socials we already hold in ClickHouse onto the in-memory tokens.
 *
 * The durable row is routinely AHEAD of memory — a backfill in an earlier process
 * wrote it, or the coin was re-added to a list after a restart — and no sweep will
 * repair that, because the sweeps look for rows MISSING socials and this row isn't
 * one. Meanwhile /api/feed/token and the live lists answer from memory whenever the
 * coin is still tracked, so the coin has a Twitter in the database and no bird on
 * screen. One small query per tick, bounded by what is actually in memory.
 */
/**
 * Copy DURABLE gas-fee and buy/sell totals onto the in-memory tokens.
 *
 * Memory only counts what has traded since this process started, so after any restart
 * a coin's feesPaidSol (gas fees) is a fraction of its real total.
 */
async function hydrateFeesFromCH() {
  if (!clickhouseEnabled()) return;
  const mints: string[] = [];
  for (const m of [state.newTokens, state.graduatingTokens, state.graduatedTokens]) {
    for (const mint of m.keys()) mints.push(mint);
  }
  if (!mints.length) return;
  try {
    const rows = await getFeesForMints([...new Set(mints)].slice(0, 900));
    for (const r of rows) {
      const t = anyToken(String(r.mint));
      if (!t) continue;
      const durable = Number(r.fees_sol) || 0;
      // SET, don't max: the deduped durable sum is the truth. max() preserved
      // inflated legacy values (gas written per-event before the dedup fix).
      // Worst case a set loses <8s of live accrual until the next hydrate.
      if (durable > 0) t.feesPaidSol = durable;
      const b = Number(r.buys) || 0, se = Number(r.sells) || 0;
      if (b > (t.buys || 0)) t.buys = b;
      if (se > (t.sells || 0)) t.sells = se;
    }
  } catch (e) {
    console.error("[pulse] fee hydrate failed:", (e as Error).message);
  }
}

async function hydrateSocialsFromCH() {
  if (!clickhouseEnabled()) return;
  const need: string[] = [];
  for (const m of [state.newTokens, state.graduatingTokens, state.graduatedTokens]) {
    for (const [mint, t] of m) {
      if (!t.twitter && !t.telegram && !t.website) need.push(mint);
    }
  }
  if (!need.length) return;
  try {
    const rows = await getSocialsForMints([...new Set(need)].slice(0, 800));
    let n = 0;
    for (const r of rows) {
      const t = anyToken(String(r.mint));
      if (!t) continue;
      applySocials(t, {
        twitter: r.twitter || undefined,
        telegram: r.telegram || undefined,
        website: r.website || undefined,
      });
      n++;
    }
    if (n) console.log(`[pulse] socials hydrate: ${n} in-memory coins picked up links from CH`);
  } catch (e) {
    console.error("[pulse] socials hydrate failed:", (e as Error).message);
  }
}
async function backfillMissingSocials() {
  if (!clickhouseEnabled() || socialSweepBusy) return;
  socialSweepBusy = true;
  try {
    const rows: any[] = await getTokensMissingSocials(150);
    const todo = rows.filter((r) => r.uri && !socialsChecked.has(String(r.uri)));
    let fixed = 0;
    for (let i = 0; i < todo.length; i += 16) {
      await Promise.all(todo.slice(i, i + 16).map(async (r) => {
        const uri = String(r.uri);
        socialsChecked.add(uri); // mark before the await: one attempt, win or lose
        try {
          const j = await fetchMetadata(uri);
          if (!j) return;
          const s = readSocials(j);
          if (!s.twitter && !s.telegram && !s.website) return; // genuinely has none
          // Patch MEMORY as well as ClickHouse. Writing only the durable row is how a
          // coin ended up with a Twitter in CH and none on screen: /api/feed/token and
          // the live lists answer from memory whenever the coin is still tracked, so a
          // CH-only write is invisible for exactly the coins a user is looking at.
          socialsCache.set(uri, s);
          const t = anyToken(r.mint);
          if (t) applySocials(t, s);
          recordToken({
            mint: r.mint, name: r.name || "", symbol: r.symbol || "",
            uri, image: String(r.image || ""), creator: "",
            twitter: s.twitter || "", telegram: s.telegram || "", website: s.website || "",
            created_at: chDateTime(Number(r.created_ms) || Date.now()), created_slot: 0,
          });
          fixed++;
        } catch { /* one shot; the uri is already marked */ }
      }));
    }
    if (fixed) console.log(`[pulse] socials backfill: ${fixed}/${todo.length} coins got links`);
  } catch (e) {
    console.error("[pulse] socials backfill failed:", (e as Error).message);
  } finally {
    socialSweepBusy = false;
  }
}

export function startPulseFeed() {
  const endpoint = process.env.GRPC_ENDPOINT;
  if (!endpoint) { console.log("[pulse] GRPC_ENDPOINT not set — feed disabled"); return; }
  // Log our outbound IP so it can be whitelisted with the gRPC provider (Corvus).
  fetch("https://api.ipify.org")
    .then((r) => r.text())
    .then((ip) => console.log(`[pulse] >>> OUTBOUND IP (whitelist this with the gRPC provider): ${ip} <<<`))
    .catch(() => {});
  setInterval(() => { refreshSolPrice().catch(() => {}); }, 30000);
  setInterval(() => { checkGraduations().catch(() => {}); }, 15000);
  setInterval(() => sweepImages(), 5000); // retry missing logos off the hot path
  // ...and sweep the durable store for coins whose logo never landed at all.
  setInterval(() => { backfillMissingImages().catch(() => {}); }, 10000);
  // Slower than the image sweep: nothing is visibly broken while it runs, and the
  // checked-set means it goes quiet on its own once it has seen everything.
  setInterval(() => { backfillMissingSocials().catch(() => {}); }, 20000);
  setTimeout(() => { backfillMissingSocials().catch(() => {}); }, 25000);
  // Cheap and idempotent, so it runs more often than the metadata sweep.
  setInterval(() => { hydrateSocialsFromCH().catch(() => {}); }, 8000);
  setInterval(() => { hydrateFeesFromCH().catch(() => {}); }, 8000);
  // Read new mints on-chain for their real supply and whether they are Mayhem.
  setInterval(() => { classifyMints().catch(() => {}); }, 6000);
  setTimeout(() => { classifyMints().catch(() => {}); }, 3000);
  setTimeout(() => { hydrateFeesFromCH().catch(() => {}); }, 5000);
  setTimeout(() => { hydrateSocialsFromCH().catch(() => {}); }, 6000);
  setTimeout(() => { backfillMissingImages().catch(() => {}); }, 15000);
  // Keep the PumpSwap filter in sync with the set of migrated tokens.
  setInterval(() => { maybeResubscribe().catch(() => {}); }, 3000);
  setInterval(() => {
    const s = state.stats;
    console.log(`[pulse] creates=${s.creates} trades=${s.trades} ps=${s.pumpswap} grads=${s.graduations} new=${state.newTokens.size} grad-ing=${state.graduatingTokens.size} watch=${pumpswapWatchMints().length} conn=${state.connected} feedLag=${medianFeedLag().toFixed(1)}s`);
  }, 60000);
  connect(endpoint, process.env.GRPC_TOKEN);
  // Half-open stream watchdog. Errors and ends already reconnect; a stream that stays
  // "connected" while delivering nothing did not, and froze the feed for days.
  setInterval(() => {
    if (!state.connected || !state.stream || !state.lastDataAt) return;
    const idle = Date.now() - state.lastDataAt;
    if (idle < STALL_MS) return;
    state.stallReconnects++;
    console.error(`[pulse] no gRPC data for ${Math.round(idle / 1000)}s — reconnecting (stall #${state.stallReconnects})`);
    const dead = state.stream;
    state.stream = null; // detach first so its late events are ignored
    try { dead.cancel?.(); } catch {}
    try { dead.destroy?.(); } catch {}
    teardown(endpoint, process.env.GRPC_TOKEN);
  }, 30_000);
  // Seed final stretch from ClickHouse ~20s after boot (once CH + SOL price are ready),
  // then keep it topped up every 3 min so it survives restarts and storm gaps.
  setTimeout(() => { backfillGraduatingFromCH().catch(() => {}); }, 20000);
  setInterval(() => { backfillGraduatingFromCH().catch(() => {}); }, 180000);
  // Polyx coins live entirely on-chain, so rebuild them after every restart.
  setTimeout(() => { rebuildPolyxCoins().catch((e) => console.error("[pulse] polyx rebuild:", (e as Error).message)); }, 8000);
  // The boot rebuild runs once; an RPC error or rate limit during it used to leave
  // every Polyx coin missing until the next deploy. Coins already in memory are a
  // no-op, so retrying is cheap.
  setInterval(() => { rebuildPolyxCoins().catch(() => {}); }, 180_000);
}

export function isPulseConnected() { return state.connected; }

/** For /health: whether the feed is actually moving, not just connected. */
export function getFeedHealth() {
  const ago = (t: number) => (t ? Math.round((Date.now() - t) / 1000) : null);
  return {
    configured: Boolean(process.env.GRPC_ENDPOINT),
    connected: state.connected,
    lastDataSecondsAgo: ago(state.lastDataAt),
    lastCreateSecondsAgo: ago(state.lastCreateAt),
    stallReconnects: state.stallReconnects,
    newPairs: state.newTokens.size,
    stalled: state.connected && Boolean(state.lastDataAt) && Date.now() - state.lastDataAt > STALL_MS,
  };
}

// ---- Mayhem tagging for rows that never passed through classifyMints -------------
// ClickHouse stores no supply, and supply is the only Mayhem signal, so every row it
// served came out as a standard coin. A mint's supply is fixed at launch, so it is
// read once and cached for the life of the process.
const supplyCache = new Map<string, number>();

function isMayhemSupply(supply: number) {
  return Math.abs(supply - TOTAL_SUPPLY) / TOTAL_SUPPLY > 0.02;
}

export async function tagMayhem<T extends { address: string; source?: string }>(rows: T[]): Promise<T[]> {
  const unknown = [...new Set(rows.map((r) => r.address))]
    .filter((m) => !supplyCache.has(m) && !classifyFailed.has(m))
    .slice(0, 100);
  if (unknown.length) {
    try {
      const rpcUrl = process.env.SOLANA_RPC_URL || "https://solana-rpc.publicnode.com";
      const infos = await getParsedMints(new Connection(rpcUrl, "confirmed"), unknown);
      infos.forEach((info, i) => {
        if (info === undefined) return; // chunk errored: untagged this round, retried next call
        const parsed: any = info?.data && "parsed" in (info.data as any) ? (info.data as any).parsed : null;
        const dec = Number(parsed?.info?.decimals);
        const raw = Number(parsed?.info?.supply);
        if (!parsed || !Number.isFinite(dec) || !Number.isFinite(raw) || raw <= 0) { classifyFailed.add(unknown[i]); return; }
        supplyCache.set(unknown[i], raw / 10 ** dec);
      });
    } catch { /* RPC blip: untagged this round, retried next call */ }
  }
  return rows.map((r) => {
    const live = anyToken(r.address);
    const supply = supplyCache.get(r.address) ?? live?.supply;
    return live?.mayhem || (supply !== undefined && isMayhemSupply(supply)) ? { ...r, source: "mayhem" } : r;
  });
}
export function getSolPrice() { return state.solPrice; }

export function getNewPairs(limit = 50): PulseToken[] {
  const cutoff = Date.now() - NEW_PAIRS_MAX_AGE_MS;
  return Array.from(state.newTokens.values())
    .filter((t) => t.createdAt >= cutoff)
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(usd);
}
/**
 * Newest `limit` coins, topped up with older STANDARD (non-Mayhem) coins until at
 * least `minStandard` of them are in the list.
 *
 * ~75% of pump.fun launches are Mayhem now (checked on-chain 2026-12-30: 30 of 40
 * had the 2B supply). Mayhem is hidden by default on the client, so the newest 60
 * left ~15 standard coins and a $1 volume floor emptied the column.
 */
export function getNewPairsForSnapshot(limit = 60, minStandard = 40): PulseToken[] {
  const all = getNewPairs(500);
  const head = all.slice(0, limit);
  let std = head.filter((t) => t.source !== "mayhem").length;
  for (const t of all.slice(limit)) {
    if (std >= minStandard) break;
    if (t.source !== "mayhem") { head.push(t); std++; }
  }
  return head;
}
export function getGraduating(limit = 20): PulseToken[] {
  return Array.from(state.graduatingTokens.values()).sort((a, b) => b.marketCapSol - a.marketCapSol).slice(0, limit).map(usd);
}

// After a restart the feed only knows coins CREATED since it started, so the live
// final-stretch list (which the WebSocket snapshot reads from memory) is empty and
// refills at ~1 coin / few min. Seed graduatingTokens from ClickHouse's durable
// history so final stretch is populated immediately — these coins are then tracked
// normally (their trades resolve against graduatingTokens; checkGraduations promotes
// or the stall-prune evicts). Idempotent: skips anything already tracked.
async function backfillGraduatingFromCH() {
  if (!clickhouseEnabled()) return;
  try {
    const list: any[] = await chGraduatingPairs(100, state.solPrice);
    let n = 0;
    for (const p of list) {
      const mint = p.address;
      if (!mint || state.graduatingTokens.has(mint) || state.graduatedTokens.has(mint) || state.newTokens.has(mint)) continue;
      const t = newToken(mint, p.name, p.symbol, "");
      t.logoUri = p.logoUri ?? null;
      t.marketCapSol = p.marketCapSol ?? 0;
      t.priceSol = state.solPrice > 0 ? (p.price || 0) / state.solPrice : 0;
      t.progress = p.progress ?? 0;
      t.volume24h = p.volume24h ?? 0;
      t.liquidity = p.liquidity ?? 0;
      t.txCount = p.txCount ?? 0;
      // Carry the metrics the filters bound on. Rebuilding a token without them left
      // the socket's copy at 0/undefined while the HTTP copy had real values, so the
      // same coin passed or failed a bound depending on which one the client happened
      // to be holding.
      t.feesPaidSol = p.feesPaidSol ?? 0;
      t.feesPrioritySol = p.feesPrioritySol ?? 0;
      t.feesBribeSol = p.feesBribeSol ?? 0;
      t.feesPlatformSol = p.feesPlatformSol ?? 0;
      t.buys = p.buys ?? 0;
      t.sells = p.sells ?? 0;
      t.twitter = p.twitter ?? undefined;
      t.telegram = p.telegram ?? undefined;
      t.website = p.website ?? undefined;
      t.createdAt = p.createdAt ?? Date.now();
      t.graduatingSince = Date.now();
      t.lastTradeAt = Date.now(); // passed the 20m recency filter; drop if it goes quiet
      state.graduatingTokens.set(mint, t);
      n++;
    }
    if (n) console.log(`[pulse] backfilled ${n} final-stretch coins from ClickHouse`);
  } catch (e) {
    console.error("[pulse] graduating backfill failed:", (e as Error).message);
  }
}
// Retry missing logos on a slow timer — OFF the hot snapshot/decode path so it never
// competes with stream processing (that's what was choking the loop under PROCESSED).
export function sweepImages() {
  for (const [mint, t] of state.newTokens) if (!t.logoUri && t.uri) resolveImage(mint, t.uri).catch(() => {});
  for (const [mint, t] of state.graduatingTokens) if (!t.logoUri && t.uri) resolveImage(mint, t.uri).catch(() => {});
}
export function getGraduated(limit = 20): PulseToken[] {
  // Migrated coins stay for MIGRATED_HOURS (24h by default), newest-first. A hard
  // 30-minute cutoff meant a coin vanished from the column ~40 minutes after it
  // migrated, even though ClickHouse still had it and the HTTP list still served it.
  const cutoff = Date.now() - MIGRATED_HOURS * 3600 * 1000;
  return Array.from(state.graduatedTokens.values())
    .filter((t) => (t.graduatedAt ?? t.createdAt) > cutoff)
    .sort((a, b) => (b.graduatedAt ?? b.createdAt) - (a.graduatedAt ?? a.createdAt))
    .slice(0, limit)
    .map(usd);
}
export function getToken(mint: string): PulseToken | null {
  const t = state.newTokens.get(mint) || state.graduatingTokens.get(mint) || state.graduatedTokens.get(mint);
  // Retry image resolution on view — covers coins whose metadata blipped at create
  // time. Async fire-and-forget; the page's 1s poll picks up the logo next tick.
  if (t && !t.logoUri && t.uri) resolveImage(mint, t.uri);
  return t ? usd(t) : null;
}

// OHLCV built from OUR gRPC stream. Picks the 1s tier for sub-minute timeframes,
// the 1m tier otherwise, rolls up to `intervalSec`, and converts SOL->USD at read.
export function getCandles(mint: string, intervalSec: number, limit: number) {
  // Someone's viewing this chart — start watching its PumpSwap trades so a
  // migrated coin keeps updating live (picked up on the next resubscribe tick)...
  watchMint(mint);
  // ...and if it went untracked for a while, fill the missed trades from RPC so the
  // chart has no hole between the old candles and where the live feed resumes.
  maybeFillPumpSwapGap(mint);
  const useSecond = intervalSec < 60;
  const src = useSecond ? state.candles1s.get(mint) : state.candles1m.get(mint);
  if (!src || src.size === 0) return [];
  const p = state.solPrice || 0;
  const base = Array.from(src.values()).sort((a, b) => a.t - b.t);
  const baseSec = useSecond ? FINE_MS / 1000 : 60; // 0.25 for the fine tier

  let out: Candle[];
  // Serve the raw 250ms candles for the finest ("1s") view; roll up only for
  // coarser intervals (5s/15s/... or 1m->5m).
  if ((useSecond && intervalSec <= 1) || intervalSec <= baseSec) {
    out = base; // no roll-up (fine 250ms, or exact tier match)
  } else {
    const iv = intervalSec * 1000;
    const buckets = new Map<number, Candle>();
    for (const c of base) {
      const b = Math.floor(c.t / iv) * iv;
      const agg = buckets.get(b);
      if (!agg) buckets.set(b, { t: b, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
      else { if (c.h > agg.h) agg.h = c.h; if (c.l < agg.l) agg.l = c.l; agg.c = c.c; agg.v += c.v; }
    }
    out = Array.from(buckets.values()).sort((a, b) => a.t - b.t);
  }
  // Real trade candles only — NO gap-fill. Enforce continuity: each candle opens
  // where the previous closed (extend the wick to cover it) so bars connect with
  // no price gaps between them, like a proper continuous-price chart. This is not
  // fake filler — every candle is a real trade; we just fix the open so a bar
  // starts where the last one ended instead of after its own first trade.
  const win = out.slice(-limit);
  for (let i = 1; i < win.length; i++) {
    const prevClose = win[i - 1].c;
    const c = win[i];
    win[i] = { ...c, o: prevClose, h: Math.max(c.h, prevClose), l: Math.min(c.l, prevClose) };
  }
  return win.map((c) => ({
    timestamp: c.t,
    open: c.o * p,
    high: c.h * p,
    low: c.l * p,
    close: c.c * p,
    volume: c.v * p,
  }));
}

export function hasCandles(mint: string): boolean {
  const s = state.candles1s.get(mint);
  const m = state.candles1m.get(mint);
  return (!!s && s.size > 0) || (!!m && m.size > 0);
}
export function getSnapshot() {
  return {
    newPairs: withPolyx(getNewPairsForSnapshot(), "new"),
    graduating: withPolyx(getGraduating(30), "final"),
    graduated: withPolyx(getGraduated(30), "migrated"),
    solPrice: state.solPrice,
  };
}

/**
 * Snapshot for the websocket, backed by ClickHouse exactly like the HTTP routes.
 *
 * The memory-only snapshot lies after a restart: graduatedTokens is empty for up to
 * 30 minutes (nothing has migrated since boot), so we pushed `graduated: []` every
 * second. The client can't tell "feed not ready" from "genuinely nothing migrated",
 * so it keeps whatever it had — which is why the migrated list never cleared until a
 * hard reload. Filling from CH makes an empty list mean empty, and lets the client
 * replace unconditionally.
 *
 * `authoritative` says the lists can be trusted to be complete (CH answered, or we
 * have live in-memory data) — the client only replaces on a snapshot that says so.
 */
export async function getSnapshotDurable() {
  const sol = state.solPrice;
  let newPairs = getNewPairsForSnapshot();
  let graduating = getGraduating(30);
  let graduated = getGraduated(30);
  let authoritative = state.connected;
  if (clickhouseEnabled()) {
    try {
      // Memoised at 1s: this runs on the broadcast tick, so it is one query per
      // second for every connected client, not one per client.
      if (!newPairs.length) newPairs = (await memoStale("ws:np", 1000, async () =>
        tagMayhem(await chNewPairs(60, sol, { maxAgeMin: NEW_PAIRS_MAX_AGE_MS / 60_000 })))) as any;
      // ALWAYS take final stretch from ClickHouse too, for the same reason migrated is
      // taken from there: memory only holds what has traded since THIS process started,
      // so an in-memory coin's feesPaidSol/buys/sells are a fraction of its real
      // totals. The client filters the socket snapshot, so those short values made a
      // fee floor wipe the whole column while the HTTP fetch — reading the durable
      // numbers — still had 23 coins above it. Socket and HTTP have to agree or a
      // filter's result depends on which arrived last.
      const chGrad2 = (await memoStale("ws:gi", 1000, async () => tagMayhem(await chGraduatingPairs(60, sol)))) as any[];
      if (chGrad2?.length) graduating = chGrad2;
      // ALWAYS take migrated from ClickHouse, not just when memory is empty. Memory
      // only holds what has migrated since this process started, so the socket was
      // overwriting the client's fuller HTTP list with a short one every second —
      // which is what made coins disappear from the column after ~40 minutes.
      const chGrad = (await memoStale("ws:ge", 1000, async () => tagMayhem(await chGraduatedPairs(60, sol)))) as any[];
      if (chGrad?.length) graduated = chGrad;
      authoritative = true;
    } catch { /* CH blip — fall back to whatever memory has */ }
  }
  return {
    newPairs: withRisk(withPolyx(newPairs as PulseToken[], "new")),
    graduating: withRisk(withPolyx(graduating as PulseToken[], "final")),
    graduated: withRisk(dropRugs(withPolyx(graduated as PulseToken[], "migrated"), sol)),
    solPrice: sol, authoritative,
  };
}

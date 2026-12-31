/**
 * Mini-chart lines for many coins in one call: `?mints=a,b,c` (up to 20) gives
 * `{ [mint]: number[] }`, each a POINTS-step line of the coin's last day (or its
 * whole life, if younger).
 *
 * Candles come from our feed (5m) first; coins it doesn't cover, or covers less than
 * a day of on an older coin, from Birdeye (15m over 24h), then GeckoTerminal. One
 * server call per card set instead of a dozen browser calls into GeckoTerminal's
 * ~30/min limit, which left cards blank. Each line is held five minutes.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { fallbackOHLCV } from "@/lib/fallback";
import { cachedUpstream } from "@/lib/upstreamCache";
import { gzipped } from "@/lib/gzip";

export const dynamic = "force-dynamic";

const DAY_MS = 86_400_000;
const POINTS = 60;
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface Bar { timestamp: number; open?: number; close: number }

/**
 * Bars as POINTS even steps over the last day (or the coin's life): each step the
 * average close of its bars, a quiet step carrying the last price. A coin quiet all
 * day shows its last active stretch instead.
 */
function resample(raw: Bar[]): number[] {
  const bars = raw.filter((b) => b.close > 0 && b.timestamp > 0).sort((x, y) => x.timestamp - y.timestamp);
  if (bars.length < 2) return [];
  const now = Date.now();
  let start = Math.max(now - DAY_MS, bars[0].timestamp);
  let end = now;
  if (bars[bars.length - 1].timestamp < start) { start = bars[0].timestamp; end = bars[bars.length - 1].timestamp; }
  if (!(end > start)) return [];
  const step = (end - start) / POINTS;
  const out: number[] = [];
  let i = 0;
  let last = bars[0].open && bars[0].open > 0 ? bars[0].open : bars[0].close;
  while (i < bars.length && bars[i].timestamp < start) last = bars[i++].close;
  for (let k = 0; k < POINTS; k++) {
    const until = start + step * (k + 1);
    let sum = 0, n = 0;
    while (i < bars.length && bars[i].timestamp <= until) { sum += bars[i].close; n++; last = bars[i++].close; }
    out.push(n ? sum / n : last);
  }
  out.push(last);
  return out;
}

async function birdeye(mint: string): Promise<Bar[]> {
  const key = process.env.BIRDEYE_API_KEY;
  if (!key) return [];
  const now = Math.floor(Date.now() / 1000);
  try {
    const r = await fetch(
      `https://public-api.birdeye.so/defi/ohlcv?address=${mint}&type=15m&time_from=${now - 86_400}&time_to=${now}`,
      { cache: "no-store", headers: { "X-API-KEY": key, "x-chain": "solana", accept: "application/json" }, signal: AbortSignal.timeout(6000) }
    );
    if (!r.ok) return [];
    const items: { unixTime: number; o: number; c: number }[] = (await r.json())?.data?.items || [];
    return items.map((b) => ({ timestamp: b.unixTime * 1000, open: b.o, close: b.c }));
  } catch {
    return [];
  }
}

/** Candles that actually move: a source that answers one price over and over (a
 *  pool it barely indexes) is treated as having nothing. */
const lively = (bars: Bar[]) => new Set(bars.filter((b) => b.close > 0).map((b) => b.close)).size >= 3;

async function line(mint: string): Promise<number[] | null> {
  const feed: Bar[] = (await feedFetch(`/api/feed/ohlcv/${mint}?timeframe=5m`))?.data || [];
  const first = feed.reduce((t, b) => Math.min(t, b.timestamp), Infinity);
  // The feed is complete for coins it has watched all along; an older coin whose 5m
  // history stops short of a day reads better from 15m bars that span it.
  const full = lively(feed) && !(feed.length >= 90 && first > Date.now() - DAY_MS * 0.8);
  let bars = full ? feed : null;
  if (!bars) {
    const be = await birdeye(mint);
    if (lively(be)) bars = be;
  }
  if (!bars) {
    const gt: Bar[] = (await fallbackOHLCV(mint, "15m", 100).catch(() => null)) || [];
    if (lively(gt)) bars = gt;
  }
  if (!bars && lively(feed)) bars = feed;
  const pts = bars ? resample(bars) : [];
  return pts.length ? pts : null;
}

async function getHandler(req: NextRequest) {
  const mints = (req.nextUrl.searchParams.get("mints") || "")
    .split(",").map((m) => m.trim()).filter((m) => MINT_RE.test(m)).slice(0, 20);
  const out: Record<string, number[]> = {};
  await Promise.all(mints.map(async (m) => {
    const pts = await cachedUpstream(`spark:${m}`, 5 * 60_000, () => line(m));
    if (pts) out[m] = pts;
  }));
  return NextResponse.json(out, { headers: { "Cache-Control": "public, max-age=60" } });
}

export const GET = gzipped(getHandler);

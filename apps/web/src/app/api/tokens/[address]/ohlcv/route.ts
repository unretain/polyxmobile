import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { fallbackOHLCV } from "@/lib/fallback";
import { gzipped } from "@/lib/gzip";
import { cachedUpstream } from "@/lib/upstreamCache";

// Established coins (PENGU, BONK…) aren't in our pump feed, which answers []. Birdeye
// has their full history. Its limit is 1000 bars, so the window is clamped to the
// most recent 1000 of the asked size.
const BIRDEYE_TYPE: Record<string, { type: string; sec: number }> = {
  "1m": { type: "1m", sec: 60 }, "1min": { type: "1m", sec: 60 },
  "5m": { type: "5m", sec: 300 }, "5min": { type: "5m", sec: 300 },
  "15m": { type: "15m", sec: 900 },
  "1h": { type: "1H", sec: 3600 },
  "4h": { type: "4H", sec: 14_400 },
  "1d": { type: "1D", sec: 86_400 },
  "1w": { type: "1W", sec: 604_800 },
  "1M": { type: "1M", sec: 2_592_000 },
};

async function birdeyeOHLCV(address: string, timeframe: string, from?: number, to?: number) {
  const key = process.env.BIRDEYE_API_KEY;
  const tf = BIRDEYE_TYPE[timeframe];
  if (!key || !tf) return null;
  const end = to || Math.floor(Date.now() / 1000);
  const start = Math.max(from || 0, end - tf.sec * 1000);
  // Cache on a minute-rounded window so neighbouring requests share one upstream call.
  const bucket = Math.floor(end / 60);
  return cachedUpstream(`be:${address}:${tf.type}:${bucket}:${Math.floor((end - start) / tf.sec)}`, 60_000, async () => {
    const r = await fetch(
      `https://public-api.birdeye.so/defi/ohlcv?address=${address}&type=${tf.type}&time_from=${start}&time_to=${end}`,
      { cache: "no-store", headers: { "X-API-KEY": key, "x-chain": "solana", accept: "application/json" }, signal: AbortSignal.timeout(8000) }
    );
    if (!r.ok) return null;
    const j = await r.json();
    const items: { unixTime: number; o: number; h: number; l: number; c: number; v: number }[] = j?.data?.items;
    if (!Array.isArray(items) || !items.length) return null;
    return items.map((b) => ({ timestamp: b.unixTime * 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v || 0 }));
  });
}

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const VALID_TIMEFRAMES = new Set(["1s", "1m", "1min", "5m", "5min", "15m", "1h", "4h", "1d", "1w", "1M"]);

async function getHandler(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;

  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid token address" }, { status: 400 });
  }

  const timeframeParam = req.nextUrl.searchParams.get("timeframe") || "1h";
  const timeframe = VALID_TIMEFRAMES.has(timeframeParam) ? timeframeParam : "1h";
  const limitParam = req.nextUrl.searchParams.get("limit");
  const limit = limitParam ? parseInt(limitParam) : 100;

  const fromParam = req.nextUrl.searchParams.get("from");
  const toParam = req.nextUrl.searchParams.get("to");
  const queryParams = new URLSearchParams({ timeframe });
  if (fromParam && /^\d+$/.test(fromParam)) queryParams.set("from", fromParam);
  if (toParam && /^\d+$/.test(toParam)) queryParams.set("to", toParam);
  if (limitParam && /^\d+$/.test(limitParam)) queryParams.set("limit", limitParam);

  const feed = await feedFetch(`/api/tokens/${encodeURIComponent(address)}/ohlcv?${queryParams.toString()}`);
  if (feed && !(Array.isArray(feed) && feed.length === 0)) {
    return NextResponse.json(feed, {
      headers: { "Cache-Control": "public, max-age=10" },
    });
  }

  const be = await birdeyeOHLCV(
    address,
    timeframe,
    fromParam && /^\d+$/.test(fromParam) ? Number(fromParam) : undefined,
    toParam && /^\d+$/.test(toParam) ? Number(toParam) : undefined
  ).catch(() => null);
  if (be && be.length) {
    return NextResponse.json(be, { headers: { "Cache-Control": "public, max-age=30" } });
  }

  try {
    const candles = await fallbackOHLCV(address, timeframe, limit);
    return NextResponse.json(candles, {
      headers: { "Cache-Control": "public, max-age=15" },
    });
  } catch (error) {
    console.error(`[ohlcv/${address}] Fallback also failed:`, error);
    return NextResponse.json([], { status: 200 });
  }
}

export const GET = gzipped(getHandler);

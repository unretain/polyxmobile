import { NextRequest, NextResponse } from "next/server";
import { gzipped } from "@/lib/gzip";
import { lineChart, candleChart, type ChartResult } from "@/lib/chartData";
import { isCandleTf, isLineRange } from "@/lib/chartRanges";

export const dynamic = "force-dynamic";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// One answer per request shape, held in this process. Concurrent asks for the same
// shape share one upstream call; a failed refresh keeps serving the last good series.
const store = new Map<string, { at: number; ttl: number; value: ChartResult }>();
const inflight = new Map<string, Promise<ChartResult>>();

async function cached(key: string, ttlOf: (r: ChartResult) => number, load: () => Promise<ChartResult>): Promise<{ value: ChartResult; ttl: number }> {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return { value: hit.value, ttl: hit.ttl - (Date.now() - hit.at) };
  let p = inflight.get(key);
  if (!p) {
    p = load().finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  try {
    const value = await p;
    if (!value.data.length && hit?.value.data.length) return { value: hit.value, ttl: 5000 };
    const ttl = value.data.length ? ttlOf(value) : 10_000;
    store.set(key, { at: Date.now(), ttl, value });
    if (store.size > 3000) store.delete(store.keys().next().value as string);
    return { value, ttl };
  } catch {
    if (hit) return { value: hit.value, ttl: 5000 };
    throw new Error("chart unavailable");
  }
}

const FEED_TTL = 3000;
const LINE_TTL: Record<string, number> = { "1H": 15_000, "1D": 15_000, "1W": 60_000, "1M": 120_000, "1Y": 600_000, ALL: 600_000 };
const CANDLE_TTL: Record<string, number> = { "1m": 15_000, "5m": 15_000, "15m": 15_000, "1h": 60_000, "4h": 60_000, "1d": 600_000, "1w": 600_000 };

// GET /api/chart/:address?mode=line&range=1H|1D|1W|1M|1Y|ALL
// GET /api/chart/:address?mode=candle&tf=1s…1w[&before=<unix ms>]
// -> { data: OHLCV[], source, live, interval, more }
async function getHandler(req: NextRequest, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid token address", data: [] }, { status: 400 });
  }
  const q = req.nextUrl.searchParams;
  const mode = q.get("mode") === "candle" ? "candle" : "line";

  try {
    if (mode === "line") {
      const range = q.get("range")?.toUpperCase();
      if (!isLineRange(range)) return NextResponse.json({ error: "Unknown range", data: [] }, { status: 400 });
      const { value, ttl } = await cached(
        `line:${address}:${range}`,
        (r) => (r.source === "feed" ? FEED_TTL : LINE_TTL[range]),
        () => lineChart(address, range)
      );
      return respond(value, ttl);
    }

    const tf = q.get("tf");
    if (!isCandleTf(tf)) return NextResponse.json({ error: "Unknown interval", data: [] }, { status: 400 });
    const beforeRaw = q.get("before");
    const before = beforeRaw && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined;
    const { value, ttl } = await cached(
      `candle:${address}:${tf}:${before ?? "now"}`,
      // Older pages never change; the newest page moves with the market.
      (r) => (before ? 600_000 : r.source === "feed" ? FEED_TTL : CANDLE_TTL[tf] ?? 15_000),
      () => candleChart(address, tf, before)
    );
    return respond(value, ttl);
  } catch {
    return NextResponse.json({ data: [], source: "none", live: false, interval: 0, more: false }, { headers: { "Cache-Control": "no-store" } });
  }
}

function respond(value: ChartResult, ttlMs: number) {
  const maxAge = value.data.length ? Math.max(1, Math.min(60, Math.floor(ttlMs / 1000))) : 0;
  return NextResponse.json(value, {
    headers: { "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store" },
  });
}

export const GET = gzipped(getHandler);

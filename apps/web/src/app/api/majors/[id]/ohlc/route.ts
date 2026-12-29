import { NextRequest, NextResponse } from "next/server";
import { MAJORS, MAJOR_RANGES } from "@/lib/majors";
import { cachedUpstream } from "@/lib/upstreamCache";
import type { OHLCV } from "@/stores/pulseStore";
import { gzipped } from "@/lib/gzip";

export const dynamic = "force-dynamic";

// Candles from CoinGecko's free OHLC endpoint, `?days=` one of MAJOR_RANGES
// (default 1). Held five minutes per coin and range; a failed refresh keeps
// serving the last good series.
async function getHandler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const major = MAJORS.find((m) => m.symbol === id.toUpperCase());
  if (!major) return NextResponse.json({ error: "Unknown major" }, { status: 404 });
  const asked = Number(req.nextUrl.searchParams.get("days") || 1);
  const days = MAJOR_RANGES.some((r) => r.days === asked) ? asked : 1;

  const candles = await cachedUpstream<OHLCV[]>(`ohlc:${major.cg}:${days}`, 300_000, async () => {
    const res = await fetch(`https://api.coingecko.com/api/v3/coins/${major.cg}/ohlc?vs_currency=usd&days=${days}`, {
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const rows: number[][] = await res.json();
    if (!Array.isArray(rows) || !rows.length) return null;
    return rows.map(([t, o, h, l, c]) => ({ timestamp: t, open: o, high: h, low: l, close: c, volume: 0 }));
  });

  return NextResponse.json(candles ?? [], {
    headers: { "Cache-Control": candles ? "public, s-maxage=300, stale-while-revalidate=600" : "no-store" },
  });
}

export const GET = gzipped(getHandler);

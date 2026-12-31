import { NextRequest, NextResponse } from "next/server";
import { MAJORS, MAJOR_RANGES } from "@/lib/majors";
import { cachedUpstream } from "@/lib/upstreamCache";
import type { OHLCV } from "@/stores/pulseStore";
import { gzipped } from "@/lib/gzip";

export const dynamic = "force-dynamic";

// Candle size per range, sized so each range is 100-180 bars: enough to read as a
// full chart, few enough that a candle is still a candle on a phone.
const BIRDEYE_TF: Record<number, { type: string; span: number }> = {
  1: { type: "15m", span: 86_400 },
  7: { type: "1H", span: 7 * 86_400 },
  30: { type: "4H", span: 30 * 86_400 },
  365: { type: "3D", span: 365 * 86_400 },
};

async function fromBirdeye(address: string, days: number): Promise<OHLCV[] | null> {
  const key = process.env.BIRDEYE_API_KEY;
  const tf = BIRDEYE_TF[days];
  if (!key || !tf) return null;
  const now = Math.floor(Date.now() / 1000);
  const res = await fetch(
    `https://public-api.birdeye.so/defi/ohlcv?address=${address}&type=${tf.type}&time_from=${now - tf.span}&time_to=${now}`,
    { cache: "no-store", headers: { "X-API-KEY": key, "x-chain": "solana", accept: "application/json" }, signal: AbortSignal.timeout(8000) }
  );
  if (!res.ok) return null;
  const j = await res.json();
  const items: { unixTime: number; o: number; h: number; l: number; c: number; v: number }[] = j?.data?.items;
  if (!Array.isArray(items) || items.length < 2) return null;
  return items.map((b) => ({ timestamp: b.unixTime * 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v || 0 }));
}

async function fromCoinGecko(cg: string, days: number): Promise<OHLCV[] | null> {
  const res = await fetch(`https://api.coingecko.com/api/v3/coins/${cg}/ohlc?vs_currency=usd&days=${days}`, {
    cache: "no-store",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const rows: number[][] = await res.json();
  if (!Array.isArray(rows) || !rows.length) return null;
  return rows.map(([t, o, h, l, c]) => ({ timestamp: t, open: o, high: h, low: l, close: c, volume: 0 }));
}

// Candles for a major, `?days=` one of MAJOR_RANGES (default 1). Birdeye first (full
// history at every range), CoinGecko if it fails. Held five minutes per coin and
// range; a failed refresh keeps serving the last good series.
async function getHandler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const major = MAJORS.find((m) => m.symbol === id.toUpperCase());
  if (!major) return NextResponse.json({ error: "Unknown major" }, { status: 404 });
  const asked = Number(req.nextUrl.searchParams.get("days") || 1);
  const days = MAJOR_RANGES.some((r) => r.days === asked) ? asked : 1;

  const candles = await cachedUpstream<OHLCV[]>(`ohlc2:${major.symbol}:${days}`, 300_000, async () =>
    (await fromBirdeye(major.address, days).catch(() => null)) ?? (await fromCoinGecko(major.cg, days).catch(() => null))
  );

  return NextResponse.json(candles ?? [], {
    headers: { "Cache-Control": candles ? "public, s-maxage=300, stale-while-revalidate=600" : "no-store" },
  });
}

export const GET = gzipped(getHandler);

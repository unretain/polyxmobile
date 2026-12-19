import { NextRequest, NextResponse } from "next/server";
import { MAJORS } from "@/lib/majors";
import type { OHLCV } from "@/stores/pulseStore";

// 24h of 30-minute candles from CoinGecko's free OHLC endpoint. Cached five
// minutes per coin so previewing every row costs at most nine upstream calls.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const major = MAJORS.find((m) => m.symbol === id.toUpperCase());
  if (!major) return NextResponse.json({ error: "Unknown major" }, { status: 404 });

  let candles: OHLCV[] = [];
  try {
    const res = await fetch(`https://api.coingecko.com/api/v3/coins/${major.cg}/ohlc?vs_currency=usd&days=1`, {
      next: { revalidate: 300 },
      headers: { accept: "application/json" },
    });
    if (res.ok) {
      const rows: number[][] = await res.json();
      candles = rows.map(([t, o, h, l, c]) => ({ timestamp: t, open: o, high: h, low: l, close: c, volume: 0 }));
    }
  } catch {}

  return NextResponse.json(candles, {
    headers: { "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600" },
  });
}

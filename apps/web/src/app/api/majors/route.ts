import { NextResponse } from "next/server";
import { MAJORS, type MajorQuote } from "@/lib/majors";

// One CoinGecko call per minute, shared by every visitor.
export const revalidate = 60;

export async function GET() {
  let data: Record<string, { usd?: number; usd_24h_change?: number }> = {};
  try {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${MAJORS.map((m) => m.cg).join(",")}&vs_currencies=usd&include_24hr_change=true`,
      { next: { revalidate: 60 }, headers: { accept: "application/json" } }
    );
    if (res.ok) data = await res.json();
  } catch {}

  const quotes: MajorQuote[] = MAJORS.map((m) => ({
    symbol: m.symbol,
    price: data[m.cg]?.usd ?? null,
    change24h: data[m.cg]?.usd_24h_change ?? null,
  }));
  return NextResponse.json(quotes, {
    headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120" },
  });
}

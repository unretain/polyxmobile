import { NextResponse } from "next/server";
import { MAJORS, type MajorQuote } from "@/lib/majors";
import { cachedUpstream } from "@/lib/upstreamCache";

// Never baked at build time; one CoinGecko call per minute per server, and the
// last good answer if CoinGecko is having a bad minute.
export const dynamic = "force-dynamic";

type Row = { usd?: number; usd_24h_change?: number; usd_market_cap?: number; usd_24h_vol?: number };

export async function GET() {
  const data = await cachedUpstream<Record<string, Row>>("majors", 60_000, async () => {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${MAJORS.map((m) => m.cg).join(",")}&vs_currencies=usd&include_24hr_change=true&include_market_cap=true&include_24hr_vol=true`,
      { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === "object" && Object.keys(json).length ? json : null;
  });

  const quotes: MajorQuote[] = MAJORS.map((m) => ({
    symbol: m.symbol,
    price: data?.[m.cg]?.usd ?? null,
    change24h: data?.[m.cg]?.usd_24h_change ?? null,
    marketCap: data?.[m.cg]?.usd_market_cap ?? null,
    volume24h: data?.[m.cg]?.usd_24h_vol ?? null,
  }));
  return NextResponse.json(quotes, {
    headers: { "Cache-Control": data ? "public, s-maxage=60, stale-while-revalidate=120" : "no-store" },
  });
}

import { NextResponse } from "next/server";
import { MAJORS, type MajorQuote } from "@/lib/majors";
import { majorPrices } from "@/lib/majorPrices";
import { gzipped } from "@/lib/gzip";

// Never baked at build time; one CoinGecko call per minute per server, and the
// last good answer if CoinGecko is having a bad minute.
export const dynamic = "force-dynamic";

async function getHandler() {
  const data = await majorPrices();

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

export const GET = gzipped(getHandler);

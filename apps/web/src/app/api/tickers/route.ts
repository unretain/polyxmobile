import { NextResponse } from "next/server";
import { cachedUpstream } from "@/lib/upstreamCache";
import { gzipped } from "@/lib/gzip";

const COINS = [
  { id: "bitcoin", symbol: "BTC", logo: "https://assets.coingecko.com/coins/images/1/small/bitcoin.png" },
  { id: "ethereum", symbol: "ETH", logo: "https://assets.coingecko.com/coins/images/279/small/ethereum.png" },
  { id: "solana", symbol: "SOL", logo: "https://assets.coingecko.com/coins/images/4128/small/solana.png" },
  { id: "hyperliquid", symbol: "HYPE", logo: "https://assets.coingecko.com/coins/images/50882/small/hyperliquid.jpg" },
] as const;

export interface Ticker {
  symbol: string;
  logo: string;
  price: number | null;
  change24h: number | null;
}

// Never baked at build time; one upstream call per minute per server, and the
// last good answer if CoinGecko is having a bad minute.
export const dynamic = "force-dynamic";

async function getHandler() {
  const data =
    (await cachedUpstream<Record<string, { usd?: number; usd_24h_change?: number }>>("tickers", 60_000, async () => {
      const res = await fetch(
        `https://api.coingecko.com/api/v3/simple/price?ids=${COINS.map((c) => c.id).join(",")}&vs_currencies=usd&include_24hr_change=true`,
        { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) }
      );
      if (!res.ok) return null;
      const json = await res.json();
      return json && typeof json === "object" && Object.keys(json).length ? json : null;
    })) ?? {};

  const tickers: Ticker[] = COINS.map((c) => ({
    symbol: c.symbol,
    logo: c.logo,
    price: data[c.id]?.usd ?? null,
    change24h: data[c.id]?.usd_24h_change ?? null,
  }));
  return NextResponse.json(tickers, {
    headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120" },
  });
}

export const GET = gzipped(getHandler);

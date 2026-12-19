import { NextResponse } from "next/server";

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

// One upstream call per minute at most, shared by every visitor.
export const revalidate = 60;

export async function GET() {
  let data: Record<string, { usd?: number; usd_24h_change?: number }> = {};
  try {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${COINS.map((c) => c.id).join(",")}&vs_currencies=usd&include_24hr_change=true`,
      { next: { revalidate: 60 }, headers: { accept: "application/json" } }
    );
    if (res.ok) data = await res.json();
  } catch {}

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

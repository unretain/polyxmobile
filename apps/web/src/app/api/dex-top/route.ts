import { NextResponse } from "next/server";
import { cachedUpstream } from "@/lib/upstreamCache";
import { gzipped } from "@/lib/gzip";

export const dynamic = "force-dynamic";

// Established Solana memecoins, the ones people look up on DexScreener. Mints are
// pinned by hand: searching DexScreener by symbol returns copycat pools with faked
// liquidity (a "TROLL" at $89B), so the list is the source of truth and only the
// numbers come live. Checked against DexScreener and Birdeye on Dec 31, 2026.
const MINTS = [
  "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv", // PENGU
  "Dz9mQ9NzkBcCsuGPFJ3r1bS4wgqKMHBPiVuniW8Mbonk", // USELESS
  "5UUH9RTDiSpq6HKS6bp4NdU9PNJpXRXuiw6ShBTBhgH2", // TROLL
  "Ce2gx9KGXJ6C9Mp5b5x1sn9Mg87JwEbrQby4Zqo3pump", // NEET
  "NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump", // PUNCH
  "Ai66LHZG9MCzg1WKdawwqduVAXpNDUuV8M3uyq5ppump", // CATE
  "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", // PUMP
  "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", // BONK
  "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", // WIF
  "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr", // POPCAT
  "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", // FARTCOIN
  "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", // TRUMP
  "ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzPJBY", // MOODENG
  "MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5", // MEW
  "Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump", // CHILLGUY
  "63LfDmNb3MQ8mw9MtZ2To9bEA2M71kZUUGq5tiJxcqj9", // GIGA
  "CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump", // GOAT
  "2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump", // PNUT
];

type DexPair = {
  baseToken: { address: string; name: string; symbol: string };
  priceUsd?: string;
  marketCap?: number;
  fdv?: number;
  liquidity?: { usd?: number };
  volume?: { h24?: number };
  priceChange?: { h24?: number };
  txns?: { h24?: { buys?: number; sells?: number } };
  pairCreatedAt?: number;
  info?: { imageUrl?: string };
};

async function load() {
  const pairs: DexPair[] = [];
  for (let i = 0; i < MINTS.length; i += 30) {
    const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${MINTS.slice(i, i + 30).join(",")}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (Array.isArray(j)) pairs.push(...j);
  }
  const rows = MINTS.map((mint) => {
    // A coin trades in several pools; its numbers come from the deepest one, and
    // volume and txns are summed across all of them.
    const mine = pairs.filter((p) => p.baseToken?.address === mint);
    if (!mine.length) return null;
    const main = mine.reduce((a, b) => ((b.liquidity?.usd || 0) > (a.liquidity?.usd || 0) ? b : a));
    const vol = mine.reduce((s, p) => s + (p.volume?.h24 || 0), 0);
    const txns = mine.reduce((s, p) => s + (p.txns?.h24?.buys || 0) + (p.txns?.h24?.sells || 0), 0);
    return {
      address: mint,
      symbol: main.baseToken.symbol.trim(),
      name: main.baseToken.name.trim(),
      logoUri: main.info?.imageUrl,
      price: Number(main.priceUsd) || 0,
      marketCap: main.marketCap || main.fdv || 0,
      priceChange24h: main.priceChange?.h24 ?? 0,
      volume24h: vol,
      liquidity: main.liquidity?.usd || 0,
      txCount: txns,
      createdAt: Math.min(...mine.map((p) => p.pairCreatedAt || Date.now())),
      source: "dex",
    };
  }).filter(Boolean) as { volume24h: number }[];
  return rows.sort((a, b) => b.volume24h - a.volume24h);
}

async function getHandler() {
  const rows = await cachedUpstream("dex-top", 30_000, () => load().catch(() => null));
  return NextResponse.json(rows ?? [], {
    headers: { "Cache-Control": rows ? "public, s-maxage=30, stale-while-revalidate=60" : "no-store" },
  });
}

export const GET = gzipped(getHandler);

import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";
import { geckoTrades } from "@/lib/geckoTrades";

// Solana address validation
const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// DexScreener recent trades fallback (when ClickHouse + internal API are down).
async function dexTrades(address: string, limit: number) {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    const pair = (j?.pairs || []).filter((p: any) => p.chainId === "solana").sort((a: any, b: any) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
    if (!pair) return null;
    // DexScreener doesn't expose a raw trade list; return an empty set with the
    // pair so the UI shows "no recent trades" rather than an error.
    return { address, trades: [], data: [], total: 0, source: "dexscreener" };
  } catch { return null; }
}

// Proxy to internal API - protects Moralis API key
async function getHandler(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  try {
    const { address } = await params;

    // Validate address format
    if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
      return NextResponse.json(
        { error: "Invalid token address" },
        { status: 400 }
      );
    }

    const limitParam = req.nextUrl.searchParams.get("limit");
    const limit = limitParam && /^\d+$/.test(limitParam) ? parseInt(limitParam) : 50;

    // The shared ClickHouse trade history. The API serves it at /api/pulse/trades;
    // this used to ask /api/feed/trades, which never existed, so every coin's
    // history came back empty and the tab only showed trades seen live.
    const feed = await feedFetch(`/api/pulse/trades/${address}?limit=${limit}`);
    if (feed && Array.isArray(feed.trades) && feed.trades.length) {
      return NextResponse.json(
        { address, trades: feed.trades, data: feed.trades, total: feed.trades.length, source: "clickhouse" },
        { headers: { "Cache-Control": "public, max-age=2" } }
      );
    }

    // Coins outside the pump.fun feed (Meteora and other AMM pools): the pool's
    // recent trades from GeckoTerminal.
    const gecko = await geckoTrades(address, limit);
    if (gecko.length) {
      return NextResponse.json(
        { address, trades: gecko, data: gecko, total: gecko.length, source: "geckoterminal" },
        { headers: { "Cache-Control": "public, max-age=10" } }
      );
    }
    if (feed && Array.isArray(feed.trades)) {
      return NextResponse.json(
        { address, trades: [], data: [], total: 0, source: "clickhouse" },
        { headers: { "Cache-Control": "public, max-age=2" } }
      );
    }

    // Fallback: DexScreener (no raw trade list, returns empty set gracefully).
    const dex = await dexTrades(address, limit);
    if (dex) return NextResponse.json(dex, { headers: { "Cache-Control": "public, max-age=5" } });

    return NextResponse.json({ address, trades: [], data: [], total: 0 }, { headers: { "Cache-Control": "public, max-age=5" } });
  } catch (error) {
    console.error("[pulse/trades] Error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export const GET = gzipped(getHandler);

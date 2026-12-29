/**
 * A wallet's most recent trades with each coin's symbol and logo, for the trader sheet.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface Row { mint: string; timestamp: number; isBuy: boolean; solAmount: number; tokenAmount: number }

async function getHandler(_req: NextRequest, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid address" }, { status: 400 });
  }
  // recent=1 asks the API for newest-first; older API builds ignore it and return
  // oldest-first, so sort here either way.
  const feed = await feedFetch(`/api/feed/wallet-trades/${address}?limit=500&recent=1`);
  const rows: Row[] = Array.isArray(feed?.data) ? feed.data : [];
  const recent = [...rows].sort((a, b) => b.timestamp - a.timestamp).slice(0, 30);

  const mints = [...new Set(recent.map((r) => r.mint))].slice(0, 15);
  const meta = new Map<string, { symbol?: string; name?: string; logoUri?: string }>();
  await Promise.all(
    mints.map(async (m) => {
      const t = await feedFetch(`/api/feed/token/${m}`);
      if (t) meta.set(m, { symbol: t.symbol, name: t.name, logoUri: t.logoUri });
    })
  );

  return NextResponse.json(
    {
      trades: recent.map((r) => ({
        mint: r.mint,
        at: r.timestamp,
        side: r.isBuy ? "buy" : "sell",
        sol: r.solAmount,
        tokens: r.tokenAmount,
        symbol: meta.get(r.mint)?.symbol ?? null,
        logo: meta.get(r.mint)?.logoUri ?? null,
      })),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export const GET = gzipped(getHandler);

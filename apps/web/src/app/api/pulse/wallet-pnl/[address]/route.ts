/**
 * A wallet's realized profit in SOL: daily totals (UTC days) and the running line.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";
import { walletPnl, MAX_DAYS } from "@/lib/walletHistory";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function getHandler(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;
  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid address" }, { status: 400 });
  }
  const days = Math.min(Math.max(parseInt(req.nextUrl.searchParams.get("days") || "") || 7, 1), MAX_DAYS);
  // The on-chain rebuild (every venue) is the source; while it's partial the client
  // polls and the line extends back. Our own trade store (pump.fun only, and only
  // since it started recording) is used only when the chain has nothing yet.
  const chain = await walletPnl(address, days);
  const src = chain.points.length ? chain : await feedFetch(`/api/feed/wallet-pnl/${address}?days=${days}`);
  return NextResponse.json(
    {
      since: src?.since ?? null,
      days: Array.isArray(src?.days) ? src.days : [],
      points: Array.isArray(src?.points) ? src.points : [],
      partial: chain.partial,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export const GET = gzipped(getHandler);

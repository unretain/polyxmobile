/**
 * A wallet's daily realized profit in SOL (UTC days), from the API's trade feed.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";
import { walletPnl } from "@/lib/walletHistory";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function getHandler(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;
  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid address" }, { status: 400 });
  }
  const days = Math.min(Math.max(parseInt(req.nextUrl.searchParams.get("days") || "") || 30, 1), 90);
  let feed = await feedFetch(`/api/feed/wallet-pnl/${address}?days=${days}`);
  // Our store only has pump.fun trades since it started recording. The on-chain
  // rebuild (30 days, every venue) builds in the background; while it's partial the
  // client polls, and it wins once it has at least as many fills as the store.
  const chain = walletPnl(address);
  let partial = chain.partial;
  if (chain.trades >= (Number(feed?.trades) || 0) && chain.trades > 0) feed = chain;
  else if (!chain.partial) partial = false;
  return NextResponse.json(
    {
      since: feed?.since ?? null,
      days: Array.isArray(feed?.days) ? feed.days : [],
      points: Array.isArray(feed?.points) ? feed.points : [],
      partial,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export const GET = gzipped(getHandler);

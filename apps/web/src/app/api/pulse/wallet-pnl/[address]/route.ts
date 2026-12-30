/**
 * A wallet's daily realized profit in SOL (UTC days), from the API's trade feed.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";
import { heliusConfigured, heliusWalletPnl } from "@/lib/heliusPnl";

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
  // Our store only has pump.fun trades since it started recording. When it has
  // fewer fills than the wallet's on-chain history, use the on-chain rebuild.
  if (heliusConfigured()) {
    const chain = await heliusWalletPnl(address, days);
    if (chain && chain.trades > (Number(feed?.trades) || 0)) feed = chain;
  }
  return NextResponse.json(
    {
      since: feed?.since ?? null,
      days: Array.isArray(feed?.days) ? feed.days : [],
      points: Array.isArray(feed?.points) ? feed.points : [],
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export const GET = gzipped(getHandler);

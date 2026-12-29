/**
 * A wallet's trades on Polyx bonding curves, read from chain by the API feed.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function getHandler(
  _req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;
  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid address" }, { status: 400 });
  }
  const feed = await feedFetch(`/api/feed/polyx-trades/${address}`);
  return NextResponse.json({ data: Array.isArray(feed?.data) ? feed.data : [] }, { headers: { "Cache-Control": "no-store" } });
}

export const GET = gzipped(getHandler);

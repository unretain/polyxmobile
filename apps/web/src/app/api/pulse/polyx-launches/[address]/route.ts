/**
 * Mints of the Polyx coins a wallet launched, from the API feed. 502 when the feed
 * can't answer, so the client knows to try finding them on chain instead.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;
  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid address" }, { status: 400 });
  }
  const feed = await feedFetch(`/api/feed/polyx-launches/${address}`);
  if (!Array.isArray(feed?.data)) return NextResponse.json({ error: "Feed unavailable" }, { status: 502 });
  return NextResponse.json({ data: feed.data }, { headers: { "Cache-Control": "no-store" } });
}

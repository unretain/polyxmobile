/**
 * Graduated Pump.fun tokens, only from the shared API feed. No outside fallback:
 * coins we don't index have no fees or chart history, so an empty list beats filler.
 */

import { NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";

export async function GET() {
  const feed = await feedFetch(`/api/feed/graduated?limit=100`);
  if (feed && Array.isArray(feed.data)) {
    return NextResponse.json({ data: feed.data, sources: ["grpc"], realtime: true, solPrice: feed.solPrice ?? 0 });
  }
  return NextResponse.json({ data: [], sources: [], realtime: false, solPrice: 0 });
}

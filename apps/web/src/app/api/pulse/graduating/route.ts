/**
 * Graduating (final stretch) Pump.fun tokens, only from the shared API feed. The list
 * is legitimately empty when no coin is near completion; it is never filled with
 * outside coins, which have no fees or chart history.
 */

import { NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";

export async function GET() {
  const feed = await feedFetch(`/api/feed/graduating?limit=20`);
  if (feed && Array.isArray(feed.data)) {
    return NextResponse.json({ data: feed.data, sources: ["grpc"], realtime: true, solPrice: feed.solPrice ?? 0 });
  }
  return NextResponse.json({ data: [], sources: [], realtime: false, solPrice: 0 });
}

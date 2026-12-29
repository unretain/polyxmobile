/**
 * Graduating (final stretch) Pump.fun tokens, only from the shared API feed. The list
 * is legitimately empty when no coin is near completion; it is never filled with
 * outside coins, which have no fees or chart history.
 */

import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";

async function getHandler(req: NextRequest) {
  const limit = Math.min(Math.max(parseInt(req.nextUrl.searchParams.get("limit") || "20") || 20, 1), 100);
  const feed = await feedFetch(`/api/feed/graduating?limit=${limit}`);
  if (feed && Array.isArray(feed.data)) {
    return NextResponse.json({ data: feed.data, sources: ["grpc"], realtime: true, solPrice: feed.solPrice ?? 0 });
  }
  return NextResponse.json({ data: [], sources: [], realtime: false, solPrice: 0 });
}

export const GET = gzipped(getHandler);

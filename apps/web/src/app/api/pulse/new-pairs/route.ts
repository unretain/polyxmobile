/**
 * New Pump.fun pairs, only from the shared API feed. No outside fallback: coins we
 * don't index have no fees or chart history.
 */

import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";

async function getHandler(req: NextRequest) {
  const limit = parseInt(req.nextUrl.searchParams.get("limit") || "50");
  // Pass paging (before) and filter bounds through; "source" is ours, not the API's.
  const qs = new URLSearchParams(req.nextUrl.searchParams);
  qs.delete("source");
  qs.set("limit", String(Math.min(Number.isFinite(limit) ? limit : 50, 200)));
  const feed = await feedFetch(`/api/feed/new-pairs?${qs.toString()}`);
  if (feed && Array.isArray(feed.data)) {
    return NextResponse.json({
      data: feed.data,
      sources: ["grpc"],
      realtime: true,
      solPrice: feed.solPrice ?? 0,
      tokenCount: feed.data.length,
    });
  }
  return NextResponse.json({ data: [], sources: [], realtime: false, solPrice: 0, tokenCount: 0 });
}

export const GET = gzipped(getHandler);

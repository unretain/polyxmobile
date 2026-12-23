import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";

export const dynamic = "force-dynamic";

// GET /api/pulse/leaderboard?window=1h|24h -> top wallets by realized profit
export async function GET(req: NextRequest) {
  const window = req.nextUrl.searchParams.get("window") === "1h" ? "1h" : "24h";
  try {
    const data = await feedFetch(`/api/pulse/leaderboard?window=${window}`);
    if (!data) return NextResponse.json({ window, traders: [] }, { status: 502 });
    return NextResponse.json(data, { headers: { "Cache-Control": "public, max-age=30" } });
  } catch {
    return NextResponse.json({ window, traders: [] }, { status: 502 });
  }
}

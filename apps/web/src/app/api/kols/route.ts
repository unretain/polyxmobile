/** GET /api/kols -> KOL wallets with realized profit for day / week / month (see lib/kolscan). */
import { NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { kolBoard } from "@/lib/kolscan";
import { gzipped } from "@/lib/gzip";

export const dynamic = "force-dynamic";

async function solPrice(): Promise<number | null> {
  const status = await feedFetch("/api/feed/status").catch(() => null);
  if (Number(status?.solPrice) > 0) return Number(status.solPrice);
  try {
    const r = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT", {
      signal: AbortSignal.timeout(4000),
      next: { revalidate: 60 },
    });
    const p = parseFloat((await r.json())?.price);
    return p > 0 ? p : null;
  } catch {
    return null;
  }
}

async function getHandler() {
  try {
    const [b, sol] = await Promise.all([kolBoard(), solPrice()]);
    return NextResponse.json(
      { ...b, solPrice: sol },
      { headers: { "Cache-Control": "public, max-age=60" } }
    );
  } catch {
    return NextResponse.json({ day: [], week: [], month: [], solPrice: null }, { status: 502 });
  }
}

export const GET = gzipped(getHandler);

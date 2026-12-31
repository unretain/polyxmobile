/**
 * A wallet's realized profit in SOL: daily totals (UTC days) and the running line.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { gzipped } from "@/lib/gzip";
import { walletPnl, MAX_DAYS } from "@/lib/walletHistory";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function getHandler(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;
  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid address" }, { status: 400 });
  }
  const days = Math.min(Math.max(parseInt(req.nextUrl.searchParams.get("days") || "") || 7, 1), MAX_DAYS);
  // The on-chain rebuild (every venue) is the source; while it's partial the client
  // polls and the line extends back. Our own trade store (pump.fun only, and only
  // since it started recording) is used only when the chain has nothing yet.
  const chain = await walletPnl(address, days);
  const out = chain.partial || !chain.points.length
    ? stitch(chain, await feedFetch(`/api/feed/wallet-pnl/${address}?days=${days}`).catch(() => null))
    : chain;
  return NextResponse.json(
    {
      since: out?.since ?? null,
      days: Array.isArray(out?.days) ? out.days : [],
      points: Array.isArray(out?.points) ? out.points : [],
      partial: chain.partial,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

type Pt = { t: number; pnl: number };
type Day = { day: string; pnlSol: number; buys: number; sells: number; volumeSol: number };
type Pnl = { since?: number | null; days?: Day[]; points?: Pt[] };

/**
 * While the chain rebuild is still reaching back, our trade store usually already
 * knows the older part (pump.fun trades it recorded). Show the store's history
 * before the chain's coverage and the chain's after it, so the first answer isn't
 * a few minutes of line that only later grows into the real picture.
 */
function stitch(chain: Pnl, feed: Pnl | null): Pnl {
  const fPts = Array.isArray(feed?.points) ? feed!.points! : [];
  const cPts = Array.isArray(chain.points) ? chain.points : [];
  if (!fPts.length) return chain;
  if (!cPts.length) return feed!;
  const cut = Number(chain.since) || cPts[0].t;
  const older = fPts.filter((p) => p.t < cut);
  if (!older.length) return chain;
  const offset = older[older.length - 1].pnl;
  const cutDay = new Date(cut).toISOString().slice(0, 10);
  const fDays = Array.isArray(feed?.days) ? feed!.days! : [];
  const cDays = Array.isArray(chain.days) ? chain.days : [];
  // The day the chain's coverage starts in is only partly covered on chain: the store's
  // full-day figure is closer for it.
  const days = [
    ...fDays.filter((d) => d.day <= cutDay),
    ...cDays.filter((d) => d.day > cutDay),
  ];
  return {
    since: Math.min(Number(feed?.since) || cut, cut),
    days,
    points: [...older, ...cPts.map((p) => ({ t: p.t, pnl: p.pnl + offset }))],
  };
}

export const GET = gzipped(getHandler);

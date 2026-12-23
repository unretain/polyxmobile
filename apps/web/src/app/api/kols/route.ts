import { NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";

export const dynamic = "force-dynamic";

/**
 * GET /api/kols -> KOL wallets with realized profit for day / week / month.
 *
 * Source: kolscan.io's leaderboard page, which server-renders its full list
 * (wallet, name, socials, profit, wins/losses for 1, 7 and 30 days) and the
 * profile picture URLs. There is no public API, so we read the page here, at
 * most once every 5 minutes, and serve every visitor from that copy.
 */
interface Kol {
  wallet: string;
  name: string;
  twitter: string | null;
  telegram: string | null;
  avatar: string | null;
  profitSol: number;
  wins: number;
  losses: number;
}

type Board = { day: Kol[]; week: Kol[]; month: Kol[] };

const TTL_MS = 5 * 60 * 1000;
let cached: { at: number; board: Board } | null = null;

function parse(html: string): Board {
  // Next.js streams page data as self.__next_f.push([1,"..."]) string chunks.
  const flight = [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)]
    .map((m) => JSON.parse(`"${m[1]}"`))
    .join("");
  const key = '"initLeaderboard":';
  const start = flight.indexOf(key);
  if (start < 0) throw new Error("kolscan: leaderboard data not found");
  let depth = 0;
  let end = start + key.length;
  for (; end < flight.length; end++) {
    if (flight[end] === "[") depth++;
    else if (flight[end] === "]" && --depth === 0) break;
  }
  const rows: any[] = JSON.parse(flight.slice(start + key.length, end + 1));

  const avatars = new Map<string, string>();
  for (const m of html.matchAll(/https:\/\/kolscan-images\.pump\.fun\/profiles\/([1-9A-HJ-NP-Za-km-z]{32,44})\/[^"']+/g)) {
    if (!avatars.has(m[1])) avatars.set(m[1], m[0]);
  }

  const pick = (tf: number): Kol[] =>
    rows
      .filter((r) => r.timeframe === tf && typeof r.wallet_address === "string")
      .map((r) => ({
        wallet: r.wallet_address,
        name: String(r.name || ""),
        twitter: r.twitter || null,
        telegram: r.telegram || null,
        avatar: avatars.get(r.wallet_address) || null,
        profitSol: Number(r.profit) || 0,
        wins: Number(r.wins) || 0,
        losses: Number(r.losses) || 0,
      }))
      .sort((a, b) => b.profitSol - a.profitSol);

  return { day: pick(1), week: pick(7), month: pick(30) };
}

async function board(): Promise<Board> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.board;
  try {
    const r = await fetch("https://kolscan.io/leaderboard", {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "text/html" },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (!r.ok) throw new Error(`kolscan ${r.status}`);
    const b = parse(await r.text());
    if (b.day.length || b.week.length || b.month.length) cached = { at: Date.now(), board: b };
    return b;
  } catch (e) {
    // Serve the last good copy rather than an empty list when kolscan hiccups.
    if (cached) return cached.board;
    throw e;
  }
}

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

export async function GET() {
  try {
    const [b, sol] = await Promise.all([board(), solPrice()]);
    return NextResponse.json(
      { ...b, solPrice: sol },
      { headers: { "Cache-Control": "public, max-age=60" } }
    );
  } catch {
    return NextResponse.json({ day: [], week: [], month: [], solPrice: null }, { status: 502 });
  }
}

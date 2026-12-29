/**
 * GET /api/kols/buys -> { buys: { [mint]: KolBuy[] } }: which KOLs bought which
 * coins in the last 24h (first buy time, SOL in), newest first. One shared copy
 * per server, refreshed every 15 s; pulse polls it for the KOL bubbles.
 */
import { NextResponse } from "next/server";
import { fetchInternalApi } from "@/lib/config";
import { kolDirectory } from "@/lib/kolscan";
import { cachedUpstream } from "@/lib/upstreamCache";
import type { KolBuy } from "@/lib/useKolBuys";
import { gzipped } from "@/lib/gzip";

export const dynamic = "force-dynamic";

async function getHandler() {
  const buys = await cachedUpstream<Record<string, KolBuy[]>>("kol-buys", 15_000, async () => {
    const kols = await kolDirectory();
    if (!kols.size) return null;
    const r = await fetchInternalApi("/api/feed/wallet-buys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallets: [...kols.keys()], hours: 24 }),
    });
    if (!r.ok) return null;
    const rows: { mint: string; wallet: string; at: number; sol: number }[] = (await r.json())?.data || [];
    const out: Record<string, KolBuy[]> = {};
    for (const row of rows) {
      const k = kols.get(row.wallet);
      if (!k) continue;
      (out[row.mint] ||= []).push({ wallet: row.wallet, name: k.name, avatar: k.avatar, at: row.at, sol: row.sol });
    }
    for (const list of Object.values(out)) list.sort((a, b) => b.at - a.at);
    return out;
  }).catch(() => null);

  return NextResponse.json({ buys: buys || {} }, { headers: { "Cache-Control": "no-store" } });
}

export const GET = gzipped(getHandler);

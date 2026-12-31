/**
 * Top movers: the day's biggest gainers among migrated pump.fun coins with real size.
 *
 * GeckoTerminal's 24h trending pools plus PumpSwap pools by trade count, kept when
 * the coin is a pump.fun coin (PumpSwap pool or a ...pump mint), worth $200K+, with
 * $25K+ liquidity and a market cap no more than 100x that liquidity (wash pools with
 * billion-dollar caps on a few dollars of depth fail that), and up on the day.
 * Best first, up to 12. Held three minutes; a failed refresh keeps the last list.
 */
import { NextResponse } from "next/server";
import { cachedUpstream } from "@/lib/upstreamCache";
import { gzipped } from "@/lib/gzip";

export const dynamic = "force-dynamic";

const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const MIN_CAP = 200_000;
const MIN_LIQ = 25_000;
const MAX_CAP_TO_LIQ = 100;

export interface Mover {
  address: string;
  symbol: string;
  name: string;
  logo: string | null;
  price: number;
  marketCap: number;
  liquidity: number;
  change: number;
}

async function pools(path: string): Promise<Mover[]> {
  try {
    const r = await fetch(`${GT}/${path}${path.includes("?") ? "&" : "?"}include=base_token,dex`, {
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return [];
    const j = await r.json();
    const toks = new Map<string, any>((j.included || []).filter((x: any) => x.type === "token").map((x: any) => [x.id, x.attributes]));
    const out: Mover[] = [];
    for (const p of j.data || []) {
      const a = p.attributes || {};
      const t = toks.get(p.relationships?.base_token?.data?.id);
      const dex = p.relationships?.dex?.data?.id || "";
      if (!t?.address || !(dex === "pumpswap" || /pump$/.test(t.address))) continue;
      const marketCap = Number(a.market_cap_usd || a.fdv_usd || 0);
      const liquidity = Number(a.reserve_in_usd || 0);
      const change = Number(a.price_change_percentage?.h24);
      const price = Number(a.base_token_price_usd || 0);
      if (!(marketCap >= MIN_CAP) || !(liquidity >= MIN_LIQ) || marketCap > liquidity * MAX_CAP_TO_LIQ) continue;
      if (!Number.isFinite(change) || !(change > 0) || !(price > 0)) continue;
      out.push({
        address: t.address,
        symbol: t.symbol || "",
        name: t.name || t.symbol || "",
        logo: t.image_url && t.image_url !== "missing.png" ? t.image_url : null,
        price,
        marketCap,
        liquidity,
        change,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function load(): Promise<Mover[] | null> {
  const lists = await Promise.all([
    pools("trending_pools?duration=24h&page=1"),
    pools("trending_pools?duration=24h&page=2"),
    pools("dexes/pumpswap/pools?sort=h24_tx_count_desc&page=1"),
  ]);
  // One row per coin: its deepest pool.
  const best = new Map<string, Mover>();
  for (const m of lists.flat()) {
    const had = best.get(m.address);
    if (!had || m.liquidity > had.liquidity) best.set(m.address, m);
  }
  const list = Array.from(best.values()).sort((a, b) => b.change - a.change).slice(0, 12);
  return list.length ? list : null;
}

async function getHandler() {
  const list = await cachedUpstream("movers:v1", 3 * 60_000, load);
  return NextResponse.json(list ?? [], { headers: { "Cache-Control": "public, max-age=60" } });
}

export const GET = gzipped(getHandler);

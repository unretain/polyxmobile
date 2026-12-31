import { NextRequest, NextResponse } from "next/server";
import { isNsfw } from "@/lib/pulseFilters";
import { feedFetch } from "@/lib/feed";

/**
 * Coin search by name or ticker: our feed's last 24h (as Pulse searches) plus
 * DexScreener's search, Solana only. One row per mint (its deepest pool). Pools with
 * almost no liquidity are copycats or drained, so they're dropped; an exact ticker
 * match ranks first, then the deepest pool.
 */

export interface SearchHit {
  mint: string;
  symbol: string;
  name: string;
  logo: string | null;
  price: number | null;
  change: number | null;
  marketCap: number | null;
  liquidity: number;
  /** "pulse": from our live feed (pump coins, last 24h); "dex": DexScreener. */
  source: "pulse" | "dex";
}

const MIN_LIQUIDITY_USD = 1_000;
const MAX_HITS = 20;
const TTL_MS = 60_000;

const g = globalThis as unknown as { __polyxSearch?: Map<string, { at: number; hits: SearchHit[] }> };
const cache = (g.__polyxSearch ??= new Map());

/** Our feed's last 24h (the same search Pulse runs), across all three lists. */
async function feedSearch(q: string): Promise<SearchHit[]> {
  const qs = `search=${encodeURIComponent(q)}&limit=40`;
  const lists = await Promise.all(
    ["new-pairs", "graduating", "graduated"].map((l) => feedFetch(`/api/feed/${l}?${qs}`).catch(() => null))
  );
  const s = q.toLowerCase().replace(/^\$/, "");
  const out = new Map<string, SearchHit>();
  for (const list of lists) {
    for (const t of (list?.data as any[]) ?? []) {
      if (!t?.address || out.has(t.address)) continue;
      // The feed falls back to unfiltered rows when its database is down; match here too.
      if (!`${t.symbol || ""} ${t.name || ""}`.toLowerCase().includes(s)) continue;
      out.set(t.address, {
        mint: t.address,
        symbol: String(t.symbol || ""),
        name: String(t.name || ""),
        logo: t.logoUri || null,
        price: t.price || (t.marketCap ? t.marketCap / 1e9 : null),
        change: typeof t.priceChange24h === "number" ? t.priceChange24h : null,
        marketCap: t.marketCap ?? null,
        liquidity: t.liquidity ?? 0,
        source: "pulse",
      });
    }
  }
  return [...out.values()];
}

async function search(q: string): Promise<SearchHit[]> {
  const key = q.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.hits;

  let pairs: any[] = [];
  const [dex, feed] = await Promise.all([
    fetch(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(6000) })
      .then(async (r) => (r.ok ? (((await r.json())?.pairs as any[]) ?? []) : []))
      .catch(() => [] as any[]),
    feedSearch(q).catch(() => [] as SearchHit[]),
  ]);
  pairs = dex;

  const best = new Map<string, any>();
  for (const p of pairs) {
    if (p?.chainId !== "solana" || !p.baseToken?.address) continue;
    const prev = best.get(p.baseToken.address);
    if (!prev || (p.liquidity?.usd ?? 0) > (prev.liquidity?.usd ?? 0)) best.set(p.baseToken.address, p);
  }

  const s = key.replace(/^\$/, "");
  const rank = (h: SearchHit) => {
    const sym = h.symbol.toLowerCase();
    if (sym === s) return 0;
    if (sym.startsWith(s)) return 1;
    if (h.name.toLowerCase().startsWith(s)) return 2;
    return 3;
  };

  const dexHits: SearchHit[] = [...best.values()]
    .map((p) => ({
      mint: p.baseToken.address as string,
      symbol: String(p.baseToken.symbol || ""),
      name: String(p.baseToken.name || ""),
      logo: p.info?.imageUrl || null,
      price: p.priceUsd ? Number(p.priceUsd) : null,
      change: typeof p.priceChange?.h24 === "number" ? p.priceChange.h24 : null,
      marketCap: p.marketCap ?? p.fdv ?? null,
      liquidity: p.liquidity?.usd ?? 0,
      source: "dex" as const,
    }))
    // DexScreener also matches on addresses; keep coins whose ticker or name has the query.
    .filter((h) => h.symbol && h.liquidity >= MIN_LIQUIDITY_USD && `${h.symbol} ${h.name}`.toLowerCase().includes(s));

  const depth = (h: SearchHit) => h.liquidity || (h.marketCap ?? 0) * 0.2;
  // Feed coins first among equals (they're tradable on our curve path), one row per mint.
  const seen = new Set<string>();
  const hits = [...feed, ...dexHits]
    .filter((h) => h.symbol && !isNsfw(h) && !seen.has(h.mint) && (seen.add(h.mint), true))
    // Real depth, not market cap: copycats print big caps on tiny pools. Feed coins
    // without a liquidity figure count a fifth of their cap (the curve holds about that).
    .sort((a, b) => rank(a) - rank(b) || depth(b) - depth(a))
    .slice(0, MAX_HITS);

  if (cache.size > 2000) cache.clear();
  cache.set(key, { at: Date.now(), hits });
  return hits;
}

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get("q") || "").trim().slice(0, 40);
  if (q.length < 2) return NextResponse.json({ hits: [] });
  const hits = await search(q);
  return NextResponse.json({ hits }, { headers: { "Cache-Control": "public, max-age=30" } });
}

"use client";

/**
 * Starred coins, live. Same rows as Trending. Numbers come from our feed, then
 * DexScreener once a coin has aged out of the feed; with neither, the row still
 * shows the name and logo saved when it was starred.
 */
import { useEffect, useState } from "react";
import Image from "next/image";
import { Star } from "lucide-react";
import { useWatchlistStore, type WatchMeta } from "@/stores/watchlistStore";
import { TrendingRow } from "@/components/trending/TrendingList";
import type { PulseToken } from "@/stores/pulseStore";
import { imgSrc } from "@/lib/imgSrc";
import { tokenSortValue, type SortKey } from "@/components/home/sort";

async function fromFeed(mint: string): Promise<PulseToken | null> {
  try {
    const r = await fetch(`/api/pulse/token/${mint}`, { cache: "no-store" });
    if (!r.ok) return null;
    return { ...(await r.json()), address: mint } as PulseToken;
  } catch {
    return null;
  }
}

async function fromDexScreener(mint: string): Promise<PulseToken | null> {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    if (!r.ok) return null;
    const pairs: any[] = ((await r.json())?.pairs || []).filter((p: any) => p.chainId === "solana");
    if (!pairs.length) return null;
    const p = pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
    const base = p.baseToken?.address === mint ? p.baseToken : p.quoteToken;
    return {
      address: mint,
      symbol: base?.symbol || "",
      name: base?.name || "",
      logoUri: p.info?.imageUrl,
      price: Number(p.priceUsd) || 0,
      priceChange24h: Number(p.priceChange?.h24) || 0,
      volume24h: Number(p.volume?.h24) || 0,
      marketCap: Number(p.marketCap || p.fdv) || 0,
      liquidity: Number(p.liquidity?.usd) || 0,
      txCount: (p.txns?.h24?.buys || 0) + (p.txns?.h24?.sells || 0),
      createdAt: Number(p.pairCreatedAt) || Date.now(),
    } as unknown as PulseToken;
  } catch {
    return null;
  }
}

function SavedRow({ meta, mint, isDark, onOpen }: { meta?: WatchMeta; mint: string; isDark: boolean; onOpen: () => void }) {
  const logo = meta?.logo ? imgSrc(meta.logo) : null;
  return (
    <button
      onClick={onOpen}
      className={`press w-full flex items-center gap-2.5 px-2.5 md:px-4 py-3 rounded-xl text-left transition-colors ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}
    >
      <div className={`relative h-9 w-9 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-sm font-bold ${isDark ? "bg-white/10 text-white/40" : "bg-black/10 text-black/40"}`}>
        {(meta?.symbol || mint).charAt(0)}
        {logo && <Image src={logo} alt="" fill className="object-cover" unoptimized onError={(e) => { e.currentTarget.style.display = "none"; }} />}
      </div>
      <div className="flex-1 min-w-0">
        <div className={`font-semibold text-sm leading-tight ${isDark ? "text-white" : "text-gray-900"}`}>
          {meta?.symbol || `${mint.slice(0, 4)}…${mint.slice(-4)}`}
        </div>
        {meta?.name && <div className={`text-xs ${isDark ? "text-white/40" : "text-gray-500"}`}>{meta.name}</div>}
      </div>
    </button>
  );
}

/** `bare`: rows sit on the page and the page scrolls (home). `sort` re-orders coins with live numbers; the rest follow. */
export function WatchlistPanel({ isDark, onOpen, bare = false, sort = null }: { isDark: boolean; onOpen: (mint: string) => void; bare?: boolean; sort?: SortKey | null }) {
  const mints = useWatchlistStore((s) => s.mints);
  const meta = useWatchlistStore((s) => s.meta);
  // undefined = still loading, null = no live source has it.
  const [tokens, setTokens] = useState<Record<string, PulseToken | null>>({});

  useEffect(() => {
    if (!mints.length) return;
    let alive = true;
    const load = async () => {
      const rows = await Promise.all(
        mints.map(async (m) => [m, (await fromFeed(m)) ?? (await fromDexScreener(m))] as const)
      );
      if (!alive) return;
      setTokens((prev) => {
        const next = { ...prev };
        for (const [m, t] of rows) next[m] = t ?? prev[m] ?? null;
        return next;
      });
    };
    load();
    const t = setInterval(load, 15_000);
    return () => { alive = false; clearInterval(t); };
  }, [mints]);

  const ordered = !sort ? mints : mints.slice().sort((a, b) => {
    const ta = tokens[a], tb = tokens[b];
    if (!ta || !tb) return ta ? -1 : tb ? 1 : 0;
    return tokenSortValue(tb, sort) - tokenSortValue(ta, sort);
  });

  return (
    <div className={bare ? "flex-1 flex flex-col" : `flex-1 min-h-0 flex flex-col rounded-2xl border overflow-hidden ${isDark ? "border-white/10 bg-white/[0.04]" : "border-black/10 bg-white"}`}>
      <div className={bare ? "trend-list flex-1" : "trend-list flex-1 min-h-0 overflow-y-auto overscroll-contain p-1.5 pb-[calc(var(--tabbar,0px)_+_0.375rem)] space-y-0.5"}>
        {mints.length === 0 ? (
          <div className={`h-full min-h-[10rem] flex flex-col items-center justify-center gap-2 ${isDark ? "text-white/30" : "text-black/30"}`}>
            <Star className="h-7 w-7" />
            {!bare && <span className="text-sm">No coins starred</span>}
          </div>
        ) : (
          ordered.map((m) => {
            const t = tokens[m];
            if (t) return <TrendingRow key={m} token={t} isDark={isDark} onOpen={() => onOpen(m)} />;
            if (t === null || meta[m]) return <SavedRow key={m} mint={m} meta={meta[m]} isDark={isDark} onOpen={() => onOpen(m)} />;
            return (
              <div key={m} className="flex items-center gap-2.5 px-2.5 md:px-4 py-3">
                <div className={`h-9 w-9 rounded-full ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
                <div className={`h-3 w-24 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

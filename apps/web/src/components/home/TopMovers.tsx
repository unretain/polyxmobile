"use client";

import { useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import { usePulseStore } from "@/stores/pulseStore";
import { passesQualityBar } from "@/components/trending/TrendingList";
import { MAJORS, type MajorQuote } from "@/lib/majors";
import { imgSrc } from "@/lib/imgSrc";
import type { PulseToken } from "@/stores/pulseStore";
import { fmtPct, fmtPrice } from "./format";

interface Mover { address: string; symbol: string; logo: string | null; price: number; change: number; href: string }

const DAY_MS = 24 * 60 * 60 * 1000;
const COUNT = 12;

/**
 * The day's biggest gainers among what's already loaded: majors, DexScreener's top
 * memecoins and the coins that clear the Trending bar. Each opens the way its own
 * list opens it.
 */
export function TopMovers({ majors, dex, isDark }: { majors: MajorQuote[] | null; dex: PulseToken[] | null; isDark: boolean }) {
  const router = useRouter();
  const { newPairs, graduatingPairs, graduatedPairs, connectRealtime } = usePulseStore();
  useEffect(() => { connectRealtime(); }, [connectRealtime]);

  const movers = useMemo(() => {
    const out = new Map<string, Mover>();
    const add = (m: Mover) => {
      if (!(m.change > 0) || !(m.price > 0)) return;
      const had = out.get(m.address);
      if (!had || m.change > had.change) out.set(m.address, m);
    };
    for (const q of majors ?? []) {
      const m = MAJORS.find((x) => x.symbol === q.symbol);
      if (m && q.price != null && q.change24h != null) {
        add({ address: m.address, symbol: m.symbol, logo: m.logo, price: q.price, change: q.change24h, href: `/token/${m.address}?source=pulse` });
      }
    }
    for (const t of dex ?? []) {
      add({ address: t.address, symbol: t.symbol, logo: imgSrc(t.logoUri), price: t.price, change: t.priceChange24h ?? 0, href: `/token/${t.address}` });
    }
    const now = Date.now();
    for (const t of [...graduatedPairs, ...graduatingPairs, ...newPairs]) {
      if (t.source === "mayhem" || now - t.createdAt > DAY_MS || !passesQualityBar(t)) continue;
      add({
        address: t.address, symbol: t.symbol, logo: imgSrc(t.logoUri),
        price: t.price || (t.marketCap || 0) / 1e9, change: t.priceChange24h ?? 0,
        href: `/token/${t.address}?source=pulse`,
      });
    }
    return Array.from(out.values()).sort((a, b) => b.change - a.change).slice(0, COUNT);
  }, [majors, dex, newPairs, graduatingPairs, graduatedPairs]);

  if (!movers.length) return null;
  return (
    <section>
      <h2 className="px-1 text-[15px] font-semibold">Top movers</h2>
      <div className="mt-2 -mx-4 px-4 flex gap-2 overflow-x-auto no-scrollbar">
        {movers.map((m) => (
          <button
            key={m.address}
            onClick={() => router.push(m.href)}
            className={`press shrink-0 w-[116px] rounded-2xl p-3 text-left ${isDark ? "bg-white/[0.06]" : "bg-black/[0.04]"}`}
          >
            <div className={`relative h-8 w-8 overflow-hidden rounded-full flex items-center justify-center text-xs font-bold ${isDark ? "bg-white/10 text-white/40" : "bg-black/10 text-black/40"}`}>
              {m.symbol.charAt(0)}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {m.logo && <img src={m.logo} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />}
            </div>
            <div className="mt-2 text-[13px] font-semibold truncate">{m.symbol}</div>
            <div className={`text-xs tabular-nums truncate ${isDark ? "text-white/45" : "text-black/45"}`}>{fmtPrice(m.price)}</div>
            <div className="mt-1 text-[15px] font-bold tabular-nums text-up truncate">{fmtPct(m.change)}</div>
          </button>
        ))}
      </div>
    </section>
  );
}

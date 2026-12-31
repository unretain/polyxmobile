"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { usePulseStore } from "@/stores/pulseStore";
import { passesQualityBar } from "@/components/trending/TrendingList";
import { MAJORS, type MajorQuote } from "@/lib/majors";
import { imgSrc } from "@/lib/imgSrc";
import type { PulseToken } from "@/stores/pulseStore";
import { fmtPct } from "./format";

interface Mover { address: string; symbol: string; name: string; logo: string | null; price: number; marketCap: number | null; change: number; href: string; major?: boolean }

/** $218M, $1.00B, $45.2K. */
function fmtCap(v: number | null): string {
  if (!v || !(v > 0)) return "–";
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(v >= 1e8 ? 0 : 1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${Math.round(v)}`;
}

/** The last day of closes per coin, shared by every card and kept five minutes. */
const sparkCache = new Map<string, { at: number; v: Promise<number[]> }>();
function sparkline(m: Mover): Promise<number[]> {
  const hit = sparkCache.get(m.address);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.v;
  const v = (async () => {
    try {
      if (m.major) {
        const r = await fetch(`/api/majors/${m.symbol}/ohlc?days=1`);
        const bars: { close: number }[] = r.ok ? await r.json() : [];
        return bars.map((b) => b.close).filter((c) => c > 0);
      }
      const r = await fetch(`/api/pulse/ohlcv/${m.address}?timeframe=15m`);
      const bars: { timestamp: number; close: number }[] = r.ok ? (await r.json())?.data || [] : [];
      const cutoff = Date.now() - DAY_MS;
      return bars.filter((b) => b.timestamp >= cutoff && b.close > 0).map((b) => b.close);
    } catch {
      return [];
    }
  })();
  sparkCache.set(m.address, { at: Date.now(), v });
  v.then((pts) => { if (!pts.length) sparkCache.delete(m.address); });
  return v;
}

/** A small line of the day, with a flat faint fill under it. */
function Spark({ mover }: { mover: Mover }) {
  const [pts, setPts] = useState<number[] | null>(null);
  useEffect(() => {
    let alive = true;
    sparkline(mover).then((p) => { if (alive) setPts(p); });
    return () => { alive = false; };
  }, [mover]);
  const W = 120, H = 40;
  if (!pts || pts.length < 2) return <div className="h-10" />;
  const lo = Math.min(...pts), hi = Math.max(...pts), span = hi - lo || 1;
  const xy = pts.map((v, i) => [(i / (pts.length - 1)) * W, H - 2 - ((v - lo) / span) * (H - 4)] as const);
  const line = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-10 w-full text-up">
      <path d={`${line}L${W},${H}L0,${H}Z`} fill="currentColor" fillOpacity={0.08} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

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
        add({ address: m.address, symbol: m.symbol, name: m.name, logo: m.logo, price: q.price, marketCap: q.marketCap, change: q.change24h, href: `/token/${m.address}?source=pulse`, major: true });
      }
    }
    for (const t of dex ?? []) {
      add({ address: t.address, symbol: t.symbol, name: t.name, logo: imgSrc(t.logoUri), price: t.price, marketCap: t.marketCap || null, change: t.priceChange24h ?? 0, href: `/token/${t.address}` });
    }
    const now = Date.now();
    for (const t of [...graduatedPairs, ...graduatingPairs, ...newPairs]) {
      if (t.source === "mayhem" || now - t.createdAt > DAY_MS || !passesQualityBar(t)) continue;
      add({
        address: t.address, symbol: t.symbol, name: t.name, logo: imgSrc(t.logoUri),
        price: t.price || (t.marketCap || 0) / 1e9, marketCap: t.marketCap || null, change: t.priceChange24h ?? 0,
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
            className={`press shrink-0 w-[152px] rounded-2xl p-3 text-left ${isDark ? "bg-white/[0.06]" : "bg-black/[0.04]"}`}
          >
            <div className="flex items-center gap-2">
              <div className={`relative h-8 w-8 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-xs font-bold ${isDark ? "bg-white/10 text-white/40" : "bg-black/10 text-black/40"}`}>
                {m.symbol.charAt(0)}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {m.logo && <img src={m.logo} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />}
              </div>
              <div className="min-w-0">
                <div className="text-[13px] font-semibold truncate">{m.symbol}</div>
                <div className={`text-[11px] truncate ${isDark ? "text-white/45" : "text-black/45"}`}>{m.name}</div>
              </div>
            </div>
            <div className="mt-2"><Spark mover={m} /></div>
            <div className="mt-2 flex items-baseline justify-between gap-1">
              <span className="text-[13px] font-semibold tabular-nums text-up truncate">{fmtPct(m.change)}</span>
              <span className={`text-xs tabular-nums truncate ${isDark ? "text-white/45" : "text-black/45"}`}>{fmtCap(m.marketCap)}</span>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

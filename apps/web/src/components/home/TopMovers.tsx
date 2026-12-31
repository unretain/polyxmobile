"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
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

/** Lines for the cards, one server call for all of them (api/spark). */
function useSparks(mints: string[]): Record<string, number[]> {
  const [lines, setLines] = useState<Record<string, number[]>>({});
  const key = [...mints].sort().join(",");
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const load = () => fetch(`/api/spark?mints=${key}`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((d) => { if (alive) setLines((old) => ({ ...old, ...d })); })
      .catch(() => {});
    load();
    const id = setInterval(load, 5 * 60_000);
    return () => { alive = false; clearInterval(id); };
  }, [key]);
  return lines;
}

/** Monotone cubic path through the points: a smooth curve that never overshoots. */
function smoothPath(xy: (readonly [number, number])[]): string {
  const n = xy.length;
  const dx = (i: number) => xy[i + 1][0] - xy[i][0];
  const m = xy.slice(0, -1).map((p, i) => (xy[i + 1][1] - p[1]) / (dx(i) || 1));
  const t = xy.map((_, i) => (i === 0 ? m[0] : i === n - 1 ? m[n - 2] : m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2));
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / m[i], b = t[i + 1] / m[i], h = a * a + b * b;
    if (h > 9) { const k = 3 / Math.sqrt(h); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
  }
  let d = `M${xy[0][0].toFixed(1)},${xy[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx(i) / 3;
    d += `C${(xy[i][0] + h).toFixed(1)},${(xy[i][1] + t[i] * h).toFixed(1)} ${(xy[i + 1][0] - h).toFixed(1)},${(xy[i + 1][1] - t[i + 1] * h).toFixed(1)} ${xy[i + 1][0].toFixed(1)},${xy[i + 1][1].toFixed(1)}`;
  }
  return d;
}

/** A small, smooth line of the day, with a flat faint fill under it. */
function Spark({ pts, up }: { pts: number[] | undefined; up: boolean }) {
  const W = 120, H = 40;
  if (!pts || pts.length < 2) return <div className="h-10" />;
  // A light 5-step moving average takes the tick noise out; the ends keep their real values.
  const sm = pts.map((v, i) => {
    if (i === 0 || i === pts.length - 1) return v;
    const w = pts.slice(Math.max(0, i - 2), Math.min(pts.length, i + 3));
    return w.reduce((s, x) => s + x, 0) / w.length;
  });
  // Range from the 2nd to 98th percentile, so one bad tick doesn't flatten the rest.
  const sorted = [...sm].sort((x, y) => x - y);
  const lo = sorted[Math.floor((sorted.length - 1) * 0.02)], hi = sorted[Math.ceil((sorted.length - 1) * 0.98)];
  const span = hi - lo || hi || 1;
  const yOf = (v: number) => H - 3 - Math.min(1, Math.max(0, (v - lo) / span)) * (H - 6);
  const xy = sm.map((v, i) => [(i / (sm.length - 1)) * W, yOf(v)] as const);
  const line = smoothPath(xy);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={`h-10 w-full ${up ? "text-up" : "text-down"}`}>
      <path d={`${line}L${W},${H}L0,${H}Z`} fill="currentColor" fillOpacity={0.08} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

const COUNT = 12;
/** Fallback only (api/movers empty): DexScreener's top coins from this market cap up. */
const MIN_CAP = 10_000_000;

/**
 * The day's biggest gainers among migrated pump.fun coins with real size (api/movers:
 * $200K+ cap, real liquidity). If that list can't be had, the majors and big
 * DexScreener coins stand in.
 */
export function TopMovers({ majors, dex, isDark }: { majors: MajorQuote[] | null; dex: PulseToken[] | null; isDark: boolean }) {
  const router = useRouter();
  const [hot, setHot] = useState<Mover[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => fetch("/api/movers")
      .then((r) => (r.ok ? r.json() : []))
      .then((list: Omit<Mover, "href">[]) => {
        if (alive && Array.isArray(list)) setHot(list.map((m) => ({ ...m, href: `/token/${m.address}?source=pulse` })));
      })
      .catch(() => {});
    load();
    const id = setInterval(load, 3 * 60_000);
    return () => { alive = false; clearInterval(id); };
  }, []);
  const fallback = useMemo(() => {
    const out = new Map<string, Mover>();
    const add = (m: Mover) => {
      if (!Number.isFinite(m.change) || !(m.price > 0)) return;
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
      if (!((t.marketCap || 0) >= MIN_CAP) || t.priceChange24h == null) continue;
      add({ address: t.address, symbol: t.symbol, name: t.name, logo: imgSrc(t.logoUri), price: t.price, marketCap: t.marketCap || null, change: t.priceChange24h ?? 0, href: `/token/${t.address}` });
    }
    return Array.from(out.values()).sort((a, b) => b.change - a.change).slice(0, COUNT);
  }, [majors, dex]);
  const movers = hot && hot.length ? hot : hot ? fallback : [];

  const sparks = useSparks(movers.map((m) => m.address));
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
            <div className="mt-2"><Spark pts={sparks[m.address]} up={m.change >= 0} /></div>
            <div className="mt-2 flex items-baseline justify-between gap-1">
              <span className={`text-[13px] font-semibold tabular-nums truncate ${m.change >= 0 ? "text-up" : "text-down"}`}>{fmtPct(m.change)}</span>
              <span className={`text-xs tabular-nums truncate ${isDark ? "text-white/45" : "text-black/45"}`}>{fmtCap(m.marketCap)}</span>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

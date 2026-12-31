"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { Activity } from "lucide-react";
import { useThemeStore } from "@/stores/themeStore";
import { usePulseStore, type PulseToken } from "@/stores/pulseStore";
import { imgSrc } from "@/lib/imgSrc";
import { formatNumber } from "@/lib/utils";
import { Sol } from "@/components/ui/Sol";

/**
 * The trending list, shared by the homepage and the Trending page.
 *
 * Quality bar: a coin must have ≥ $10K market cap, and, when the live feed
 * provides it, ≥ 0.5 SOL in gas fees actually paid on the coin (priority fees
 * + tips; bots don't bribe validators for dead coins). Fallback data
 * (DexScreener) has no fee field, so the fee bar only applies to live data -
 * otherwise the list would be empty whenever the api is down.
 *
 * Score: volume24h × log10(10 + marketCap), with a 2× boost for coins younger
 * than 15 minutes so fresh runners surface next to established ones.
 */

type AgeFilter = "all" | "1h" | "6h";
type Tab = "trending" | "dex" | "recent" | "bonding" | "graduating" | "graduated";
const TABS: { id: Tab; label: string }[] = [
  { id: "trending", label: "Trending" },
  { id: "dex", label: "DexScreener" },
  { id: "recent", label: "Recent" },
  { id: "bonding", label: "Bonding" },
  { id: "graduating", label: "Graduating" },
  { id: "graduated", label: "Graduated" },
];
const AGE_FILTERS: Array<{ id: AgeFilter; label: string; maxAgeMs: number }> = [
  // Trending is about now: "All" still means the last day, never days-old coins.
  { id: "all", label: "All", maxAgeMs: 24 * 60 * 60 * 1000 },
  { id: "1h", label: "<1h", maxAgeMs: 60 * 60 * 1000 },
  { id: "6h", label: "<6h", maxAgeMs: 6 * 60 * 60 * 1000 },
];

const MIN_MCAP_USD = 10_000;
/** The fee bar is a RATIO: ≥0.5 SOL of global fees per $10K of market cap.
 *  A $34K coin needs ≥1.7 ◎, size has to be backed by proportional fee burn. */
const MIN_FEES_SOL_PER_10K = 0.5;
/** Below this many rows the fee bar is dropped: see the filter below. */
const MIN_ROWS = 20;
const FRESH_MS = 15 * 60 * 1000;

function trendingScore(t: PulseToken): number {
  const base = (t.volume24h || 0) * Math.log10(10 + Math.max(0, t.marketCap || 0));
  const fresh = Date.now() - t.createdAt < FRESH_MS ? 2 : 1;
  return base * fresh;
}

function passesMcapFloor(t: PulseToken): boolean {
  return (t.marketCap || 0) >= MIN_MCAP_USD;
}

function passesQualityBar(t: PulseToken): boolean {
  const mc = t.marketCap || 0;
  if (mc < MIN_MCAP_USD) return false;
  // Fee bar only when the data actually carries fees (live gRPC feed).
  if (typeof t.feesPaidSol === "number" && t.feesPaidSol < MIN_FEES_SOL_PER_10K * (mc / 10_000)) {
    return false;
  }
  return true;
}

function timeAgo(timestamp: number): string {
  const s = Math.floor((Date.now() - timestamp) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 60) return `${d}d`;
  if (d < 365) return `${Math.floor(d / 30)}mo`;
  return `${Math.floor(d / 365)}y`;
}

function fmtPct(v: number): string {
  if (v >= 100_000) return `${Math.round(v / 1000)}K%`;
  if (v >= 1000) return `${Math.round(v).toLocaleString("en-US")}%`;
  return `${v.toFixed(1)}%`;
}

function formatMC(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(0)}`;
}

export function TrendingRow({ token, isDark, onOpen }: {
  token: PulseToken; isDark: boolean; onOpen: () => void;
}) {
  const positive = (token.priceChange24h ?? 0) >= 0;
  return (
    <button
      onClick={onOpen}
      className={`press w-full flex items-center gap-2.5 px-2.5 md:px-4 py-3 rounded-xl text-left transition-colors ${
        isDark ? 'hover:bg-white/5' : 'hover:bg-black/[0.04]'
      }`}
    >
      <div className={`relative h-9 w-9 shrink-0 overflow-hidden rounded-full ring-1 ${
        isDark ? 'bg-white/5 ring-white/10' : 'bg-black/5 ring-black/10'
      }`}>
        {/* Letter sits underneath; a broken logo hides itself and reveals it. */}
          <div className={`flex h-full w-full items-center justify-center text-sm font-bold ${
            isDark ? 'text-white/40 bg-white/10' : 'text-black/40 bg-black/10'
          }`}>
            {token.symbol?.charAt(0) ?? "?"}
          </div>
          {token.logoUri && (
          <Image src={imgSrc(token.logoUri)!} alt="" fill className="object-cover relative z-10" unoptimized onError={(e) => { e.currentTarget.style.display = "none"; }} />
        )}
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <span className={`font-semibold text-sm leading-tight break-all ${isDark ? 'text-white' : 'text-gray-900'}`}>{token.symbol}</span>
          {token.source === "polyx" && (
            <span className="shrink-0 px-1.5 py-px rounded-full text-[9px] font-semibold uppercase tracking-wide text-white bg-[#D4785A]">
              polyx
            </span>
          )}
          <span className={`trend-name text-xs leading-tight break-all hidden sm:inline ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{token.name}</span>
        </div>
        <div className={`text-xs ${isDark ? 'text-white/40' : 'text-gray-500'}`}>
          {timeAgo(token.createdAt)}
          <span className="trend-txns hidden md:inline"> · {token.txCount || 0} txns</span>
          {typeof token.feesPaidSol === "number" && token.feesPaidSol > 0 && (
            <span className="trend-fees hidden md:inline"> · {token.feesPaidSol.toFixed(2)} <Sol className="h-3 w-3" /> fees</span>
          )}
        </div>
      </div>

      {/* Only once the list is wide enough (iPad landscape, desktop). */}
      <div className="trend-wide hidden w-20 text-right">
        <div className={`text-[10px] uppercase ${isDark ? 'text-white/30' : 'text-black/30'}`}>Txns</div>
        <div className={`text-sm font-mono tabular-nums ${isDark ? 'text-white/80' : 'text-gray-800'}`}>{formatNumber(token.txCount || 0)}</div>
      </div>
      <div className="trend-wide hidden w-20 text-right">
        <div className={`text-[10px] uppercase ${isDark ? 'text-white/30' : 'text-black/30'}`}>Fees</div>
        <div className={`text-sm font-mono tabular-nums inline-flex items-center gap-1 ${isDark ? 'text-white/80' : 'text-gray-800'}`}>
          {token.feesPaidSol ? <>{token.feesPaidSol.toFixed(2)}<Sol className="h-3 w-3" /></> : "—"}
        </div>
      </div>
      <div className="trend-wide hidden w-20 text-right">
        <div className={`text-[10px] uppercase ${isDark ? 'text-white/30' : 'text-black/30'}`}>Liq</div>
        <div className={`text-sm font-mono tabular-nums ${isDark ? 'text-white/80' : 'text-gray-800'}`}>${formatNumber(token.liquidity || 0)}</div>
      </div>

      <div className="hidden sm:block w-20 text-right">
        <div className={`text-[10px] uppercase ${isDark ? 'text-white/30' : 'text-black/30'}`}>Vol</div>
        <div className={`text-sm font-mono ${isDark ? 'text-white/80' : 'text-gray-800'}`}>${formatNumber(token.volume24h || 0)}</div>
      </div>

      {/* One column: market cap, and the 24h move under it, small, with an arrow. */}
      <div className="shrink-0 min-w-[84px] text-right">
        <div className={`text-sm font-mono font-medium tabular-nums ${isDark ? 'text-white/90' : 'text-gray-900'}`}>{formatMC(token.marketCap || 0)}</div>
        <div className={`mt-0.5 inline-flex items-center justify-end gap-1 text-[11px] font-mono tabular-nums ${positive ? 'text-up' : 'text-down'}`}>
          <svg viewBox="0 0 8 8" className={`h-[7px] w-[7px] ${positive ? '' : 'rotate-180'}`} aria-hidden><path d="M4 1 L7.5 7 L0.5 7 Z" fill="currentColor" /></svg>
          {fmtPct(Math.abs(token.priceChange24h ?? 0))}
        </div>
      </div>

    </button>
  );
}

interface TrendingListProps {
  /** Rows shown inside the scrollable box. */
  limit?: number;
  /** Tailwind height class for the scroll container. */
  heightClass?: string;
  /** Stretch to the parent's height instead of a fixed one. */
  fill?: boolean;
  /** Grow with the rows (the PAGE scrolls) instead of scrolling inside the box. */
  grow?: boolean;
  /** Called when a row is tapped but no wallet exists yet. */
  onNeedWallet?: () => void;
}

export function TrendingList({ limit = 30, heightClass = "h-[26rem]", fill = false, grow = false, onNeedWallet }: TrendingListProps) {
  const router = useRouter();
  const { isDark } = useThemeStore();
  const [age, setAge] = useState<AgeFilter>("all");
  const [tab, setTab] = useState<Tab>(() => {
    if (typeof window === "undefined") return "trending";
    const t = localStorage.getItem("polyx-home-tab");
    return TABS.some((x) => x.id === t) ? (t as Tab) : "trending";
  });
  const pickTab = (t: Tab) => { setTab(t); try { localStorage.setItem("polyx-home-tab", t); } catch {} };
  const [dex, setDex] = useState<PulseToken[] | null>(null);
  useEffect(() => {
    if (tab !== "dex") return;
    let alive = true;
    const load = () => fetch("/api/dex-top").then((r) => r.json()).then((d) => { if (alive && Array.isArray(d)) setDex(d); }).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(t); };
  }, [tab]);

  const { newPairs, graduatingPairs, graduatedPairs, connectRealtime } = usePulseStore();

  useEffect(() => {
    connectRealtime();
    // The socket intentionally stays up across navigations (see pulseStore).
  }, [connectRealtime]);

  const trending = useMemo(() => {
    const seen = new Map<string, PulseToken>();
    for (const t of [...graduatedPairs, ...graduatingPairs, ...newPairs]) {
      if (!seen.has(t.address)) seen.set(t.address, t);
    }
    const maxAge = AGE_FILTERS.find((f) => f.id === age)!.maxAgeMs;
    const now = Date.now();
    // Mayhem launches are hidden here just as they are on Pulse by default.
    const inWindow = Array.from(seen.values()).filter((t) => t.source !== "mayhem" && now - t.createdAt <= maxAge);
    const strict = inWindow.filter(passesQualityBar);
    // The fee bar assumes durable, whole-life fee totals. When those degrade
    // (ClickHouse unreachable, a just-restarted feed, fallback data with no fee
    // field at all) every coin reads near-zero fees and the bar wipes the whole
    // page. Quality is a preference, not a reason to show nothing: fall back to
    // the market-cap floor alone when too few coins clear it.
    // Coins that clear the quality bar first; then top up with the market-cap floor
    // alone so the list is never just a handful of rows.
    const byScore = (a: PulseToken, b: PulseToken) => trendingScore(b) - trendingScore(a);
    const top = strict.sort(byScore);
    if (top.length < MIN_ROWS) {
      const have = new Set(top.map((t) => t.address));
      top.push(...inWindow.filter((t) => !have.has(t.address) && passesMcapFloor(t)).sort(byScore).slice(0, MIN_ROWS - top.length));
    }
    return top.slice(0, limit);
  }, [newPairs, graduatingPairs, graduatedPairs, age, limit]);

  // The other tabs read the same live feed, just cut differently.
  const rows = useMemo(() => {
    const visible = (l: PulseToken[]) => l.filter((t) => t.source !== "mayhem");
    const prog = (t: PulseToken) => t.progress ?? 0;
    switch (tab) {
      case "trending": return trending;
      case "dex": return dex ?? [];
      case "recent": return visible(newPairs).slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
      case "bonding": {
        const seen = new Set<string>();
        return visible([...newPairs, ...graduatingPairs])
          .filter((t) => (seen.has(t.address) ? false : (seen.add(t.address), true)))
          .filter((t) => prog(t) > 0 && prog(t) < 100)
          .sort((a, b) => prog(b) - prog(a))
          .slice(0, limit);
      }
      case "graduating": return visible(graduatingPairs).slice().sort((a, b) => prog(b) - prog(a)).slice(0, limit);
      case "graduated": return visible(graduatedPairs).slice(0, limit);
    }
  }, [tab, trending, dex, newPairs, graduatingPairs, graduatedPairs, limit]);

  // Established coins aren't in the pump feed; their page loads like any other coin.
  const openToken = (address: string) => router.push(tab === "dex" ? `/token/${address}` : `/token/${address}?source=pulse`);

  return (
    <div className={grow ? "flex-1 flex flex-col" : fill ? "flex-1 min-h-0 flex flex-col" : undefined}>
      <div className="flex items-center justify-between gap-2 mb-2 px-1">
        <div className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto no-scrollbar -mx-1 px-1">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => pickTab(t.id)}
              className={`shrink-0 px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                tab === t.id
                  ? isDark ? 'bg-white/[0.12] text-white' : 'bg-black/[0.08] text-black'
                  : isDark ? 'text-white/45 hover:text-white/80' : 'text-black/45 hover:text-black/80'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        {tab === "trending" && <div className={`shrink-0 flex items-center p-0.5 rounded-xl border ${
          isDark ? 'bg-white/5 border-white/10' : 'bg-black/5 border-black/10'
        }`}>
          {AGE_FILTERS.map((f) => (
            <button
              key={f.id}
              onClick={() => setAge(f.id)}
              className={`px-2.5 py-1 rounded-[10px] text-xs font-medium transition-colors ${
                age === f.id
                  ? 'bg-[#D4785A] text-white'
                  : isDark ? 'text-white/50 hover:text-white/80' : 'text-black/50 hover:text-black/80'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>}
      </div>

      {/* Fixed-height box with internal scroll, the page itself never grows. */}
      <div className={`rounded-2xl border overflow-hidden ${grow ? "flex-1 flex flex-col" : fill ? "flex-1 min-h-0 flex flex-col" : ""} ${
        isDark ? 'border-white/10 bg-white/[0.04]' : 'border-black/10 bg-white'
      }`}>
        <div className={`${grow ? "flex-1 p-1.5 space-y-0.5" : `${fill ? "flex-1 min-h-0" : heightClass} trend-list overflow-y-auto overscroll-contain p-1.5 space-y-0.5`}`}>
          {rows.length === 0 ? (
            <div className={`flex flex-col items-center justify-center h-full py-10 ${isDark ? 'text-white/40' : 'text-gray-400'}`}>
              <Activity className="h-8 w-8 opacity-40" />
            </div>
          ) : (
            rows.map((t) => (
              <TrendingRow key={t.address} token={t} isDark={isDark} onOpen={() => openToken(t.address)} />
            ))
          )}
        </div>
      </div>
    </div>
  );
}

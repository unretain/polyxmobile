"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Star, Users } from "lucide-react";
import { TrendingList } from "@/components/trending/TrendingList";
import { WatchlistPanel } from "@/components/landing/WatchlistPanel";
import { KolList } from "@/components/landing/KolList";
import { feel } from "@/lib/feel";
import { HomeBalance } from "./HomeBalance";
import { MarketBar } from "./MarketBar";
import { TopMovers } from "./TopMovers";
import { useDexTop, useMajorQuotes, useTickers } from "./useMarket";
import type { SortKey } from "./sort";

type ListTab = "trending" | "watchlist" | "majors" | "kols";
const LIST_TABS: { id: ListTab; label: string }[] = [
  { id: "trending", label: "Tokens" },
  { id: "watchlist", label: "Watchlist" },
  { id: "majors", label: "Majors" },
  { id: "kols", label: "KOLs" },
];
const TAB_KEY = "polyx-home-list";
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)"; // SlidingTabs' easing

/** Text and icon tabs with an orange underline that slides to the active one. */
function ListTabs({ tab, onChange, isDark }: { tab: ListTab; onChange: (t: ListTab) => void; isDark: boolean }) {
  const refs = useRef<Partial<Record<ListTab, HTMLButtonElement | null>>>({});
  const rowRef = useRef<HTMLDivElement>(null);
  const [bar, setBar] = useState<{ x: number; w: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const el = refs.current[tab];
      if (el) setBar({ x: el.offsetLeft, w: el.offsetWidth });
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (rowRef.current) ro.observe(rowRef.current);
    return () => ro.disconnect();
  }, [tab]);

  return (
    <div ref={rowRef} className="relative flex-1 min-w-0 flex items-center gap-6 overflow-x-auto no-scrollbar px-1">
      {LIST_TABS.map((t) => {
        const active = t.id === tab;
        return (
          <button
            key={t.id}
            ref={(el) => { refs.current[t.id] = el; }}
            onClick={() => { if (!active) onChange(t.id); }}
            aria-label={t.label}
            className={`shrink-0 h-10 flex items-center text-[17px] font-semibold transition-colors duration-300 ${
              active ? "" : isDark ? "text-white/40" : "text-black/40"
            }`}
          >
            {t.id === "watchlist" ? (
              <Star className={`h-[18px] w-[18px] ${active ? "fill-[#D4785A] text-[#D4785A]" : ""}`} />
            ) : t.id === "kols" ? (
              <Users className="h-[18px] w-[18px]" />
            ) : (
              t.label
            )}
          </button>
        );
      })}
      {bar && (
        <span
          aria-hidden
          className="absolute bottom-0 left-0 h-[2px] w-px rounded-full bg-[#D4785A] origin-left"
          style={{
            transform: `translateX(${bar.x}px) scaleX(${bar.w})`,
            transition: `transform 320ms ${EASE}`,
          }}
        />
      )}
    </div>
  );
}

/**
 * The signed-in phone home: balance card, market row, top movers, then the lists.
 * Only mounted once the wallet store has hydrated, so storage is read up front.
 */
export function HomeMobile({ address, isDark, onOpen, renderMajors, featured }: {
  address: string;
  isDark: boolean;
  onOpen: (mint: string) => void;
  renderMajors: (sort: SortKey | null) => ReactNode;
  featured?: ReactNode;
}) {
  const tickers = useTickers();
  const majors = useMajorQuotes();
  const dex = useDexTop();

  const [tab, setTabState] = useState<ListTab>(() => {
    try {
      const t = localStorage.getItem(TAB_KEY);
      if (LIST_TABS.some((x) => x.id === t)) return t as ListTab;
    } catch { /* storage blocked */ }
    return "trending";
  });
  const setTab = (t: ListTab) => {
    setTabState(t);
    feel("tap");
    try { localStorage.setItem(TAB_KEY, t); } catch { /* storage blocked */ }
  };

  return (
    <div className="flex-1 flex flex-col">
      {/* Order: balance, Market today, Top movers, then the list tabs. */}
      <div data-home-section="balance"><HomeBalance address={address} isDark={isDark} /></div>
      <div data-home-section="market" className="mt-6"><MarketBar tickers={tickers} isDark={isDark} /></div>
      <div data-home-section="movers" className="mt-6"><TopMovers majors={majors} dex={dex} isDark={isDark} /></div>
      {featured && <div className="mt-6">{featured}</div>}

      <div data-home-tabs data-home-section="tabs" className="mt-6 mb-2 flex items-center gap-3">
        <ListTabs tab={tab} onChange={setTab} isDark={isDark} />
      </div>

      <div className="flex-1 flex flex-col">
        {tab === "trending" ? (
          <TrendingList grow />
        ) : tab === "watchlist" ? (
          <WatchlistPanel bare isDark={isDark} onOpen={onOpen} />
        ) : tab === "kols" ? (
          <KolList isDark={isDark} count={50} />
        ) : (
          renderMajors(null)
        )}
      </div>
    </div>
  );
}

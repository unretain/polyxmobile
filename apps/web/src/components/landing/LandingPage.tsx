"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { ChevronRight, Star, Users } from "lucide-react";
import { MobileHeader } from "@/components/layout/MobileHeader";
import { useThemeStore } from "@/stores/themeStore";
import { WalletOnboarding } from "@/components/wallet/WalletOnboarding";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { TrendingList } from "@/components/trending/TrendingList";
import { PolyxCoinPanel } from "@/components/landing/PolyxCoinPanel";
import { WalletBalance } from "@/components/landing/WalletBalance";
import { FeaturedCoin } from "@/components/landing/FeaturedCoin";
import { OnrampModal } from "@/components/onramp/OnrampModal";
import { createPortal } from "react-dom";

const CARD_BUY_ON = !!process.env.NEXT_PUBLIC_CROSSMINT_CLIENT_API_KEY;
import { WalletPanel, Label } from "@/components/landing/WalletPanel";
import { WatchlistPanel } from "@/components/landing/WatchlistPanel";
import { PerpsChart } from "@/components/landing/PerpsChart";
import { PerpsList } from "@/components/landing/PerpsList";
import { KolList } from "@/components/landing/KolList";
import { usePerpMarkets } from "@/lib/hyperliquid";

/**
 * The $POLYX tab (PolyxCoinPanel: "Launching soon", then the coin's chart and buy
 * box). Hidden for now; every line of it is kept. Set to true to bring it back.
 */
const SHOW_POLYX_TAB = false;
import { MiniCandlestickChart } from "@/components/charts/MiniCandlestickChart";
import { PriceTicker } from "@/components/layout/PriceTicker";
import type { OHLCV } from "@/stores/pulseStore";
import { MAJORS, type MajorQuote } from "@/lib/majors";
import { feel } from "@/lib/feel";

// Background component with theme support
function StarBackground({ isDark }: { isDark: boolean }) {
  return (
    <div className="fixed inset-0 z-0 transition-colors duration-300">
      <div className={`absolute inset-0 ${isDark ? 'bg-[#0a0a0a]' : 'bg-[#f5f5f5]'}`} />
      <div className={`absolute inset-0 star-grid ${isDark ? 'opacity-20' : 'opacity-10'}`} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Majors tab: chart on top, rows below. Hold a row (hover on desktop) to put
// its chart up top; a tap opens the coin. Data is CoinGecko's free API.
// ---------------------------------------------------------------------------

// Two decimals for anything over a dollar; significant digits below (BONK is ~$0.000002).
const fmtUsd = (p: number) =>
  p >= 1
    ? `$${p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `$${p.toPrecision(4)}`;

const HOLD_MS = 220;

function MajorsPanel({ isDark, onOpen }: { isDark: boolean; onOpen: (address: string) => void }) {
  const [selected, setSelected] = useState<string>("SOL");
  const [candles, setCandles] = useState<Record<string, OHLCV[]>>({});
  const [quotes, setQuotes] = useState<Record<string, MajorQuote>>({});
  const requested = useRef<Set<string>>(new Set());
  const hold = useRef<{ timer: ReturnType<typeof setTimeout> | null; x: number; y: number; fired: boolean }>({
    timer: null, x: 0, y: 0, fired: false,
  });

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/majors")
        .then((r) => r.json())
        .then((d: MajorQuote[]) => {
          if (alive && Array.isArray(d)) setQuotes(Object.fromEntries(d.map((q) => [q.symbol, q])));
        })
        .catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  // Candles per coin, fetched the first time it is shown and kept.
  useEffect(() => {
    if (requested.current.has(selected)) return;
    requested.current.add(selected);
    fetch(`/api/majors/${selected}/ohlc`)
      .then((r) => r.json())
      .then((d) => setCandles((c) => ({ ...c, [selected]: Array.isArray(d) ? d : [] })))
      .catch(() => setCandles((c) => ({ ...c, [selected]: [] })));
  }, [selected]);

  const clearHold = () => {
    if (hold.current.timer) clearTimeout(hold.current.timer);
    hold.current.timer = null;
  };

  const sel = MAJORS.find((m) => m.symbol === selected) ?? MAJORS[0];
  const sq = quotes[sel.symbol];
  const data = candles[sel.symbol];

  return (
    <div className={`flex-1 min-h-0 flex flex-col rounded-2xl border overflow-hidden ${isDark ? 'border-white/10 bg-white/[0.04]' : 'border-black/10 bg-white'}`}>
      <div className="shrink-0 px-4 pt-3 pb-1 flex items-baseline justify-between">
        <span className={`text-sm font-semibold ${isDark ? 'text-white/80' : 'text-black/70'}`}>{sel.symbol}</span>
        <span className="text-sm font-mono">
          {sq?.price != null ? fmtUsd(sq.price) : "…"}
          {sq?.change24h != null && (
            <span className={`ml-2 text-xs ${sq.change24h >= 0 ? 'text-up' : 'text-down'}`}>
              {sq.change24h >= 0 ? '+' : ''}{sq.change24h.toFixed(2)}%
            </span>
          )}
        </span>
      </div>
      <div className="h-44 shrink-0 px-3 pb-2">
        <MiniCandlestickChart data={data ?? []} isLoading={!data} bare />
      </div>

      <div className={`flex-1 min-h-0 overflow-y-auto overscroll-contain border-t p-1.5 pb-[calc(var(--tabbar,0px)_+_0.375rem)] ${isDark ? 'border-white/10' : 'border-black/10'}`}>
        {MAJORS.map((m) => {
          const q = quotes[m.symbol];
          const positive = (q?.change24h ?? 0) >= 0;
          const active = m.symbol === selected;
          return (
            <button
              key={m.symbol}
              onPointerEnter={(e) => { if (e.pointerType === "mouse") setSelected(m.symbol); }}
              onPointerDown={(e) => {
                if (e.pointerType === "mouse") return;
                hold.current.fired = false;
                hold.current.x = e.clientX;
                hold.current.y = e.clientY;
                clearHold();
                hold.current.timer = setTimeout(() => {
                  hold.current.fired = true;
                  setSelected(m.symbol);
                  feel("press");
                }, HOLD_MS);
              }}
              onPointerMove={(e) => {
                // Finger moved: that is a scroll, not a hold.
                if (Math.abs(e.clientX - hold.current.x) > 8 || Math.abs(e.clientY - hold.current.y) > 8) clearHold();
              }}
              onPointerUp={clearHold}
              onPointerCancel={clearHold}
              onPointerLeave={clearHold}
              onContextMenu={(e) => e.preventDefault()}
              onClick={() => {
                if (hold.current.fired) { hold.current.fired = false; return; }
                onOpen(m.address);
              }}
              style={{ WebkitTouchCallout: "none" }}
              className={`press w-full flex items-center gap-3 px-3 py-3 rounded-xl text-left select-none transition-colors ${
                active
                  ? isDark ? 'bg-white/[0.06]' : 'bg-black/[0.04]'
                  : isDark ? 'hover:bg-white/5' : 'hover:bg-black/[0.04]'
              }`}
            >
              <div className="relative h-8 w-8 shrink-0 overflow-hidden rounded-full">
                <Image src={m.logo} alt={m.symbol} fill className="object-cover" unoptimized />
              </div>
              <div className="flex-1 min-w-0 flex items-baseline">
                <span className={`font-semibold text-sm ${isDark ? 'text-white' : 'text-gray-900'}`}>{m.symbol}</span>
                <span className={`ml-2 text-xs truncate ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{m.name}</span>
              </div>
              <span className={`text-sm font-mono ${isDark ? 'text-white/80' : 'text-gray-800'}`}>
                {q?.price != null ? fmtUsd(q.price) : "…"}
              </span>
              <span className={`w-16 text-right text-xs font-mono tabular-nums ${positive ? 'text-up' : 'text-down'}`}>
                {q?.change24h != null ? `${positive ? '+' : ''}${q.change24h.toFixed(1)}%` : ""}
              </span>
              <ChevronRight className={`h-4 w-4 shrink-0 ${isDark ? 'text-white/20' : 'text-black/20'}`} />
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** iPad and up: the wallet gets its own column next to the list. */
function useIsWide() {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const on = () => setWide(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return wide;
}

export function LandingPage() {
  const { isDark } = useThemeStore();
  const router = useRouter();
  const { wallet, _hasHydrated } = useMobileWalletStore();
  const [isWalletOnboardingOpen, setIsWalletOnboardingOpen] = useState(false);
  const [buyOpen, setBuyOpen] = useState(false);
  const [tabPick, setTab] = useState<"polyx" | "trending" | "watchlist" | "majors" | "kols">(SHOW_POLYX_TAB ? "polyx" : "trending");
  const wide = useIsWide();
  const sidePanel = wide && !!wallet?.publicKey;
  // KOLs get a tab only without the side column, which already lists them.
  const tab = sidePanel && tabPick === "kols" ? "trending" : tabPick;
  const tabs = [
    ...(SHOW_POLYX_TAB ? (["polyx"] as const) : []),
    "trending", "watchlist", "majors",
    ...(sidePanel ? [] : (["kols"] as const)),
  ] as const;
  // Perps (Hyperliquid) only exist in the wide layout; nothing is fetched on phones.
  const perpMarkets = usePerpMarkets(sidePanel);
  const [perpCoin, setPerpCoin] = useState("BTC");
  const perpMarket = perpMarkets?.find((m) => m.coin === perpCoin) ?? null;

  // Auto-show wallet onboarding on first load if no wallet (after hydration)
  useEffect(() => {
    if (_hasHydrated && !wallet) {
      setIsWalletOnboardingOpen(true);
    }
  }, [wallet, _hasHydrated]);

  const openToken = (address: string) => {
    if (!wallet) {
      setIsWalletOnboardingOpen(true);
      return;
    }
    router.push(`/token/${address}?source=pulse`);
  };

  // Trending on a phone: the whole page scrolls (featured coin scrolls away) and the
  // list is as tall as its rows, instead of a short box squeezed under the header.
  const pageScroll = tab === "trending" && !sidePanel;

  return (
    <div className={`h-[100dvh] flex flex-col overflow-hidden transition-colors duration-300 ${isDark ? 'text-white' : 'text-black'}`}>
      <StarBackground isDark={isDark} />
      <MobileHeader />

      {/* One screen tall. The scroll area starts BELOW the fixed header (margin, not
          padding), so rows never slide up under the logo and settings. */}
      <main className="relative flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col mt-[calc(var(--sat)_+_4rem)] pt-4 md:pt-8 pb-4 px-4 md:px-8" style={pageScroll ? { paddingBottom: "calc(var(--tabbar, 0px) + 12px)" } : wallet?.publicKey ? { paddingBottom: "calc(var(--sab) + 12px)" } : undefined}>
        <div className={`${sidePanel ? "max-w-6xl gap-4 flex-row" : "max-w-3xl flex-col"} w-full mx-auto flex-1 ${pageScroll ? "" : "min-h-0"} flex`}>
        <section className={`flex-1 min-w-0 ${pageScroll ? "" : "min-h-0"} flex flex-col`}>
          {/* Balance + Deposit on top, tabs under them. Without a wallet (or with the
              side panel) the wordmark/tabs share one line as before. */}
          {!sidePanel && wallet?.publicKey && (
            <div className="mb-4 px-1 flex items-center justify-between gap-3">
              <WalletBalance address={wallet.publicKey} isDark={isDark} />
              {CARD_BUY_ON ? (
                <button
                  onClick={() => setBuyOpen(true)}
                  className={`shrink-0 px-6 py-3 rounded-full text-[15px] font-semibold transition-transform active:scale-95 ${
                    `border backdrop-blur-2xl ${isDark ? "bg-white/[0.09] border-white/[0.16] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.28),inset_0_-1px_0_rgba(255,255,255,0.05),inset_0_0_20px_rgba(255,255,255,0.06),0_10px_30px_rgba(0,0,0,0.45)]" : "bg-white/60 border-white/80 text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.95),inset_0_0_20px_rgba(255,255,255,0.5),0_10px_30px_rgba(0,0,0,0.12)]"}`
                  }`}
                >
                  Deposit
                </button>
              ) : (
                <Link
                  href="/wallet?panel=deposit"
                  className={`shrink-0 px-6 py-3 rounded-full text-[15px] font-semibold transition-transform active:scale-95 ${
                    `border backdrop-blur-2xl ${isDark ? "bg-white/[0.09] border-white/[0.16] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.28),inset_0_-1px_0_rgba(255,255,255,0.05),inset_0_0_20px_rgba(255,255,255,0.06),0_10px_30px_rgba(0,0,0,0.45)]" : "bg-white/60 border-white/80 text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.95),inset_0_0_20px_rgba(255,255,255,0.5),0_10px_30px_rgba(0,0,0,0.12)]"}`
                  }`}
                >
                  Deposit
                </Link>
              )}
            </div>
          )}
          <FeaturedCoin
            isDark={isDark}
            onNeedWallet={() => {
              if (wallet) return false;
              setIsWalletOnboardingOpen(true);
              return true;
            }}
          />
          <div className={`mb-4 px-1 flex items-center gap-3 ${sidePanel || wallet?.publicKey ? "justify-start" : "justify-between"}`}>
            {sidePanel || wallet?.publicKey ? null : (
              <h1 className="text-2xl md:text-3xl font-bold tracking-tight">
                <span className={isDark ? 'text-white' : 'text-black'}>[poly</span>
                <span className="text-[#D4785A]">x</span>
                <span className={isDark ? 'text-white' : 'text-black'}>]</span>
              </h1>
            )}
            <div className={`${wallet?.publicKey && !sidePanel ? "flex-1" : "shrink-0"} flex items-center p-0.5 rounded-xl border ${
              isDark ? 'bg-white/5 border-white/10' : 'bg-black/5 border-black/10'
            }`}>
              {tabs.map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={`${wallet?.publicKey && !sidePanel ? "flex-1 flex justify-center" : ""} px-3 py-1.5 rounded-[10px] text-xs font-medium transition-colors ${
                    tab === t
                      ? 'bg-[#D4785A] text-white'
                      : isDark ? 'text-white/50 hover:text-white/80' : 'text-black/50 hover:text-black/80'
                  }`}
                >
                  {t === "polyx" ? "$POLYX" : t === "trending" ? "Trending" : t === "watchlist" ? (
                    <>
                      <Star aria-label="Watchlist" className={`h-3.5 w-3.5 sm:hidden ${tab === t ? "fill-[#D4785A]" : ""}`} />
                      <span className="hidden sm:inline">Watchlist</span>
                    </>
                  ) : t === "kols" ? (
                    <>
                      <Users aria-label="KOLs" className="h-3.5 w-3.5 sm:hidden" />
                      <span className="hidden sm:inline">KOLs</span>
                    </>
                  ) : "Majors"}
                </button>
              ))}
            </div>
          </div>

          <div className={`${sidePanel ? "flex-[1_1_0]" : "flex-1"} flex flex-col ${tab !== "polyx" && !pageScroll ? "min-h-0" : ""}`}>
            {tab === "polyx" ? (
              <PolyxCoinPanel isDark={isDark} />
            ) : tab === "trending" ? (
              <TrendingList fill grow={pageScroll} />
            ) : tab === "watchlist" ? (
              <WatchlistPanel isDark={isDark} onOpen={openToken} />
            ) : tab === "kols" ? (
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-[var(--tabbar,0px)]">
                <KolList isDark={isDark} count={50} />
              </div>
            ) : (
              <MajorsPanel isDark={isDark} onOpen={openToken} />
            )}
          </div>

          {sidePanel && (
            <div className="mt-4 flex-[1.15_1_0] min-h-[300px] flex flex-col">
              <Label isDark={isDark}>Perps</Label>
              <PerpsChart market={perpMarket} isDark={isDark} />
            </div>
          )}

          {/* New users: one quiet entry point */}
          {_hasHydrated && !wallet && (
            <button
              onClick={() => setIsWalletOnboardingOpen(true)}
              className="mt-4 shrink-0 w-full py-3 rounded-xl text-sm font-semibold bg-[#D4785A] text-white hover:bg-[#DE8A6E] transition-colors"
            >
              Create a wallet to start trading
            </button>
          )}
        </section>

        {sidePanel && (
          <WalletPanel address={wallet!.publicKey} isDark={isDark}>
            <div>
              <Label isDark={isDark}>Perps</Label>
              <PerpsList markets={perpMarkets} selected={perpCoin} onSelect={setPerpCoin} isDark={isDark} />
            </div>
            <KolList isDark={isDark} />
          </WalletPanel>
        )}
        </div>
      </main>

      {/* Footer: one row. Ticker takes the slack and scrolls; links stay pinned right.
          With a wallet the tab bar takes the bottom of the screen instead. */}
      <footer className={`relative z-10 border-t px-4 md:px-8 ${wallet?.publicKey ? "hidden" : ""} ${isDark ? 'border-white/5' : 'border-black/10'}`}>
        <div className={`${sidePanel ? "max-w-6xl" : "max-w-3xl"} mx-auto h-11 flex items-center gap-4 text-xs ${isDark ? 'text-white/40' : 'text-black/40'}`}>
          <a
            href="https://x.com/solana"
            target="_blank"
            rel="noopener noreferrer"
            className={`hidden sm:flex items-center gap-1.5 shrink-0 transition-colors ${isDark ? 'hover:text-white/60' : 'hover:text-black/60'}`}
          >
            <span>Backed by</span>
            <Image src="/solana-logo.png" alt="Solana" width={14} height={14} className="rounded-sm" />
            <span className={isDark ? 'text-white/60' : 'text-black/60'}>Solana</span>
          </a>
          <div className="flex-1 min-w-0">
            <PriceTicker isDark={isDark} />
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <a href="/privacy" className={`transition-colors ${isDark ? 'hover:text-white' : 'hover:text-black'}`}>Privacy</a>
            <a href="/tos" className={`transition-colors ${isDark ? 'hover:text-white' : 'hover:text-black'}`}>Terms</a>
          </div>
        </div>
      </footer>

      {buyOpen && typeof document !== "undefined" &&
        createPortal(<OnrampModal isOpen onClose={() => setBuyOpen(false)} />, document.body)}

      <WalletOnboarding
        isOpen={isWalletOnboardingOpen}
        onClose={() => setIsWalletOnboardingOpen(false)}
      />
    </div>
  );
}

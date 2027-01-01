"use client";

import { useEffect, useCallback, useRef, useState, useMemo } from "react";
import Image from "next/image";
import { FiltersPanel } from "@/components/pulse/FiltersPanel";
import { WalletTracker } from "@/components/pulse/WalletTracker";
import { SocialIcons } from "@/components/pulse/TweetHover";
import { PulseFilters, DEFAULT_FILTERS, loadFilters, saveFilters, applyFilter, activeCount, toQuery } from "@/lib/pulseFilters";
import { instantBuy, useInstantBuyAmounts } from "@/lib/instantBuy";
import { imgSrc } from "@/lib/imgSrc";
import { useToast } from "@/components/ui/Toast";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { RefreshCw, Search, SlidersHorizontal, Zap, Check, Loader2, Pause } from "lucide-react";
import { usePulsePauseStore, useColumnPaused, PulseColumnContext, type PulseColumnKey } from "@/stores/pulsePauseStore";
import { useThemeStore } from "@/stores/themeStore";
import { formatNumber, formatPercent, shortenAddress, cn } from "@/lib/utils";
import { usePulseStore, mapTokenData, type PulseToken } from "@/stores/pulseStore";
import { polyxTax, polyxTaxTitle, bpsPct } from "@/lib/polyxTax";
import { useKolBuys, type KolBuy } from "@/lib/useKolBuys";
import { KolBubbles } from "@/components/pulse/KolBubbles";
import { UnderlineTabs } from "@/components/ui/UnderlineTabs";

const TAB_KEY = "polyx-pulse-tab";
const PULSE_TABS: { id: PulseColumnKey; label: string }[] = [
  { id: "new", label: "New" },
  { id: "final", label: "Final stretch" },
  { id: "migrated", label: "Migrated" },
];

// Pump.fun tokens have 1 billion supply
const PUMP_FUN_SUPPLY = 1_000_000_000;

// Format market cap for display
function formatMC(value: number): string {
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(0)}`;
}

// Time ago helper
function timeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

// Bonding curve progress (0-100%).
// Prefer the backend's curve-based progress (% of the curve's tokens actually
// sold, price-independent). Only fall back to a market-cap estimate for legacy
// data that predates the progress field.
function getBondingProgress(token: PulseToken): number {
  if (typeof token.progress === "number") return Math.min(100, Math.max(0, token.progress));
  // Fallback: fixed curve migration cap ≈ 410.9 SOL. Without a SOL price here we
  // approximate against ~$31k (SOL ~$76); real value comes from the backend.
  const graduationMC = token.migrationMc || 31000;
  return Math.min(100, (token.marketCap / graduationMC) * 100);
}

/** Glass pill holding a column's instant-buy amount: bolt, number, SOL. */
function AmountChip({ value, onChange, label, isDark }: { value?: number; onChange?: (v: number) => void; label: string; isDark: boolean }) {
  return (
    <label
      className={cn(
        "flex shrink-0 items-center gap-1 h-8 pl-2.5 pr-3 rounded-full transition-colors",
        isDark ? "bg-white/[0.07] focus-within:bg-white/[0.11]" : "bg-black/[0.05] focus-within:bg-black/[0.08]"
      )}
    >
      <Zap className="h-3.5 w-3.5 shrink-0 fill-[#D4785A] text-[#D4785A]" />
      <input
        type="number"
        inputMode="decimal"
        min={0}
        step={0.01}
        value={value ?? ""}
        onChange={(e) => onChange?.(e.target.value === "" ? 0 : Number(e.target.value))}
        aria-label={`Instant buy amount for ${label}`}
        className={cn("w-9 bg-transparent text-[13px] font-semibold tabular-nums outline-none border-0 p-0", isDark ? "text-white" : "text-gray-900")}
      />
      <span className={`text-xs ${isDark ? "text-white/40" : "text-black/40"}`}>SOL</span>
    </label>
  );
}

interface TokenRowProps {
  token: PulseToken;
  showProgress?: boolean;
  isDark: boolean;
  /** SOL to spend on the bolt; set per column. */
  buyAmount?: number;
  /** KOLs who bought this coin, newest first (absent when KOL bubbles are off). */
  kols?: KolBuy[];
}

/** One coin: logo, ticker and name, age and socials; market cap and move; the bolt. */
function TokenRow({ token, showProgress = false, isDark, buyAmount = 0, kols }: TokenRowProps) {
  const progress = getBondingProgress(token);
  const tax = polyxTax(token);
  const isPositive = token.priceChange24h >= 0;
  const [buying, setBuying] = useState(false);
  const [buyState, setBuyState] = useState<"idle" | "ok" | "err">("idle");
  const { showToast } = useToast();
  const muted = isDark ? "text-white/45" : "text-black/45";

  const doBuy = async (e: React.MouseEvent) => {
    // The row is a <Link>; without this the tap opens the coin.
    e.preventDefault();
    e.stopPropagation();
    if (buying) return;
    if (!(buyAmount > 0)) {
      showToast("Set an instant-buy amount first", "error");
      return;
    }
    setBuying(true);
    setBuyState("idle");
    const priceSol = token.marketCapSol && token.marketCap && token.price
      ? token.price * token.marketCapSol / token.marketCap
      : 0;
    const res = await instantBuy({
      mint: token.address,
      symbol: token.symbol,
      solAmount: buyAmount,
      image: token.logoUri,
      priceSol,
      capUsd: token.marketCap,
      isGraduated: token.complete === true,
    });
    setBuying(false);
    setBuyState(res.ok ? "ok" : "err");
    showToast(
      res.ok ? `Bought ${buyAmount} SOL of ${token.symbol}` : res.error || "Buy failed",
      res.ok ? "success" : "error"
    );
    setTimeout(() => setBuyState("idle"), 2500);
  };

  return (
    <Link
      href={`/token/${token.address}?source=pulse`}
      className={cn("press flex items-center gap-3 rounded-2xl px-2 py-2.5 transition-colors", isDark ? "hover:bg-white/[0.04]" : "hover:bg-black/[0.03]")}
    >
      <div className={`relative h-11 w-11 shrink-0 overflow-hidden rounded-full ${isDark ? "bg-white/[0.08]" : "bg-black/[0.06]"}`}>
        {/* Letter underneath; a broken logo hides itself and reveals it. */}
        <div className={`flex h-full w-full items-center justify-center text-sm font-bold ${isDark ? "text-white/40" : "text-black/40"}`}>
          {token.symbol?.charAt(0) ?? "?"}
        </div>
        {token.logoUri && (
          <Image src={imgSrc(token.logoUri)!} alt="" fill className="object-cover relative z-10" unoptimized onError={(e) => { e.currentTarget.style.display = "none"; }} />
        )}
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`text-[15px] font-semibold truncate ${isDark ? "text-white" : "text-gray-900"}`}>{token.symbol}</span>
          {token.source === "mayhem" && (
            <span className={cn("shrink-0 px-1.5 rounded-full text-[10px] font-medium", isDark ? "text-white/60 bg-white/10" : "text-black/60 bg-black/10")}>mayhem</span>
          )}
          {tax && (
            <span title={polyxTaxTitle(tax)} className={cn("shrink-0 px-1.5 rounded-full text-[10px] font-medium tabular-nums", isDark ? "text-white/60 bg-white/10" : "text-black/60 bg-black/10")}>
              {bpsPct(tax.totalBps)} tax
            </span>
          )}
          <span className={`text-[13px] truncate ${muted}`}>{token.name}</span>
        </div>
        <div className={`mt-0.5 flex items-center gap-2 text-[13px] tabular-nums whitespace-nowrap overflow-hidden ${muted}`}>
          <span>{timeAgo(token.createdAt)}</span>
          {showProgress && <span>{progress.toFixed(0)}%</span>}
          <SocialIcons twitter={token.twitter} telegram={token.telegram} website={token.website} isDark={isDark} />
        </div>
        {kols && kols.length > 0 && (
          <div className={`mt-1 flex text-[11px] ${muted}`}>
            <KolBubbles buys={kols} isDark={isDark} />
          </div>
        )}
      </div>

      <div className="shrink-0 text-right">
        <div className={`text-[15px] font-semibold tabular-nums ${isDark ? "text-white" : "text-gray-900"}`}>{formatMC(token.marketCap)}</div>
        <div className={cn("text-[13px] tabular-nums", isPositive ? "text-up" : "text-down")}>{formatPercent(token.priceChange24h)}</div>
      </div>

      <button
        onClick={doBuy}
        disabled={buying}
        aria-label={buyAmount > 0 ? `Buy ${buyAmount} SOL of ${token.symbol}` : "Set an instant-buy amount"}
        className={cn(
          "press shrink-0 flex items-center justify-center gap-1 h-9 min-w-[60px] px-3 rounded-full text-[13px] font-semibold tabular-nums transition-colors",
          isDark ? "bg-white/[0.08] active:bg-white/[0.14]" : "bg-black/[0.05] active:bg-black/[0.09]",
          buyState === "ok" ? "text-up" : buyState === "err" ? "text-down" : isDark ? "text-white" : "text-gray-900"
        )}
      >
        {buying ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
          : buyState === "ok" ? <Check className="h-3.5 w-3.5" />
          : <Zap className="h-3.5 w-3.5 fill-[#D4785A] text-[#D4785A]" />}
        {!buying && buyState === "idle" && buyAmount > 0 && <span>{buyAmount}</span>}
      </button>
    </Link>
  );
}

interface TokenColumnProps {
  title: string;
  tokens: PulseToken[];
  emptyMessage: string;
  showProgress?: boolean;
  isDark: boolean;
  buyAmount?: number;
  onBuyAmountChange?: (v: number) => void;
  colKey: PulseColumnKey;
  /** Phones show one list at a time (the tabs pick it); wide screens show all three. */
  active: boolean;
  /** KOL buys by mint; absent when this column's KOL bubbles are off. */
  kolBuys?: Record<string, KolBuy[]>;
  /** Scrolled near the bottom: load older rows (infinite list). */
  onEndReached?: () => void;
  loadingMore?: boolean;
}

function TokenColumn({ title, tokens, emptyMessage, showProgress, isDark, buyAmount, onBuyAmountChange, colKey, active, kolBuys, onEndReached, loadingMore }: TokenColumnProps) {
  const setHovered = usePulsePauseStore((s) => s.setHovered);
  const paused = useColumnPaused(colKey);

  // This column's rows hold still while it's paused. Updates keep arriving in the
  // store, only what THIS column renders is frozen, and the other two keep running.
  const frozenRef = useRef<PulseToken[] | null>(null);
  // Order and membership hold; each row's numbers (market cap, %) stay live.
  const shown = useMemo(() => {
    if (paused && frozenRef.current) {
      const live = new Map(tokens.map((t) => [t.address, t]));
      return frozenRef.current.map((t) => live.get(t.address) ?? t);
    }
    frozenRef.current = tokens;
    return tokens;
  }, [paused, tokens]);

  return (
    <PulseColumnContext.Provider value={colKey}>
    <div className={`${active ? "flex" : "hidden"} md:flex flex-col min-h-0 h-full`}>
      {/* Wide screens: the column's own title and amount. Phones use the tabs row. */}
      <div className="hidden md:flex items-center gap-3 px-2 pb-2">
        <h3 className={`flex-1 min-w-0 text-[17px] font-semibold ${isDark ? "text-white" : "text-black"}`}>
          {title}
          {paused && <Pause className="ml-2 inline h-3 w-3 fill-[#D4785A] text-[#D4785A] align-baseline" aria-label="Paused" />}
        </h3>
        <AmountChip value={buyAmount} onChange={onBuyAmountChange} label={title} isDark={isDark} />
      </div>

      {/* Hovering here freezes THIS column only, the other two keep streaming. */}
      <div
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain no-scrollbar -mx-2 md:mx-0"
        // A real mouse only: a tap on a phone fires mouseenter with no leave, which
        // left the column paused, and its numbers stale, until you tapped elsewhere.
        onPointerEnter={(e) => { if (e.pointerType === "mouse") setHovered(colKey); }}
        onPointerLeave={(e) => { if (e.pointerType === "mouse") setHovered(null); }}
        onScroll={onEndReached ? (e) => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 400) onEndReached();
        } : undefined}
      >
        {shown.length === 0 ? (
          <div className={`flex items-center justify-center h-32 text-[13px] ${isDark ? "text-white/40" : "text-black/40"}`}>{emptyMessage}</div>
        ) : (
          shown.map((token) => (
            <TokenRow
              key={token.address}
              token={token}
              showProgress={showProgress}
              isDark={isDark}
              buyAmount={buyAmount}
              kols={kolBuys?.[token.address]}
            />
          ))
        )}
        {loadingMore && (
          <div className="flex justify-center py-3">
            <Loader2 className={`h-4 w-4 animate-spin ${isDark ? "text-white/40" : "text-black/40"}`} />
          </div>
        )}
      </div>
    </div>
    </PulseColumnContext.Provider>
  );
}

export default function PulsePage() {
  const router = useRouter();
  const { isDark } = useThemeStore();
  const {
    newPairs,
    graduatingPairs,
    graduatedPairs,
    isLoading,
    error,
    isRealtime,
    fetchAllPairs,
    connectRealtime,
    disconnectRealtime,
  } = usePulseStore();

  const refreshIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const [isFiltersOpen, setIsFiltersOpen] = useState(false);
  // Start empty and hydrate from localStorage after mount, reading storage during
  // render would mismatch the server-rendered markup.
  const [filters, setFilters] = useState<PulseFilters>(DEFAULT_FILTERS);
  // Source toggle: everything on pump.fun, or only coins launched through Polyx
  // (/launch tags the mint in the feed, which serves them as source:"polyx").
  const [sourceFilter, setSourceFilter] = useState<"all" | "polyx">("all");
  const { amounts: buyAmounts, set: setBuyAmount } = useInstantBuyAmounts();
  useEffect(() => { setFilters(loadFilters()); }, []);
  // Phones show one list at a time; the last one picked comes back.
  const [tab, setTab] = useState<PulseColumnKey>("new");
  useEffect(() => {
    const t = localStorage.getItem(TAB_KEY);
    if (t === "new" || t === "final" || t === "migrated") setTab(t);
  }, []);
  const pickTab = (t: PulseColumnKey) => { setTab(t); localStorage.setItem(TAB_KEY, t); };

  // ---- New Pairs, infinite ----
  // The socket only carries the newest ~60-80 coins. Scrolling to the bottom pages
  // older ones from the API (before = oldest createdAt we hold). Coins that fall out
  // of the live snapshot are always kept, so nothing disappears from the list.
  const [olderNew, setOlderNew] = useState<PulseToken[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderBusy = useRef(false);
  const olderDone = useRef(false);
  // Pages fetched only to fill a short list (not by scrolling); capped so a filter
  // almost nothing passes can't page through all of history on its own.
  const autoPages = useRef(0);
  const prevNewRef = useRef<PulseToken[]>([]);
  const newFilterKey = JSON.stringify(filters.new);
  useEffect(() => { setOlderNew([]); olderDone.current = false; autoPages.current = 0; }, [newFilterKey, sourceFilter]);
  useEffect(() => {
    const prev = prevNewRef.current;
    prevNewRef.current = newPairs;
    // Every coin the live feed rolls off stays in the list (newest first), so New only
    // ever grows; scrolling pages in older ones below.
    if (!prev.length) return;
    const live = new Set(newPairs.map((t) => t.address));
    const dropped = prev.filter((t) => !live.has(t.address));
    if (dropped.length) setOlderNew((o) => { const have = new Set(o.map((t) => t.address)); return [...dropped.filter((t) => !have.has(t.address)), ...o].slice(0, 3000); });
  }, [newPairs]); // eslint-disable-line react-hooks/exhaustive-deps
  const allNew = useMemo(() => {
    const live = new Set(newPairs.map((t) => t.address));
    return [...newPairs, ...olderNew.filter((t) => !live.has(t.address))].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }, [newPairs, olderNew]);
  const loadOlderNew = useCallback(async (auto = false) => {
    if (olderBusy.current || olderDone.current) return;
    if (auto && autoPages.current >= 12) return;
    olderBusy.current = true;
    setLoadingOlder(true);
    try {
      // Nothing live yet (socket still connecting, or the feed just restarted): page
      // from now, so New fills from the database instead of waiting on the socket.
      // Polyx coins are pinned into New whatever their age (BILLY is days old), so
      // they can't set the cursor or paging would jump straight past today.
      let oldest = Math.min(...[...newPairs, ...olderNew].filter((t) => t.source !== "polyx").map((t) => t.createdAt || Infinity));
      if (!Number.isFinite(oldest)) oldest = Date.now();
      const got: PulseToken[] = [];
      // Most launches are Mayhem (hidden by default), so a page can come back with
      // little to show: keep paging until a screenful passes the filter. Each page
      // shows as soon as it lands, so the list grows instead of waiting on all four.
      for (let i = 0; i < 4 && Number.isFinite(oldest); i++) {
        if (auto) autoPages.current++;
        const r = await fetch(`/api/pulse/new-pairs?limit=200&before=${oldest}${toQuery(filters.new)}`);
        const rows: PulseToken[] = ((await r.json())?.data || []).map(mapTokenData);
        if (!rows.length) { olderDone.current = true; break; }
        got.push(...rows);
        setOlderNew((o) => { const have = new Set(o.map((t) => t.address)); return [...o, ...rows.filter((t) => !have.has(t.address))]; });
        oldest = Math.min(...rows.map((t) => t.createdAt || Infinity));
        if (applyFilter(sourceFilter === "all" ? got : got.filter((t) => t.source === sourceFilter), filters.new).length >= 20) break;
      }
    } catch { /* try again on the next scroll */ }
    finally { olderBusy.current = false; setLoadingOlder(false); }
  }, [newPairs, olderNew, filters.new, sourceFilter]);
  const applyFilters = (f: PulseFilters) => { setFilters(f); saveFilters(f); };
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchValue, setSearchValue] = useState("");
  const [searchHistory, setSearchHistory] = useState<PulseToken[]>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [isSearchingCA, setIsSearchingCA] = useState(false);
  const [caSearchResult, setCaSearchResult] = useState<PulseToken | null>(null);
  const [caSearchError, setCaSearchError] = useState<string | null>(null);

  // API calls go through Next.js proxy routes (protects internal API key)

  // Load search history from localStorage on mount
  useEffect(() => {
    const saved = localStorage.getItem("pulse-search-history");
    if (saved) {
      try {
        setSearchHistory(JSON.parse(saved));
      } catch {}
    }
  }, []);

  // Validate Solana address (base58, 32-44 chars)
  const isValidSolanaAddress = (address: string): boolean => {
    const base58Regex = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    return base58Regex.test(address);
  };

  // Open search modal
  const openSearch = () => {
    setIsSearchOpen(true);
    setTimeout(() => searchInputRef.current?.focus(), 100);
  };

  // Close search modal
  const closeSearch = () => {
    setIsSearchOpen(false);
    setSearchValue("");
    setCaSearchResult(null);
    setCaSearchError(null);
  };

  // Fetch token by CA from API if not found locally
  const fetchTokenByCA = useCallback(async (address: string) => {
    if (!isValidSolanaAddress(address)) return;

    setIsSearchingCA(true);
    setCaSearchError(null);
    setCaSearchResult(null);

    try {
      const response = await fetch(`/api/pulse/token/${address}`);
      if (response.ok) {
        const data = await response.json();
        setCaSearchResult(data);
      } else if (response.status === 404) {
        setCaSearchError("Token not found on pump.fun");
      } else {
        setCaSearchError("Failed to fetch token");
      }
    } catch (err) {
      setCaSearchError("Network error");
    } finally {
      setIsSearchingCA(false);
    }
  }, []);

  // Handle keyboard shortcut (Esc to close)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isSearchOpen) {
        closeSearch();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isSearchOpen]);

  // Filter tokens based on search - search by name, symbol, or address
  const filteredTokens = useMemo(() => {
    const allTokens = [...newPairs, ...graduatingPairs, ...graduatedPairs];

    // If no search, show nothing (history will show instead)
    if (!searchValue.trim()) return [];

    const query = searchValue.toLowerCase().trim();

    // If it looks like an address, filter by address
    if (query.length > 20) {
      return allTokens.filter(t => t.address.toLowerCase().includes(query));
    }

    // Otherwise filter by name or symbol
    return allTokens.filter(t =>
      t.symbol.toLowerCase().includes(query) ||
      t.name.toLowerCase().includes(query)
    ).slice(0, 20);
  }, [searchValue, newPairs, graduatingPairs, graduatedPairs]);

  // When user enters a valid CA and no local results, fetch from API
  useEffect(() => {
    const query = searchValue.trim();
    if (isValidSolanaAddress(query) && filteredTokens.length === 0) {
      // Debounce the API call
      const timeout = setTimeout(() => {
        fetchTokenByCA(query);
      }, 300);
      return () => clearTimeout(timeout);
    } else {
      setCaSearchResult(null);
      setCaSearchError(null);
    }
  }, [searchValue, filteredTokens.length, fetchTokenByCA]);

  // Add token to search history
  const addToHistory = (token: PulseToken) => {
    const newHistory = [token, ...searchHistory.filter(t => t.address !== token.address)].slice(0, 10);
    setSearchHistory(newHistory);
    localStorage.setItem("pulse-search-history", JSON.stringify(newHistory));
  };

  // Navigate to token
  const goToToken = (address: string, token?: PulseToken) => {
    // Add to history if we have the token data
    if (token) {
      addToHistory(token);
    }
    closeSearch();
    router.push(`/token/${address}?source=pulse`);
  };

  // Clear search history
  const clearHistory = () => {
    setSearchHistory([]);
    localStorage.removeItem("pulse-search-history");
  };

  // Connect to the live WebSocket stream on mount (it does the initial fetch and
  // then receives pushed snapshots ~1x/sec, no client polling needed).
  useEffect(() => {
    connectRealtime();
    return () => {
      disconnectRealtime();
    };
  }, [connectRealtime, disconnectRealtime]);

  // The socket replaces these lists every second, so filtering has to happen here on
  // each render rather than once at fetch time.
  const bySource = (list: PulseToken[]) =>
    sourceFilter === "all" ? list : list.filter((t) => t.source === sourceFilter);
  const liveNew = applyFilter(bySource(allNew), filters.new);
  // A short column cannot be scrolled, so it would never ask for more: fill it.
  // Keeps going (after each load finishes) until there's a screenful or history runs out.
  const newShort = liveNew.length < 25;
  useEffect(() => { if (newShort && !loadingOlder) loadOlderNew(true); }, [newShort, loadingOlder]); // eslint-disable-line react-hooks/exhaustive-deps
  const liveFinal = applyFilter(bySource(graduatingPairs), filters.final);
  const liveMigrated = applyFilter(bySource(graduatedPairs), filters.migrated);
  const filterCount = activeCount(filters.new) + activeCount(filters.final) + activeCount(filters.migrated);

  // Each column freezes itself while you point at it, see TokenColumn.
  const shownNew = liveNew, shownFinal = liveFinal, shownMigrated = liveMigrated;
  const kolBuys = useKolBuys(filters.new.kols || filters.final.kols || filters.migrated.kols);
  const totalTokens = shownNew.length + shownFinal.length + shownMigrated.length;

  return (
    <div className="h-full flex flex-col">
      {/* Title, then the controls as round glass buttons */}
      <div className="flex items-center justify-between gap-3 shrink-0 px-1 pt-1">
        <h1 className={`text-[32px] font-bold leading-tight tracking-tight ${isDark ? "text-white" : "text-gray-900"}`}>Pulse</h1>
        <div className="flex items-center gap-2">
          {/* Source: all pump.fun coins, or only coins launched through Polyx */}
          <div className={`flex items-center p-1 rounded-full ${isDark ? "bg-white/[0.07]" : "bg-black/[0.05]"}`}>
            {(["all", "polyx"] as const).map((src) => (
              <button
                key={src}
                onClick={() => setSourceFilter(src)}
                className={`h-8 px-3 rounded-full text-[13px] font-semibold transition-colors ${
                  sourceFilter === src ? "bg-[#D4785A] text-white" : isDark ? "text-white/50" : "text-black/50"
                }`}
              >
                {src === "all" ? "All" : "Polyx"}
              </button>
            ))}
          </div>
          <WalletTracker isDark={isDark} />
          <button onClick={() => setIsFiltersOpen(true)} aria-label="Filters" className={`press relative flex h-10 w-10 items-center justify-center rounded-full ${isDark ? "bg-white/[0.07] text-white" : "bg-black/[0.05] text-black"}`}>
            <SlidersHorizontal className="h-[18px] w-[18px]" />
            {filterCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-[#D4785A] text-white text-[10px] font-semibold tabular-nums flex items-center justify-center">{filterCount}</span>
            )}
          </button>
          <button onClick={openSearch} aria-label="Search" className={`press flex h-10 w-10 items-center justify-center rounded-full ${isDark ? "bg-white/[0.07] text-white" : "bg-black/[0.05] text-black"}`}>
            <Search className="h-[18px] w-[18px]" />
          </button>
        </div>
      </div>

      {error && (
        <div className="mt-3 rounded-2xl bg-down/10 px-4 py-3 text-sm text-down shrink-0">{error}</div>
      )}

      {/* Phones: one list at a time, picked here; its instant-buy amount beside it */}
      <div className="md:hidden mt-4 flex items-center gap-3 shrink-0">
        <UnderlineTabs items={PULSE_TABS} value={tab} onChange={pickTab} isDark={isDark} className="flex-1 min-w-0" />
        <AmountChip
          value={buyAmounts[tab]}
          onChange={(v) => setBuyAmount(tab, v)}
          label={PULSE_TABS.find((t) => t.id === tab)?.label || ""}
          isDark={isDark}
        />
      </div>

      {/* Wide screens: three columns side by side, no frames */}
      <div className="mt-3 md:mt-6 flex-1 grid grid-cols-1 md:grid-cols-3 gap-6 min-h-0">
        <TokenColumn
          title="New"
          tokens={shownNew}
          emptyMessage="Waiting for new coins"
          isDark={isDark}
          buyAmount={buyAmounts.new}
          onBuyAmountChange={(v) => setBuyAmount("new", v)}
          colKey="new"
          active={tab === "new"}
          kolBuys={filters.new.kols ? kolBuys : undefined}
          onEndReached={() => loadOlderNew()}
          loadingMore={loadingOlder}
        />
        <TokenColumn
          title="Final stretch"
          tokens={shownFinal}
          emptyMessage="Nothing close to graduating"
          showProgress
          isDark={isDark}
          buyAmount={buyAmounts.final}
          onBuyAmountChange={(v) => setBuyAmount("final", v)}
          colKey="final"
          active={tab === "final"}
          kolBuys={filters.final.kols ? kolBuys : undefined}
        />
        <TokenColumn
          title="Migrated"
          tokens={shownMigrated}
          emptyMessage="No migrated coins yet"
          isDark={isDark}
          buyAmount={buyAmounts.migrated}
          onBuyAmountChange={(v) => setBuyAmount("migrated", v)}
          colKey="migrated"
          active={tab === "migrated"}
          kolBuys={filters.migrated.kols ? kolBuys : undefined}
        />
      </div>

      {/* Filters */}
      {isFiltersOpen && (
        <FiltersPanel
          filters={filters}
          onChange={applyFilters}
          onClose={() => setIsFiltersOpen(false)}
          isDark={isDark}
        />
      )}

      {/* Search Modal */}
      {isSearchOpen && (
        <div className="fixed inset-0 z-50 flex items-start justify-center pt-[10vh]">
          {/* Backdrop */}
          <div
            className={`absolute inset-0 backdrop-blur-sm ${isDark ? 'bg-black/60' : 'bg-black/40'}`}
            onClick={closeSearch}
          />

          {/* Modal */}
          <div className={`relative w-full max-w-2xl mx-4 rounded-3xl overflow-hidden shadow-2xl ${
            isDark ? 'bg-[#111]' : 'bg-white'
          }`}>
            {/* Search Header */}
            <div className="flex items-center gap-3 p-4">
              <Search className={`h-5 w-5 ${isDark ? 'text-white/40' : 'text-gray-400'}`} />
              <input
                ref={searchInputRef}
                type="text"
                value={searchValue}
                onChange={(e) => setSearchValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    if (filteredTokens.length > 0) {
                      goToToken(filteredTokens[0].address, filteredTokens[0]);
                    } else if (caSearchResult) {
                      goToToken(caSearchResult.address, caSearchResult);
                    } else if (isValidSolanaAddress(searchValue.trim())) {
                      goToToken(searchValue.trim());
                    }
                  }
                }}
                placeholder="Search by name, ticker, or CA..."
                className={`flex-1 bg-transparent text-lg outline-none ${
                  isDark ? 'text-white placeholder-white/40' : 'text-gray-900 placeholder-gray-400'
                }`}
                autoFocus
              />
              <kbd className={`hidden [@media(hover:hover)_and_(pointer:fine)]:inline-block px-2 py-1 rounded text-xs border ${
                isDark ? 'bg-white/10 text-white/50 border-white/10' : 'bg-gray-100 text-gray-500 border-gray-200'
              }`}>
                Esc
              </kbd>
            </div>

            {/* Results */}
            <div className="max-h-[60vh] overflow-y-auto">
              {/* Show history when no search query */}
              {!searchValue.trim() && (
                <div className="py-2">
                  {searchHistory.length > 0 ? (
                    <>
                      <div className="px-4 py-2 flex items-center justify-between">
                        <span className={`text-[13px] font-semibold ${isDark ? 'text-white/40' : 'text-gray-500'}`}>History</span>
                        <button
                          onClick={clearHistory}
                          className={`text-xs transition-colors ${isDark ? 'text-white/40 hover:text-white/60' : 'text-gray-400 hover:text-gray-600'}`}
                        >
                          Clear
                        </button>
                      </div>
                      {searchHistory.map((token) => (
                        <button
                          key={token.address}
                          onClick={() => goToToken(token.address, token)}
                          className="w-full flex items-center gap-3 px-4 py-3 hover:bg-[#D4785A]/5 transition-colors text-left"
                        >
                          <div className={`relative h-10 w-10 flex-shrink-0 overflow-hidden rounded-full ring-1 ${
                            isDark ? 'bg-white/5 ring-white/10' : 'bg-gray-100 ring-gray-200'
                          }`}>
                            {/* Letter sits underneath; a broken logo hides itself and reveals it. */}
                              <div className={`flex h-full w-full items-center justify-center text-sm font-bold ${
                                isDark ? 'text-white/40 bg-white/10' : 'text-gray-400 bg-gray-100'
                              }`}>
                                {token.symbol?.charAt(0) ?? "?"}
                              </div>
                              {token.logoUri && (
                              <Image src={imgSrc(token.logoUri)!} alt="" fill className="object-cover relative z-10" unoptimized onError={(e) => { e.currentTarget.style.display = "none"; }} />
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex flex-wrap items-baseline gap-x-2">
                              <span className={`font-semibold ${isDark ? 'text-white' : 'text-gray-900'}`}>{token.symbol}</span>
                              <span className={`text-sm leading-tight break-words min-w-0 ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{token.name}</span>
                            </div>
                            <div className={`text-xs ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{timeAgo(token.createdAt)}</div>
                          </div>
                          <div className="text-right">
                            <div className={`text-xs ${isDark ? 'text-white/40' : 'text-gray-500'}`}>MC</div>
                            <div className={`font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>{formatMC(token.marketCap)}</div>
                          </div>
                          <div className={cn(
                            "text-xs font-mono font-medium tabular-nums",
                            token.priceChange24h >= 0 ? "text-up" : "text-down"
                          )}>
                            {formatPercent(token.priceChange24h)}
                          </div>
                        </button>
                      ))}
                    </>
                  ) : (
                    <div className={`flex flex-col items-center justify-center py-12 ${isDark ? 'text-white/40' : 'text-gray-400'}`}>
                      <Search className="h-10 w-10 mb-3 opacity-40" />
                    </div>
                  )}
                </div>
              )}

              {/* Show search results */}
              {searchValue.trim() && filteredTokens.length > 0 && (
                <div className="py-2">
                  <div className={`px-4 py-2 text-[13px] font-semibold ${isDark ? 'text-white/40' : 'text-gray-500'}`}>
                    Results
                  </div>
                  {filteredTokens.map((token) => (
                    <button
                      key={token.address}
                      onClick={() => goToToken(token.address, token)}
                      className="w-full flex items-center gap-3 px-4 py-3 hover:bg-[#D4785A]/5 transition-colors text-left"
                    >
                      <div className={`relative h-10 w-10 flex-shrink-0 overflow-hidden rounded-full ring-1 ${
                        isDark ? 'bg-white/5 ring-white/10' : 'bg-gray-100 ring-gray-200'
                      }`}>
                        {/* Letter sits underneath; a broken logo hides itself and reveals it. */}
                          <div className={`flex h-full w-full items-center justify-center text-sm font-bold ${
                            isDark ? 'text-white/40 bg-white/10' : 'text-gray-400 bg-gray-100'
                          }`}>
                            {token.symbol?.charAt(0) ?? "?"}
                          </div>
                          {token.logoUri && (
                          <Image src={imgSrc(token.logoUri)!} alt="" fill className="object-cover relative z-10" unoptimized onError={(e) => { e.currentTarget.style.display = "none"; }} />
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span className={`font-semibold ${isDark ? 'text-white' : 'text-gray-900'}`}>{token.symbol}</span>
                          <span className={`text-sm leading-tight break-words min-w-0 ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{token.name}</span>
                        </div>
                        <div className={`text-xs ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{timeAgo(token.createdAt)}</div>
                      </div>
                      <div className="text-right">
                        <div className={`text-xs ${isDark ? 'text-white/40' : 'text-gray-500'}`}>MC</div>
                        <div className={`font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>{formatMC(token.marketCap)}</div>
                      </div>
                      <div className={cn(
                        "text-xs font-mono font-medium tabular-nums",
                        token.priceChange24h >= 0 ? "text-up" : "text-down"
                      )}>
                        {formatPercent(token.priceChange24h)}
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {/* Show "go to address" when valid address but no results */}
              {searchValue.trim() && filteredTokens.length === 0 && (
                <div className="py-2">
                  {isValidSolanaAddress(searchValue.trim()) ? (
                    <>
                      {/* Loading state */}
                      {isSearchingCA && (
                        <div className="flex items-center justify-center py-8">
                          <RefreshCw className="h-6 w-6 animate-spin text-[#D4785A]" />
                          <span className={`ml-2 ${isDark ? 'text-white/50' : 'text-gray-500'}`}>Searching for token...</span>
                        </div>
                      )}

                      {/* Token found from API */}
                      {!isSearchingCA && caSearchResult && (
                        <>
                          <div className={`px-4 py-2 text-[13px] font-semibold ${isDark ? 'text-white/40' : 'text-gray-500'}`}>
                            Found Token
                          </div>
                          <button
                            onClick={() => goToToken(caSearchResult.address, caSearchResult)}
                            className="w-full flex items-center gap-3 px-4 py-3 hover:bg-[#D4785A]/5 transition-colors text-left"
                          >
                            <div className={`relative h-10 w-10 flex-shrink-0 overflow-hidden rounded-full ring-1 ${
                              isDark ? 'bg-white/5 ring-white/10' : 'bg-gray-100 ring-gray-200'
                            }`}>
                              {caSearchResult.logoUri ? (
                                <Image src={imgSrc(caSearchResult.logoUri)!} alt={caSearchResult.symbol} fill className="object-cover" unoptimized />
                              ) : (
                                <div className={`flex h-full w-full items-center justify-center text-sm font-bold ${
                                  isDark ? 'text-white/40 bg-white/10' : 'text-gray-400 bg-gray-100'
                                }`}>
                                  {caSearchResult.symbol?.charAt(0) ?? "?"}
                                </div>
                              )}
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex flex-wrap items-baseline gap-x-2">
                                <span className={`font-semibold ${isDark ? 'text-white' : 'text-gray-900'}`}>{caSearchResult.symbol}</span>
                                <span className={`text-sm leading-tight break-words min-w-0 ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{caSearchResult.name}</span>
                              </div>
                              <div className={`text-xs ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{shortenAddress(caSearchResult.address)}</div>
                            </div>
                            <div className="text-right">
                              <div className={`text-xs ${isDark ? 'text-white/40' : 'text-gray-500'}`}>MC</div>
                              <div className={`font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>{formatMC(caSearchResult.marketCap)}</div>
                            </div>
                            <div className={cn(
                              "text-xs font-mono font-medium tabular-nums",
                              caSearchResult.priceChange24h >= 0 ? "text-up" : "text-down"
                            )}>
                              {formatPercent(caSearchResult.priceChange24h)}
                            </div>
                          </button>
                        </>
                      )}

                      {/* Token not found - show go to address button */}
                      {!isSearchingCA && !caSearchResult && (
                        <div className={`flex flex-col items-center justify-center py-12 ${isDark ? 'text-white/40' : 'text-gray-400'}`}>
                          {caSearchError ? (
                            <span className="text-sm mb-4">{caSearchError}</span>
                          ) : (
                            <span className="text-sm mb-4">Token not in database</span>
                          )}
                          <button
                            onClick={() => goToToken(searchValue.trim())}
                            className="px-4 py-2 rounded-xl border border-[#D4785A] bg-[#D4785A] text-white text-sm hover:bg-[#DE8A6E] transition-colors"
                          >
                            Go to {shortenAddress(searchValue.trim())} anyway →
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className={`flex flex-col items-center justify-center py-12 ${isDark ? 'text-white/40' : 'text-gray-400'}`}>
                      <Search className="h-10 w-10 mb-3 opacity-40" />
                      <span className="text-sm">No tokens found for "{searchValue}"</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

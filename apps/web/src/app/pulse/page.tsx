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
import { Activity, RefreshCw, Copy, Search, SlidersHorizontal, Zap, Check, Loader2, Pause } from "lucide-react";
import { usePulsePauseStore, useColumnPaused, PulseColumnContext, type PulseColumnKey } from "@/stores/pulsePauseStore";
import { useThemeStore } from "@/stores/themeStore";
import { formatNumber, formatPercent, shortenAddress, cn } from "@/lib/utils";
import { usePulseStore, mapTokenData, type PulseToken } from "@/stores/pulseStore";
import { polyxTax, polyxTaxTitle, bpsPct } from "@/lib/polyxTax";
import { useKolBuys, type KolBuy } from "@/lib/useKolBuys";
import { KolBubbles } from "@/components/pulse/KolBubbles";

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

// Token Row Component - Compact row for the table
interface TokenRowProps {
  token: PulseToken;
  showProgress?: boolean;
  isDark: boolean;
  /** SOL to spend when the lightning button is clicked; set per column. */
  buyAmount?: number;
  /** KOLs who bought this coin, newest first (absent when KOL bubbles are off). */
  kols?: KolBuy[];
}

function TokenRow({ token, showProgress = false, isDark, buyAmount = 0, kols }: TokenRowProps) {
  const progress = getBondingProgress(token);
  const tax = polyxTax(token);
  const isPositive = token.priceChange24h >= 0;
  const [buying, setBuying] = useState(false);
  const [buyState, setBuyState] = useState<"idle" | "ok" | "err">("idle");
  const { showToast } = useToast();

  const copyAddress = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(token.address);
  };

  const doBuy = async (e: React.MouseEvent) => {
    // The row is a <Link>; without this the click navigates to the token page.
    e.preventDefault();
    e.stopPropagation();
    if (buying) return;
    if (!(buyAmount > 0)) {
      showToast("Set an instant-buy amount in the column header", "error");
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
      className={cn(
        "press group flex items-center gap-2 rounded-xl px-3 py-2.5 transition-colors cursor-pointer",
        isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"
      )}
    >
      {/* Token Logo */}
      <div className={`relative h-9 w-9 flex-shrink-0 overflow-hidden rounded-full ring-1 ${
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

      {/* Token Info */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <span className={`font-semibold text-sm truncate ${isDark ? 'text-white' : 'text-gray-900'}`}>{token.symbol}</span>
          {token.source === "mayhem" && (
            <span className={cn(
              "shrink-0 px-1.5 py-px rounded-full text-[9px] font-semibold uppercase tracking-wide",
              isDark ? "text-white/60 bg-white/10" : "text-black/60 bg-black/10"
            )}>
              mayhem
            </span>
          )}
          {tax && (
            <span
              title={polyxTaxTitle(tax)}
              className="shrink-0 px-1.5 py-px rounded-full text-[9px] font-semibold tabular-nums text-white bg-[#D4785A]"
            >
              {bpsPct(tax.totalBps)} tax
            </span>
          )}
          <span className={`text-xs truncate max-w-[80px] ${isDark ? 'text-white/40' : 'text-gray-500'}`}>{token.name}</span>
        </div>
        <div className={`flex items-center gap-2 text-xs whitespace-nowrap overflow-hidden ${isDark ? 'text-white/40' : 'text-gray-500'}`}>
          <SocialIcons
            twitter={token.twitter}
            telegram={token.telegram}
            website={token.website}
            isDark={isDark}
          />
          <span className="font-medium">{formatMC(token.marketCap)}</span>
          <span>•</span>
          <span>{timeAgo(token.createdAt)}</span>
          {showProgress && (
            <>
              <span>•</span>
              <span className={isDark ? 'text-white/60' : 'text-gray-600'}>{progress.toFixed(0)}%</span>
            </>
          )}
        </div>
        {kols && kols.length > 0 && (
          <div className={`mt-1 flex text-[11px] ${isDark ? 'text-white/40' : 'text-gray-500'}`}>
            <KolBubbles buys={kols} isDark={isDark} />
          </div>
        )}
      </div>

      {/* Price Change - shows % gain from pump.fun starting MC (~$4K) */}
      <div className={cn(
        "shrink-0 pl-1 text-xs font-mono font-medium tabular-nums",
        isPositive ? "text-up" : "text-down"
      )}>
        {formatPercent(token.priceChange24h)}
      </div>

      {/* Quick Actions. The buy button is ALWAYS visible, it's the primary action on
          this page, and hiding it behind a row hover made it impossible to find.
          Copy stays hover-only. */}
      <div className="flex items-center gap-1">
        <button
          onClick={copyAddress}
          className={`p-1.5 rounded-lg transition-opacity opacity-0 group-hover:opacity-100 ${isDark ? 'hover:bg-white/10 text-white/60' : 'hover:bg-black/10 text-gray-500'}`}
          title="Copy address"
        >
          <Copy className="h-3.5 w-3.5" />
        </button>
        <button
          onClick={doBuy}
          disabled={buying}
          title={buyAmount > 0 ? `Buy ${buyAmount} SOL of ${token.symbol}` : "Set an amount in the column header"}
          className={cn(
            "flex items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-mono border transition-colors",
            buyState === "ok" ? "border-up/40 text-up"
              : buyState === "err" ? "border-down/40 text-down"
              : "border-[#D4785A] bg-[#D4785A] text-white hover:bg-[#DE8A6E]"
          )}
        >
          {buying
            ? <Loader2 className="h-3 w-3 animate-spin" />
            : buyState === "ok" ? <Check className="h-3 w-3" />
            : <Zap className="h-3 w-3" />}
          {!buying && buyState === "idle" && buyAmount > 0 && <span>{buyAmount}</span>}
        </button>
      </div>
    </Link>
  );
}

// Column Component - One of the three main columns
interface TokenColumnProps {
  title: string;
  subtitle: string;
  tokens: PulseToken[];
  emptyMessage: string;
  showProgress?: boolean;
  accentColor?: string;
  isDark: boolean;
  buyAmount?: number;
  onBuyAmountChange?: (v: number) => void;
  colKey: PulseColumnKey;
  /** KOL buys by mint; absent when this column's KOL bubbles are off. */
  kolBuys?: Record<string, KolBuy[]>;
  /** Scrolled near the bottom: load older rows (infinite list). */
  onEndReached?: () => void;
  loadingMore?: boolean;
}

function TokenColumn({ title, subtitle, tokens, emptyMessage, showProgress, isDark, buyAmount, onBuyAmountChange, colKey, kolBuys, onEndReached, loadingMore }: TokenColumnProps) {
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
    <div className={`flex flex-col h-[300px] md:h-full rounded-2xl border overflow-hidden ${
      isDark ? 'border-white/10 bg-white/[0.04]' : 'border-black/10 bg-white'
    }`}>
      {/* Column Header */}
      <div className={cn(
        "flex items-center gap-3 px-4 py-3 border-b",
        isDark ? 'border-white/10' : 'border-black/10'
      )}>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h3 className={`text-sm font-medium ${isDark ? 'text-white' : 'text-black'}`}>{title}</h3>
            {/* A frozen list should never look like a dead feed. */}
            {paused && (
              <span className="flex items-center gap-1 text-[10px] text-[#D4785A]" title="Updates resume when you move away">
                <Pause className="h-2.5 w-2.5 fill-current" />
                paused
              </span>
            )}
          </div>
        </div>

        {/* Instant-buy amount for THIS column. Per column on purpose: what you throw
            at a 30-second-old launch isn't what you put into something migrated. */}
        {/* Square, #111, orange accent, the pulse page's own conventions. */}
        <label
          className={cn(
            "flex items-center gap-1.5 flex-shrink-0 rounded-lg border px-2 py-1 transition-colors focus-within:border-[#D4785A]/50",
            isDark ? "bg-white/5 border-white/10" : "bg-black/5 border-gray-200"
          )}
          title={`SOL spent per instant buy in ${title}`}
        >
          <Zap className="h-3 w-3 text-[#D4785A] flex-shrink-0" />
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step={0.01}
            value={buyAmount ?? ""}
            onChange={(e) => onBuyAmountChange?.(e.target.value === "" ? 0 : Number(e.target.value))}
            aria-label={`Instant buy amount for ${title}`}
            className={cn(
              "w-12 bg-transparent text-xs font-mono outline-none border-0 p-0",
              isDark ? "text-white" : "text-gray-900"
            )}
          />
          <span className={`text-[10px] ${isDark ? 'text-white/40' : 'text-gray-500'}`}>SOL</span>
        </label>
      </div>

      {/* Token List. Hovering here freezes THIS column only, the other two keep
          streaming. See pulsePauseStore. */}
      <div
        className="flex-1 overflow-y-auto p-2 space-y-1"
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
          <div className={`flex flex-col items-center justify-center h-32 ${isDark ? 'text-white/40' : 'text-gray-400'}`}>
            <Activity className="h-8 w-8 mb-2 opacity-40" />
            <span className="text-xs">{emptyMessage}</span>
          </div>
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

  // ---- New Pairs, infinite ----
  // The socket only carries the newest ~60-80 coins. Scrolling to the bottom pages
  // older ones from the API (before = oldest createdAt we hold). Coins that later
  // fall out of the live snapshot are kept too, so no gap opens in the middle.
  const [olderNew, setOlderNew] = useState<PulseToken[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderBusy = useRef(false);
  const olderDone = useRef(false);
  const prevNewRef = useRef<PulseToken[]>([]);
  const newFilterKey = JSON.stringify(filters.new);
  useEffect(() => { setOlderNew([]); olderDone.current = false; }, [newFilterKey, sourceFilter]);
  useEffect(() => {
    const prev = prevNewRef.current;
    prevNewRef.current = newPairs;
    if (!olderNew.length || !prev.length) return;
    const live = new Set(newPairs.map((t) => t.address));
    const dropped = prev.filter((t) => !live.has(t.address));
    if (dropped.length) setOlderNew((o) => { const have = new Set(o.map((t) => t.address)); return [...dropped.filter((t) => !have.has(t.address)), ...o]; });
  }, [newPairs]); // eslint-disable-line react-hooks/exhaustive-deps
  const allNew = useMemo(() => {
    const live = new Set(newPairs.map((t) => t.address));
    return [...newPairs, ...olderNew.filter((t) => !live.has(t.address))].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }, [newPairs, olderNew]);
  const loadOlderNew = useCallback(async () => {
    if (olderBusy.current || olderDone.current) return;
    olderBusy.current = true;
    setLoadingOlder(true);
    try {
      let oldest = Math.min(...[...newPairs, ...olderNew].map((t) => t.createdAt || Infinity));
      const got: PulseToken[] = [];
      // Most launches are Mayhem (hidden by default), so a page can come back with
      // little to show: keep paging until a screenful passes the filter.
      for (let i = 0; i < 4 && Number.isFinite(oldest); i++) {
        const r = await fetch(`/api/pulse/new-pairs?limit=100&before=${oldest}${toQuery(filters.new)}`);
        const rows: PulseToken[] = ((await r.json())?.data || []).map(mapTokenData);
        if (!rows.length) { olderDone.current = true; break; }
        got.push(...rows);
        oldest = Math.min(...rows.map((t) => t.createdAt || Infinity));
        if (applyFilter(sourceFilter === "all" ? got : got.filter((t) => t.source === sourceFilter), filters.new).length >= 15) break;
      }
      if (got.length) setOlderNew((o) => { const have = new Set(o.map((t) => t.address)); return [...o, ...got.filter((t) => !have.has(t.address))]; });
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
  const newShort = liveNew.length < 15 && newPairs.length > 0;
  useEffect(() => { if (newShort) loadOlderNew(); }, [newShort]); // eslint-disable-line react-hooks/exhaustive-deps
  const liveFinal = applyFilter(bySource(graduatingPairs), filters.final);
  const liveMigrated = applyFilter(bySource(graduatedPairs), filters.migrated);
  const filterCount = activeCount(filters.new) + activeCount(filters.final) + activeCount(filters.migrated);

  // Each column freezes itself while you point at it, see TokenColumn.
  const shownNew = liveNew, shownFinal = liveFinal, shownMigrated = liveMigrated;
  const kolBuys = useKolBuys(filters.new.kols || filters.final.kols || filters.migrated.kols);
  const totalTokens = shownNew.length + shownFinal.length + shownMigrated.length;

  return (
    <div className="h-full flex flex-col gap-4">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 flex-shrink-0 px-1 pt-1">
        <div className="flex items-center gap-3">
          <div>
            <h1 className={`text-lg md:text-2xl font-semibold ${isDark ? 'text-white' : 'text-gray-900'}`}>Pulse</h1>
          </div>
        </div>

        <div className="flex items-center gap-2">
        {/* Source: all pump.fun coins vs Polyx launches only */}
        <div className={`flex items-center p-0.5 rounded-xl border ${
          isDark ? 'bg-white/5 border-white/10' : 'bg-black/5 border-black/10'
        }`}>
          {(["all", "polyx"] as const).map((s) => (
            <button
              key={s}
              onClick={() => setSourceFilter(s)}
              className={`px-2.5 py-1.5 rounded-[10px] text-xs font-medium transition-colors ${
                sourceFilter === s
                  ? 'bg-[#D4785A] text-white'
                  : isDark ? 'text-white/50 hover:text-white/80' : 'text-black/50 hover:text-black/80'
              }`}
            >
              {s === "all" ? "All" : "Polyx"}
            </button>
          ))}
        </div>

        {/* Wallet tracking */}
        <WalletTracker isDark={isDark} />

        {/* Filters */}
        <button
          onClick={() => setIsFiltersOpen(true)}
          className={`flex items-center gap-2 rounded-xl border px-2 md:px-3 py-2 text-sm transition-colors ${
            isDark
              ? 'bg-white/5 border-white/10 text-white/50 hover:bg-white/10'
              : 'bg-black/5 border-black/10 text-gray-500 hover:bg-black/10'
          }`}
        >
          <SlidersHorizontal className="h-4 w-4" />
          <span className="hidden md:inline">Filters</span>
          {filterCount > 0 && (
            <span className="px-1.5 rounded-full text-[10px] font-mono bg-[#D4785A] text-white">{filterCount}</span>
          )}
        </button>

        {/* Search: desktop keeps it in the toolbar; phones get the full-width bar below */}
        <button
          onClick={openSearch}
          className={`hidden md:flex items-center gap-2 rounded-xl border px-2 md:px-3 py-2 text-sm transition-colors ${
            isDark
              ? 'bg-white/5 border-white/10 text-white/50 hover:bg-white/10'
              : 'bg-black/5 border-black/10 text-gray-500 hover:bg-black/10'
          }`}
        >
          <Search className="h-4 w-4" />
          <span className="hidden md:inline">Search by name, ticker, or CA...</span>
          <kbd className={`hidden [@media(hover:hover)_and_(pointer:fine)]:inline ml-2 px-1.5 py-0.5 rounded text-xs ${isDark ? 'bg-white/10 text-white/40' : 'bg-black/10 text-gray-400'}`}>Esc</kbd>
        </button>
        </div>

        <button
          onClick={openSearch}
          className={`press md:hidden w-full flex items-center gap-2.5 rounded-full px-4 py-3 text-[15px] ${
            isDark ? 'bg-white/[0.07] text-white/45' : 'bg-black/[0.05] text-black/45'
          }`}
        >
          <Search className="h-[18px] w-[18px]" />
          Search...
        </button>
      </div>

      {/* Error */}
      {error && (
        <div className="rounded-xl bg-down/10 border border-down/20 p-3 text-sm text-down flex-shrink-0">
          {error}
        </div>
      )}

      {/* Three Column Layout - stacks on mobile */}
      <div className="flex-1 grid grid-cols-1 md:grid-cols-3 gap-3 md:gap-4 min-h-0 md:overflow-visible">
        {/* Column 1: New Pairs */}
        <TokenColumn
          title="New Pairs"
          subtitle="Just launched on pump.fun"
          tokens={shownNew}
          emptyMessage="Waiting for new tokens..."
          isDark={isDark}
          buyAmount={buyAmounts.new}
          onBuyAmountChange={(v) => setBuyAmount("new", v)}
          colKey="new"
          kolBuys={filters.new.kols ? kolBuys : undefined}
          onEndReached={loadOlderNew}
          loadingMore={loadingOlder}
        />

        {/* Column 2: Final Stretch */}
        <TokenColumn
          title="Final Stretch"
          subtitle="Near bonding curve completion"
          tokens={shownFinal}
          emptyMessage="No tokens graduating..."
          showProgress
          isDark={isDark}
          buyAmount={buyAmounts.final}
          onBuyAmountChange={(v) => setBuyAmount("final", v)}
          colKey="final"
          kolBuys={filters.final.kols ? kolBuys : undefined}
        />

        {/* Column 3: Migrated */}
        <TokenColumn
          title="Migrated"
          subtitle="Graduated to Raydium/PumpSwap"
          tokens={shownMigrated}
          emptyMessage="No migrated tokens yet..."
          isDark={isDark}
          buyAmount={buyAmounts.migrated}
          onBuyAmountChange={(v) => setBuyAmount("migrated", v)}
          colKey="migrated"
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
          <div className={`relative w-full max-w-2xl mx-4 rounded-2xl overflow-hidden border shadow-2xl ${
            isDark ? 'bg-[#111] border-white/10' : 'bg-white border-gray-200'
          }`}>
            {/* Search Header */}
            <div className={`flex items-center gap-3 p-4 border-b ${isDark ? 'border-white/10' : 'border-gray-200'}`}>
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
                        <span className={`text-xs uppercase tracking-wide ${isDark ? 'text-white/40' : 'text-gray-500'}`}>History</span>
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
                      <span className="text-sm">Search by name, ticker, or paste a contract address</span>
                    </div>
                  )}
                </div>
              )}

              {/* Show search results */}
              {searchValue.trim() && filteredTokens.length > 0 && (
                <div className="py-2">
                  <div className={`px-4 py-2 text-xs uppercase tracking-wide ${isDark ? 'text-white/40' : 'text-gray-500'}`}>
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
                          <div className={`px-4 py-2 text-xs uppercase tracking-wide ${isDark ? 'text-white/40' : 'text-gray-500'}`}>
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

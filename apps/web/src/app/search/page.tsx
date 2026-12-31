"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { Search, Star, X, Loader2 } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { useThemeStore } from "@/stores/themeStore";
import { usePulseStore, type PulseToken } from "@/stores/pulseStore";
import { useWatchlistStore } from "@/stores/watchlistStore";
import { MAJORS, type MajorQuote } from "@/lib/majors";
import { imgSrc } from "@/lib/imgSrc";
import { haptic } from "@/lib/feel";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { getRecentCoins, type RecentCoin, type RecentSource } from "@/lib/recentCoins";
import { passesQualityBar } from "@/components/trending/TrendingList";
import { isNsfw } from "@/lib/pulseFilters";

/** One row on this page, whichever list it came from. */
interface Coin {
  mint: string;
  symbol: string;
  name: string;
  logo: string | null;
  price: number | null;
  change: number | null;
  source: RecentSource;
}

type Chip = "all" | "gainers" | "losers" | "memes";
const CHIPS: { id: Chip; label: string }[] = [
  { id: "all", label: "All" },
  { id: "gainers", label: "Gainers" },
  { id: "losers", label: "Losers" },
  { id: "memes", label: "Memes" },
];

const MAJORS_CACHE = "polyx-search-majors";
const DEX_CACHE = "polyx-search-dex";
const RECENT_SHOWN = 5;
const RESULTS_MAX = 50;

const STABLE_MINTS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", // USDS
]);
const STABLE_SYMBOLS = new Set(["USDC", "USDT", "PYUSD", "USDS", "USD1", "USDE", "DAI", "FDUSD"]);
const isStable = (c: Coin) => STABLE_MINTS.has(c.mint) || STABLE_SYMBOLS.has(c.symbol.toUpperCase());

const isAddress = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

// The Trending quality bar (TrendingList): $10K market cap, $10K volume, and 0.5 SOL
// of fees per $10K of cap when the feed carries fees; last 24h, no Mayhem launches.
const DAY_MS = 24 * 60 * 60 * 1000;
const FRESH_MS = 15 * 60 * 1000;

function trendingScore(t: PulseToken): number {
  const base = (t.volume24h || 0) * Math.log10(10 + Math.max(0, t.marketCap || 0));
  return base * (Date.now() - t.createdAt < FRESH_MS ? 2 : 1);
}

function fromToken(t: PulseToken, source: RecentSource): Coin {
  const price = t.price || (t.marketCap || 0) / 1e9;
  return {
    mint: t.address,
    symbol: t.symbol || short(t.address),
    name: t.name || "",
    logo: imgSrc(t.logoUri) ?? null,
    price: price > 0 ? price : null,
    change: typeof t.priceChange24h === "number" && Number.isFinite(t.priceChange24h) ? t.priceChange24h : null,
    source,
  };
}

/** USD price, ~4 significant digits for small ones: $0.0001165, $0.01671, $1.23. */
function formatPrice(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "$0";
  if (v >= 1000) return `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  const decimals = Math.min(12, Math.max(2, 3 - Math.floor(Math.log10(v))));
  return `$${v.toFixed(decimals).replace(/(\.\d*?[1-9])0+$/, "$1")}`;
}

function fmtPct(v: number): string {
  if (v >= 100_000) return `${Math.round(v / 1000)}K%`;
  if (v >= 1000) return `${Math.round(v).toLocaleString("en-US")}%`;
  return `${v.toFixed(2)}%`;
}

function readCache<T>(key: string): T | null {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}
function writeCache(key: string, v: unknown) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch {}
}

function dedupe(list: Coin[]): Coin[] {
  const seen = new Set<string>();
  return list.filter((c) => (seen.has(c.mint) ? false : (seen.add(c.mint), true)));
}

function CoinRow({ coin, isDark, starred, onOpen, onStar }: {
  coin: Coin; isDark: boolean; starred: boolean; onOpen: () => void; onStar: () => void;
}) {
  const muted = isDark ? "text-white/45" : "text-black/45";
  const up = (coin.change ?? 0) >= 0;
  return (
    <div className="flex items-center">
      <button onClick={onOpen} className="press flex-1 min-w-0 flex items-center gap-3 py-2.5 pr-2 rounded-xl text-left">
        <div className={`relative h-10 w-10 shrink-0 overflow-hidden rounded-full ${isDark ? "bg-white/10" : "bg-black/[0.06]"}`}>
          {/* Letter underneath; a broken logo hides itself and shows it. */}
          <div className={`flex h-full w-full items-center justify-center text-sm font-bold ${isDark ? "text-white/40" : "text-black/40"}`}>
            {coin.symbol.charAt(0)}
          </div>
          {coin.logo && (
            <Image src={coin.logo} alt="" fill unoptimized className="object-cover z-10" onError={(e) => { e.currentTarget.style.display = "none"; }} />
          )}
        </div>
        <div className="flex-1 min-w-0">
          <div className={`text-[15px] font-bold leading-tight truncate ${isDark ? "text-white" : "text-gray-900"}`}>{coin.symbol}</div>
          {coin.name && <div className={`mt-0.5 text-xs leading-tight truncate ${muted}`}>{coin.name}</div>}
        </div>
        {coin.price != null && (
          <div className="shrink-0 text-right">
            <div className={`text-[15px] font-semibold leading-tight tabular-nums ${isDark ? "text-white" : "text-gray-900"}`}>{formatPrice(coin.price)}</div>
            {coin.change != null && (
              <div className={`mt-0.5 inline-flex items-center justify-end gap-1 text-xs font-semibold tabular-nums ${up ? "text-up" : "text-down"}`}>
                <svg viewBox="0 0 8 8" className={`h-[7px] w-[7px] ${up ? "" : "rotate-180"}`} aria-hidden><path d="M4 1 L7.5 7 L0.5 7 Z" fill="currentColor" /></svg>
                {fmtPct(Math.abs(coin.change))}
              </div>
            )}
          </div>
        )}
      </button>
      <button
        onClick={onStar}
        aria-label={starred ? "Remove from watchlist" : "Add to watchlist"}
        className="shrink-0 h-10 w-10 flex items-center justify-center active:scale-90 transition-transform"
      >
        <Star
          className={`h-[18px] w-[18px] ${starred ? "fill-[#D4785A] text-[#D4785A]" : isDark ? "text-white/35" : "text-black/30"}`}
          strokeWidth={1.9}
        />
      </button>
    </div>
  );
}

function SearchScreen() {
  const router = useRouter();
  const { isDark } = useThemeStore();
  const newPairs = usePulseStore((s) => s.newPairs);
  const graduatingPairs = usePulseStore((s) => s.graduatingPairs);
  const graduatedPairs = usePulseStore((s) => s.graduatedPairs);
  const connectRealtime = usePulseStore((s) => s.connectRealtime);
  const watched = useWatchlistStore((s) => s.mints);
  const toggleWatch = useWatchlistStore((s) => s.toggle);

  const [chip, setChip] = useState<Chip>("all");
  const [query, setQuery] = useState("");
  const [quotes, setQuotes] = useState<Record<string, MajorQuote>>({});
  const [dex, setDex] = useState<PulseToken[]>([]);
  const [recent, setRecent] = useState<RecentCoin[]>([]);
  const [remote, setRemote] = useState<{ mint: string; coin: Coin | null; loading: boolean } | null>(null);
  const [opening, setOpening] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // The live feed; the socket stays up across pages (see pulseStore).
  useEffect(() => { connectRealtime(); }, [connectRealtime]);

  // Cached numbers first, then fresh ones.
  useEffect(() => {
    setRecent(getRecentCoins());
    const q = readCache<Record<string, MajorQuote>>(MAJORS_CACHE);
    if (q) setQuotes(q);
    const d = readCache<PulseToken[]>(DEX_CACHE);
    if (Array.isArray(d)) setDex(d);

    let alive = true;
    const loadMajors = () =>
      fetch("/api/majors").then((r) => r.json()).then((rows: MajorQuote[]) => {
        if (!alive || !Array.isArray(rows)) return;
        const next = Object.fromEntries(rows.filter((x) => x.price != null).map((x) => [x.symbol, x]));
        if (!Object.keys(next).length) return;
        setQuotes(next);
        writeCache(MAJORS_CACHE, next);
      }).catch(() => {});
    const loadDex = () =>
      fetch("/api/dex-top").then((r) => r.json()).then((rows) => {
        if (!alive || !Array.isArray(rows) || !rows.length) return;
        setDex(rows);
        writeCache(DEX_CACHE, rows);
      }).catch(() => {});
    loadMajors();
    loadDex();
    const a = setInterval(loadMajors, 60_000);
    const b = setInterval(loadDex, 30_000);
    return () => { alive = false; clearInterval(a); clearInterval(b); };
  }, []);

  const majors = useMemo<Coin[]>(
    () =>
      MAJORS.map((m) => ({
        mint: m.address,
        symbol: m.symbol,
        name: m.name,
        logo: m.logo,
        price: quotes[m.symbol]?.price ?? null,
        change: quotes[m.symbol]?.change24h ?? null,
        source: "major" as const,
      })),
    [quotes]
  );
  const dexCoins = useMemo(() => dex.map((t) => fromToken(t, "dex")), [dex]);

  // Every coin the feed holds, best first; the list shows those that clear the bar.
  const feed = useMemo(() => {
    const seen = new Map<string, PulseToken>();
    for (const t of [...graduatedPairs, ...graduatingPairs, ...newPairs]) if (!seen.has(t.address) && !isNsfw(t)) seen.set(t.address, t);
    return Array.from(seen.values()).sort((a, b) => trendingScore(b) - trendingScore(a));
  }, [newPairs, graduatingPairs, graduatedPairs]);

  const listed = useMemo(() => {
    const now = Date.now();
    const pump = feed.filter((t) => t.source !== "mayhem" && now - t.createdAt <= DAY_MS && passesQualityBar(t));
    return dedupe([...majors, ...dexCoins, ...pump.map((t) => fromToken(t, "pulse"))]);
  }, [majors, dexCoins, feed]);

  // What search can find: the list above plus the whole feed.
  const universe = useMemo(
    () => dedupe([...listed, ...feed.map((t) => fromToken(t, "pulse"))]),
    [listed, feed]
  );
  const byMint = useMemo(() => new Map(universe.map((c) => [c.mint, c])), [universe]);

  const applyChip = (list: Coin[]): Coin[] => {
    if (chip === "memes") return list.filter((c) => c.source !== "major" && !isStable(c));
    if (chip === "gainers" || chip === "losers") {
      // Coins with no 24h figure go last either way.
      return list.slice().sort((a, b) => {
        if (a.change == null) return b.change == null ? 0 : 1;
        if (b.change == null) return -1;
        return chip === "gainers" ? b.change - a.change : a.change - b.change;
      });
    }
    return list;
  };

  const q = query.trim();
  const qAddr = isAddress(q) ? q : null;

  const results = useMemo<Coin[]>(() => {
    if (!q) return [];
    if (qAddr) {
      const hit = byMint.get(qAddr);
      return hit ? [hit] : [];
    }
    const s = q.toLowerCase();
    const rank = (c: Coin): number => {
      const sym = c.symbol.toLowerCase();
      const name = c.name.toLowerCase();
      if (sym === s || sym === `$${s}`) return 0;
      if (sym.startsWith(s)) return 1;
      if (name.startsWith(s)) return 2;
      if (sym.includes(s) || name.includes(s)) return 3;
      if (s.length >= 4 && c.mint.toLowerCase().startsWith(s)) return 4;
      return -1;
    };
    return universe
      .map((c, i) => ({ c, r: rank(c), i }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .slice(0, RESULTS_MAX)
      .map((x) => x.c);
  }, [q, qAddr, universe, byMint]);

  // A pasted address that none of the lists hold: ask the feed, then the token API.
  const lookup = async (mint: string): Promise<Coin | null> => {
    try {
      const r = await fetch(`/api/pulse/token/${mint}`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const d = await r.json();
        if (d?.address) return fromToken(d, d.major ? "major" : "pulse");
      }
    } catch {}
    try {
      const r = await fetch(`/api/tokens/${mint}`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const d = await r.json();
        if (d?.symbol) return fromToken({ ...d, address: mint }, "dex");
      }
    } catch {}
    return null;
  };

  // Names and tickers: the server searches DexScreener, so coins outside the lists turn up.
  const [named, setNamed] = useState<{ q: string; coins: Coin[]; loading: boolean } | null>(null);
  useEffect(() => {
    if (!q || qAddr || q.length < 2) { setNamed(null); return; }
    setNamed((n) => (n?.q === q ? n : { q, coins: n?.coins ?? [], loading: true }));
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(8000) });
        const d = r.ok ? await r.json() : null;
        const coins: Coin[] = (d?.hits ?? []).map((h: any) => ({
          mint: h.mint, symbol: h.symbol, name: h.name, logo: imgSrc(h.logo) ?? null,
          price: h.price, change: h.change, source: h.source === "pulse" ? ("pulse" as const) : ("dex" as const),
        }));
        if (alive) setNamed({ q, coins, loading: false });
      } catch {
        if (alive) setNamed({ q, coins: [], loading: false });
      }
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [q, qAddr]);
  const nameResults = useMemo<Coin[]>(() => {
    const remoteCoins = named?.q === q ? named.coins : [];
    const seen = new Set(results.map((c) => c.mint));
    return [...results, ...remoteCoins.filter((c) => !seen.has(c.mint) && (seen.add(c.mint), true))].slice(0, RESULTS_MAX + 20);
  }, [results, named, q]);

  const localHit = qAddr ? byMint.has(qAddr) : true;
  useEffect(() => {
    if (!qAddr || localHit) { setRemote(null); return; }
    setRemote((r) => (r?.mint === qAddr ? r : { mint: qAddr, coin: null, loading: true }));
    let alive = true;
    const t = setTimeout(async () => {
      const coin = await lookup(qAddr);
      if (alive) setRemote({ mint: qAddr, coin, loading: false });
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [qAddr, localHit]);

  // Back to the top whenever the list changes under the finger.
  useEffect(() => {
    rootRef.current?.closest("main")?.scrollTo({ top: 0 });
  }, [q, chip]);

  const open = (c: Pick<Coin, "mint" | "source">) => {
    haptic("tap");
    router.push(c.source === "pulse" ? `/token/${c.mint}?source=pulse` : `/token/${c.mint}`);
  };

  const openAddress = async (mint: string) => {
    const known = byMint.get(mint) ?? (remote?.mint === mint ? remote.coin : null);
    if (known) return open(known);
    setOpening(true);
    const coin = await lookup(mint);
    setOpening(false);
    open(coin ?? { mint, source: "dex" });
  };

  const star = (c: Coin) => {
    haptic("select");
    toggleWatch(c.mint, { symbol: c.symbol, name: c.name, logo: c.logo });
  };

  const recentRows = useMemo<Coin[]>(
    () =>
      recent.slice(0, RECENT_SHOWN).map(
        (r) => byMint.get(r.mint) ?? { mint: r.mint, symbol: r.symbol, name: r.name, logo: r.logo, price: null, change: null, source: r.source }
      ),
    [recent, byMint]
  );

  const shown = q
    ? applyChip(qAddr && !localHit ? (remote?.coin ? [remote.coin] : remote && !remote.loading ? [{ mint: qAddr, symbol: short(qAddr), name: "", logo: null, price: null, change: null, source: "dex" as const }] : []) : nameResults)
    : applyChip(listed);
  const busy = opening || (!!qAddr && !localHit && (remote?.mint !== qAddr || remote.loading)) || (!qAddr && !!q && nameResults.length === 0 && (named?.q !== q || named.loading));

  const watchedSet = useMemo(() => new Set(watched), [watched]);
  const row = (c: Coin) => (
    <CoinRow key={c.mint} coin={c} isDark={isDark} starred={watchedSet.has(c.mint)} onOpen={() => open(c)} onStar={() => star(c)} />
  );
  const hasWallet = useMobileWalletStore((s) => !!s.wallet);
  const heading = `text-sm font-semibold mb-1 ${isDark ? "text-white/80" : "text-black/75"}`;

  return (
    <div ref={rootRef} className="max-w-2xl mx-auto">
      <h1 className={`text-[32px] font-bold leading-tight tracking-tight ${isDark ? "text-white" : "text-gray-900"}`}>Search</h1>

      <div className="mt-3 -mx-4 px-4 flex items-center gap-1 overflow-x-auto no-scrollbar">
        {CHIPS.map((c) => (
          <button
            key={c.id}
            onClick={() => { if (c.id !== chip) { haptic("select"); setChip(c.id); } }}
            className={`shrink-0 px-3.5 py-1.5 rounded-full text-[13px] font-medium transition-colors ${
              chip === c.id ? "bg-[#D4785A] text-white" : isDark ? "text-white/45" : "text-black/45"
            }`}
          >
            {c.label}
          </button>
        ))}
      </div>

      {!q && chip === "all" && recentRows.length > 0 && (
        <section className="mt-5">
          <h2 className={heading}>Recent</h2>
          {recentRows.map(row)}
        </section>
      )}

      <section className="mt-5">
        {!q && chip === "all" && <h2 className={heading}>All coins</h2>}
        {shown.map(row)}
        {busy && (
          <div className={`flex justify-center py-8 ${isDark ? "text-white/40" : "text-black/40"}`}>
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        )}
        {!busy && q && shown.length === 0 && (
          <div className={`flex justify-center py-10 ${isDark ? "text-white/25" : "text-black/20"}`}>
            <Search className="h-8 w-8" />
          </div>
        )}
      </section>

      {/* Room for the pinned search bar, on top of the shell's room for the tab bar. */}
      <div aria-hidden className="h-16" />

      <div
        className="fixed inset-x-0 z-40 flex justify-center px-4 sm:px-5 pointer-events-none"
        style={{ bottom: hasWallet ? "calc(var(--sab) + 88px)" : "calc(var(--sab) + 16px)" }}
      >
        <div
          className={`pointer-events-auto w-full max-w-md h-12 flex items-center gap-2.5 pl-4 pr-1.5 rounded-full border ${
            isDark
              ? "bg-[#1a1a1a]/60 border-white/[0.12] shadow-[inset_0_1px_0_rgba(255,255,255,0.18),0_12px_40px_rgba(0,0,0,0.5)]"
              : "bg-white/60 border-white/70 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_12px_40px_rgba(0,0,0,0.14)]"
          }`}
          style={{ backdropFilter: "blur(24px) saturate(70%) brightness(0.85)", WebkitBackdropFilter: "blur(24px) saturate(70%) brightness(0.85)" }}
        >
          <Search className={`h-[18px] w-[18px] shrink-0 ${isDark ? "text-white/50" : "text-black/45"}`} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text").trim();
              if (!isAddress(text)) return;
              e.preventDefault();
              setQuery(text);
              openAddress(text);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              if (qAddr) openAddress(qAddr);
              else if (shown[0]) open(shown[0]);
            }}
            type="text"
            inputMode="search"
            enterKeyHint="search"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="Search coins"
            aria-label="Search coins"
            className={`flex-1 min-w-0 h-full bg-transparent outline-none text-[16px] ${
              isDark ? "text-white placeholder:text-white/40" : "text-gray-900 placeholder:text-black/40"
            }`}
          />
          {query && (
            <button
              onClick={() => setQuery("")}
              aria-label="Clear"
              className={`shrink-0 h-9 w-9 flex items-center justify-center rounded-full active:scale-90 transition-transform ${
                isDark ? "text-white/60" : "text-black/50"
              }`}
            >
              <X className="h-[18px] w-[18px]" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default function SearchPage() {
  return (
    <AppShell>
      <SearchScreen />
    </AppShell>
  );
}

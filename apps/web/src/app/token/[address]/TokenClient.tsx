"use client";

import { useEffect, useMemo, useState, useCallback, useRef, type ReactNode } from "react";
import { useKolBuys } from "@/lib/useKolBuys";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useDemoStore } from "@/stores/demoStore";
import { useTradeLogStore } from "@/stores/tradeLogStore";
import { useParams, useSearchParams } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import dynamic from "next/dynamic";
import {
  ChevronLeft,
  Copy,
  Globe,
  Send,
  Star,
} from "lucide-react";
import { formatPercent, shortenAddress, cn } from "@/lib/utils";
import { tokenPnl } from "@/lib/portfolio";
import { useTokenStore } from "@/stores/tokenStore";
import { usePulseStore, getTrackedWallets, type OHLCV } from "@/stores/pulseStore";
import { useThemeStore } from "@/stores/themeStore";
import { useWatchlistStore, type WatchMeta } from "@/stores/watchlistStore";
import { feel } from "@/lib/feel";
import { MAJORS, type MajorQuote } from "@/lib/majors";
import { recordRecentCoin } from "@/lib/recentCoins";
import {
  LINE_RANGES,
  PULSE_LINE_RANGES,
  PULSE_CANDLE_TFS,
  OTHER_CANDLE_TFS,
  CANDLE_TF_MS,
  isCandleTf,
  isLineRange,
  type CandleTf,
  type LineRange,
} from "@/lib/chartRanges";

// Dynamic imports for heavy chart components
const KLineChart = dynamic(
  () => import("@/components/charts/KLineChart").then((mod) => mod.KLineChart),
  { ssr: false, loading: () => <ChartLoadingSpinner /> }
);

const Chart3D = dynamic(
  () => import("@/components/charts/Chart3D").then((mod) => mod.Chart3D),
  { ssr: false, loading: () => <ChartLoadingSpinner /> }
);

function ChartLoadingSpinner() {
  return (
    <div className="h-full w-full flex items-center justify-center">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-white/25 border-t-transparent" />
    </div>
  );
}
import { type ChartType } from "@/stores/chartStore";
import { CandlestickChart, LineChart, Check, Box } from "lucide-react";
import { TradeBar } from "@/components/trade/TradeBar";
import { HoldersPanel, BubblemapsFrame } from "@/components/token/HoldersPanel";
import { TraderSheet } from "@/components/token/TraderSheet";
import { useTrackedWallets } from "@/lib/useTracked";
import { useKolInfo } from "@/lib/useKolInfo";
import { Socket } from "socket.io-client";
import { ensureRealtimeSocket } from "@/stores/pulseStore";
import { imgSrc } from "@/lib/imgSrc";
import { polyxTax, polyxTaxTitle, bpsPct } from "@/lib/polyxTax";
// API calls go through Next.js proxy routes (protects internal API key)
const PUMP_FUN_SUPPLY = 1_000_000_000;

// Token logo overrides - use local images for specific tokens
const TOKEN_LOGO_OVERRIDES: Record<string, string> = {
  "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn": "/pump-logo.jpg", // PUMP
};

// Get token logo URL with overrides
function getTokenLogoUrl(logoUri: string | undefined, tokenAddress: string): string | null {
  if (TOKEN_LOGO_OVERRIDES[tokenAddress]) {
    return TOKEN_LOGO_OVERRIDES[tokenAddress];
  }
  // Same-origin, so a logo never depends on a second host being reachable.
  return imgSrc(logoUri) || null;
}

// Chart chips. Line mode shows ranges (the line covers that real span, ending now);
// candle mode shows candle sizes. Both come from /api/chart.
type ChartTf = "1s" | "5s" | "15s" | "30s" | "1m" | "5m" | "15m" | "1h" | "4h" | "1d" | "1w" | "1M";
/** Axis labels for each line range (the chart switches to dates past two days anyway). */
const RANGE_AXIS_TF: Record<LineRange, ChartTf> = { LIVE: "1s", "5M": "5s", "15M": "15s", "1H": "1m", "1D": "5m", "1W": "1h", "1M": "4h", "1Y": "1d", ALL: "1w" };
const LS_RANGE = "polyx-chart-range";
const LS_RANGE_PULSE = "polyx-chart-range-pulse";
const LS_CHART_TYPE = "polyx-chart-type";
const LS_TF_PULSE = "polyx-chart-tf-pulse";
const LS_TF_OTHER = "polyx-chart-tf";

/** One chart request: { data, source, live, interval } from /api/chart. */
type ChartAnswer = { data?: OHLCV[]; source?: string; live?: boolean; interval?: number };
async function fetchChart(address: string, q: string): Promise<ChartAnswer> {
  const r = await fetch(`/api/chart/${address}?${q}`);
  if (!r.ok) throw new Error(`chart ${r.status}`);
  return r.json();
}

// Compact dollars: $16.9K, $2.4M. A dash when there is nothing real to show.
function usd(v: number | null | undefined): string {
  if (!v || !isFinite(v) || v <= 0) return "–";
  if (v >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toPrecision(3)}`;
}

// A major's price in full: $47,214.00, or significant digits under a dollar.
function fullUsd(v: number): string {
  return v >= 1
    ? `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `$${v.toPrecision(4)}`;
}

interface PulseTokenData {
  address: string;
  symbol: string;
  name: string;
  logoUri?: string;
  price: number;
  priceChange24h: number;
  volume24h: number;
  liquidity: number;
  marketCap: number;
  marketCapSol?: number;
  txCount: number;
  createdAt: number;
  source?: string;
  description?: string;
  twitter?: string;
  telegram?: string;
  website?: string;
  totalSupply?: number;
  maxSupply?: number;
  circulatingSupply?: number;
  complete?: boolean; // Whether bonding curve is complete (token graduated to Raydium)
  destination?: string; // "pump" (on curve) | "pumpswap" (graduated to AMM) | "polyx" (graduated to the Polyx pool)
  launchpad?: "polyx"; // trades on Polyx's own curve/pool, not pump.fun's
  creatorFeeBps?: number; // Polyx: the creator's cut of every trade
}

// Trade type for trade history
interface Trade {
  txHash: string;
  timestamp: number;
  type: "buy" | "sell";
  wallet: string;
  tokenAmount: string;
  tokenAmountUsd: number;
  tokenSymbol?: string;
  otherAmount: string;
  otherSymbol: string;
  otherAmountUsd: number;
  priceUsd: number;
  totalValueUsd: number;
  exchangeName?: string;
}

// Format large numbers for display
function formatTokenAmount(amount: string | number): string {
  const num = typeof amount === "string" ? parseFloat(amount) : amount;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(2)}K`;
  if (num >= 1) return num.toFixed(2);
  return num.toFixed(6);
}

// Trades Table Component
function TradesTable({ trades, isLoading, symbol, isDark = true }: { trades: Trade[]; isLoading: boolean; symbol: string; isDark?: boolean }) {
  const [openWallet, setOpenWallet] = useState<string | null>(null);
  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-48">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-current border-t-transparent opacity-40" />
      </div>
    );
  }

  if (trades.length === 0) {
    return (
      <div className={`flex items-center justify-center h-48 text-sm ${isDark ? 'text-white/50' : 'text-black/50'}`}>
        No trades found
      </div>
    );
  }

  return (
    <div>
      {trades.map((trade, i) => (
        <TradeRow key={trade.txHash + i} trade={trade} symbol={symbol} isDark={isDark} onOpen={(w) => setOpenWallet(w)} />
      ))}
      {openWallet && <TraderSheet wallet={openWallet} isDark={isDark} onClose={() => setOpenWallet(null)} />}
    </div>
  );
}

function tradeAgo(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** One trade: who (KOL or tracked name, else the wallet), what they did, and for how much. */
function TradeRow({ trade, symbol, isDark, onOpen }: { trade: Trade; symbol: string; isDark: boolean; onOpen: (wallet: string) => void }) {
  const kol = useKolInfo(trade.wallet || "");
  const tracked = useTrackedWallets().find((w) => w.address === trade.wallet);
  const buy = trade.type === "buy";
  const name = tracked?.label || kol?.name || shortenAddress(trade.wallet, 4);
  const face = tracked?.image || kol?.avatar || null;
  const muted = isDark ? "text-white/45" : "text-black/45";
  const other = trade.otherAmount ? formatTokenAmount(trade.otherAmount) : null;
  return (
    <button
      type="button"
      onClick={() => trade.wallet && onOpen(trade.wallet)}
      className={`press w-full flex items-center gap-3 px-1 py-2.5 rounded-xl text-left ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}
    >
      {/* Only KOLs and tracked wallets get a picture; anonymous wallets have none. */}
      {(face || tracked?.emoji) && (
        <div className={`relative h-9 w-9 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-sm ${isDark ? "bg-white/10" : "bg-black/10"}`}>
          {tracked?.emoji && !face ? tracked.emoji : null}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {face && <img src={face} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />}
        </div>
      )}
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold truncate">{name}</div>
        <div className="text-xs">
          <span className={`font-semibold ${buy ? "text-up" : "text-down"}`}>{buy ? "Bought" : "Sold"}</span>
          <span className={muted}> · {tradeAgo(trade.timestamp)}</span>
        </div>
      </div>
      <div className="shrink-0 text-right">
        <div className={`text-sm font-semibold tabular-nums ${buy ? "text-up" : "text-down"}`}>
          ${(trade.totalValueUsd || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        </div>
        <div className={`text-xs tabular-nums ${muted}`}>
          {formatTokenAmount(trade.tokenAmount || "0")} {trade.tokenSymbol || symbol}{other ? ` · ${other} ${trade.otherSymbol || "SOL"}` : ""}
        </div>
      </div>
    </button>
  );
}

function WatchStar({ mint, meta, className }: { mint: string; meta: WatchMeta; className: string }) {
  const on = useWatchlistStore((s) => s.mints.includes(mint));
  const toggle = useWatchlistStore((s) => s.toggle);
  return (
    <button
      onClick={() => { toggle(mint, meta); feel(on ? "tap" : "success"); }}
      aria-label={on ? "Remove from watchlist" : "Add to watchlist"}
      className={className}
    >
      <Star className={`h-[22px] w-[22px] ${on ? "fill-[#D4785A] text-[#D4785A]" : ""}`} />
    </button>
  );
}

/** Change shown under the hero: over the line's range, or the last 24h. */
const RANGE_NAME: Record<LineRange, string> = {
  LIVE: "Live", "5M": "Past 5 min", "15M": "Past 15 min", "1H": "Past hour", "1D": "Today",
  "1W": "Past week", "1M": "Past month", "1Y": "Past year", ALL: "All time",
};
/** Period performance cells. 1D is the coin's own 24h change; the rest come off the loaded chart. */
const PERIODS = [["1H", 3_600_000], ["1D", 86_400_000], ["1W", 7 * 86_400_000], ["1M", 30 * 86_400_000]] as const;

function pctText(p: number): string {
  const a = Math.abs(p);
  return `${a >= 1000 ? Math.round(a).toLocaleString("en-US") : a >= 10 ? a.toFixed(1) : a.toFixed(2)}%`;
}

function signedPct(p: number): string {
  return `${p >= 0 ? "+" : "-"}${pctText(p)}`;
}

// Exact dollars for a position: $1,234.56.
function money(v: number): string {
  return `$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// 1B, 999.9M, 21M.
function compactCount(n: number): string {
  const f = (x: number) => (x >= 100 || Number.isInteger(x) ? Math.round(x).toString() : x.toFixed(1).replace(/\.0$/, ""));
  if (n >= 1e9) return `${f(n / 1e9)}B`;
  if (n >= 1e6) return `${f(n / 1e6)}M`;
  if (n >= 1e3) return `${f(n / 1e3)}K`;
  return Math.round(n).toLocaleString("en-US");
}

function createdText(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function MoveArrow({ up }: { up: boolean }) {
  return (
    <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" fill="currentColor" aria-hidden>
      {up ? <path d="M5 1.5 9.5 8.5h-9z" /> : <path d="M5 8.5.5 1.5h9z" />}
    </svg>
  );
}

function XLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

const linkUrl = (v: string, base: string) =>
  v.startsWith("http") ? v : `${base}${v.replace(/^@/, "")}`;

export default function TokenClient() {
  const params = useParams();
  const searchParams = useSearchParams();
  const { isDark } = useThemeStore();
  const address = params.address as string;
  // `?source=pulse` is a NAVIGATION hint, not a fact about the coin. It records how the
  // user arrived and is lost on a refresh, a shared link, or a typed URL, at which
  // point the chart fell through to the provider path, which returns [] for a pump.fun
  // coin, and drew nothing. Our own feed holds every one of these coins, so it is tried
  // first and this flag only seeds the initial guess.
  // Majors (SOL, BTC, ...) are priced from CoinGecko, never from the pump.fun feed,
  // whatever the link says.
  const major = MAJORS.find((m) => m.address === address) ?? null;
  const fromPulse = !major && searchParams.get("source") === "pulse";
  // The y-axis unit: plain price for majors, market cap (price x supply) for the rest.
  // Supply is read off the coin's own numbers (market cap / price), so a coin that is
  // not a 1B pump.fun mint (PUMP, Mayhem coins, older SPL tokens) plots its real cap.
  // Fixed once per coin: live ticks move price and cap a hair apart, and every change
  // of supply redraws the whole chart.
  const [derivedSupply, setDerivedSupply] = useState<{ address: string; supply: number } | null>(null);
  const chartSupply = major ? 1 : derivedSupply?.address === address ? derivedSupply.supply : PUMP_FUN_SUPPLY;
  // True once our feed has actually served candles for this coin.
  const [servedByPulse, setServedByPulse] = useState(fromPulse);
  const servedByPulseRef = useRef(fromPulse);
  const [pulseToken, setPulseToken] = useState<PulseTokenData | null>(null);
  const [panel, setPanel] = useState<"trades" | "holders" | "bubbles">("trades");
  const [pulseTokenLoading, setPulseTokenLoading] = useState(false);
  const [hasMounted, setHasMounted] = useState(false);
  const [ohlcv, setOhlcv] = useState<OHLCV[]>([]);
  const [chartLoading, setChartLoading] = useState(false);
  const [trades, setTrades] = useState<Trade[]>([]);
  const userWallet = useMobileWalletStore((s) => s.wallet?.publicKey);
  const isDemo = useDemoStore((s) => s.isDemo);
  const demoTrades = useDemoStore((s) => s.trades);
  const loggedTrades = useTradeLogStore((s) => s.trades);
  // The user's OWN buys/sells on this coin → B/S bubbles on the chart (Axiom-style).
  // In demo mode the paper trades live in the demo store; otherwise match the real
  // trade feed by the local wallet's pubkey.
  // KOLs who bought this coin (24h), as avatar bubbles on the chart.
  const kolBuysAll = useKolBuys(!!address);
  const trackedList = useTrackedWallets();
  const kolMarkers = useMemo(() => {
    const kols = (kolBuysAll[address] || []).map((k) => ({ time: Math.floor(k.at / 1000), name: k.name, avatar: k.avatar, sol: k.sol, wallet: k.wallet }));
    // Tracked wallets that have a face (emoji or photo) get an avatar bubble with it.
    const faces = new Map(trackedList.filter((w) => w.emoji || w.image).map((w) => [w.address, w]));
    const mine = trades
      .filter((t) => t.wallet && faces.has(t.wallet))
      .map((t) => {
        const w = faces.get(t.wallet)!;
        return {
          time: Math.floor(t.timestamp / 1000),
          name: w.label || `${t.wallet.slice(0, 4)}…${t.wallet.slice(-4)}`,
          avatar: w.image || null,
          emoji: w.image ? undefined : w.emoji,
          sol: Number(t.otherAmount) || 0,
          type: t.type as "buy" | "sell",
          tracked: true,
          wallet: t.wallet,
        };
      });
    return [...kols, ...mine];
  }, [kolBuysAll, address, trackedList, trades]);

  const userTradeMarkers = useMemo(() => {
    if (isDemo) {
      return demoTrades
        .filter((t) => t.mint === address)
        .map((t) => ({ time: Math.floor(t.ts / 1000), type: t.side as "buy" | "sell" }));
    }
    // Real wallet: locally-logged trades are the reliable source (the shared feed's
    // trader field is often empty). Merge any feed trades that DO match, deduped.
    const local = loggedTrades
      .filter((t) => t.mint === address && (!userWallet || t.wallet === userWallet))
      .map((t) => ({ time: Math.floor(t.ts / 1000), type: t.side as "buy" | "sell", sig: t.signature }));
    const feed = userWallet
      ? trades
          .filter((t) => t.wallet === userWallet)
          .map((t) => ({ time: Math.floor(t.timestamp / 1000), type: t.type as "buy" | "sell", sig: t.txHash }))
      : [];
    // Tracked wallets' trades on this coin get the same B/S bubbles, watching
    // a wallet means seeing where it hit the chart, not just a toast.
    // (Tracked wallets with an emoji or photo are drawn as avatar bubbles instead, see kolMarkers.)
    const trackedSet = new Set(trackedList.filter((w) => !w.emoji && !w.image).map((w) => w.address));
    const tracked = trades
      .filter((t) => t.wallet && t.wallet !== userWallet && trackedSet.has(t.wallet))
      .map((t) => ({ time: Math.floor(t.timestamp / 1000), type: t.type as "buy" | "sell", sig: t.txHash, wallet: t.wallet }));
    // The dev's own buys and sells: DB / DS on the chart.
    const devWallet = (pulseToken as { dev?: string } | null)?.dev;
    const dev = devWallet
      ? trades
          .filter((t) => t.wallet === devWallet)
          .map((t) => ({ time: Math.floor(t.timestamp / 1000), type: t.type as "buy" | "sell", sig: t.txHash, dev: true, wallet: devWallet }))
      : [];
    // One fill, one bubble. The same trade arrives from several sources stamped at
    // different times (the local log at browser confirmation, the feed at block
    // time, seconds earlier), so the time alone let a single sell show twice. The
    // signature is the identity; same-second-same-side is only the fallback for
    // entries that have none.
    const seenSig = new Set<string>();
    const seen = new Set<string>();
    return [...dev, ...local, ...feed, ...tracked].filter((m) => {
      const k = `${m.time}:${m.type}`;
      if ((m.sig && seenSig.has(m.sig)) || seen.has(k)) return false;
      if (m.sig) seenSig.add(m.sig);
      seen.add(k);
      return true;
    }).map(({ sig: _sig, ...m }) => m);
  }, [isDemo, demoTrades, address, trades, userWallet, loggedTrades, pulseToken, trackedList]);
  const [tradesLoading, setTradesLoading] = useState(false);
  // Wallet opened from a chart bubble (DB/DS dev trades, KOLs, tracked wallets).
  const [chartWallet, setChartWallet] = useState<string | null>(null);
  // Candles or line, remembered across coins.
  const [chartType, setChartTypeState] = useState<ChartType>("candle");
  const setChartType = (t: ChartType) => { setChartTypeState(t); try { localStorage.setItem(LS_CHART_TYPE, t); } catch {} };
  const [styleMenu, setStyleMenu] = useState(false);
  // 2D (klinecharts) or 3D, remembered across coins and visits.
  const [view, setView] = useState<"2d" | "3d">("2d");
  useEffect(() => {
    try { if (localStorage.getItem("polyx-chart-view") === "3d") setView("3d"); } catch {}
  }, []);
  const pickView = (v: "2d" | "3d") => {
    setView(v);
    try { localStorage.setItem("polyx-chart-view", v); } catch {}
  };
  // Chips, one choice per mode, remembered: the line's range, and the candle size
  // (separately for coins on our feed, which get the sub-minute sizes). Null until
  // read from localStorage, so the first fetch is the remembered one.
  const [lineRangeOther, setLineRangeOther] = useState<LineRange | null>(null);
  const [lineRangePulse, setLineRangePulse] = useState<LineRange>("LIVE");
  const [candleTfPulse, setCandleTfPulse] = useState<CandleTf>("1s");
  const [candleTfOther, setCandleTfOther] = useState<CandleTf>("15m");
  useEffect(() => {
    try {
      const r = localStorage.getItem(LS_RANGE);
      const p = localStorage.getItem(LS_TF_PULSE);
      const o = localStorage.getItem(LS_TF_OTHER);
      if (isCandleTf(p) && PULSE_CANDLE_TFS.some((t) => t.value === p)) setCandleTfPulse(p);
      if (isCandleTf(o) && OTHER_CANDLE_TFS.some((t) => t.value === o)) setCandleTfOther(o);
      if (localStorage.getItem(LS_CHART_TYPE) === "line") setChartTypeState("line");
      const rp = localStorage.getItem(LS_RANGE_PULSE);
      if (PULSE_LINE_RANGES.some((x) => x.value === rp)) setLineRangePulse(rp as LineRange);
      setLineRangeOther(isLineRange(r) && LINE_RANGES.some((x) => x.value === r) ? r : "1D");
    } catch {
      setLineRangeOther("1D");
    }
  }, []);
  const [majorQuote, setMajorQuote] = useState<MajorQuote | null>(null);
  const [solUsd, setSolUsd] = useState(0);
  // State for dashboard token data (from Birdeye API)
  const [dashboardToken, setDashboardToken] = useState<PulseTokenData | null>(null);
  const [dashboardTokenLoading, setDashboardTokenLoading] = useState(false);
  const tradesIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const tokenDataIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const socketRef = useRef<Socket | null>(null);
  // Real USD-per-SOL rate, derived from the token snapshot (the API computes it with
  // the live SOL price). Cached so the socket trade handler never falls back to 200.
  const solRateRef = useRef<number | null>(null);
  // Once a fill's market-cap level is resolved it is never recomputed, see the
  // comment in the avgEntry/avgExit memo. Keyed by trade signature.
  const frozenCapRef = useRef<Map<string, number>>(new Map());
  // Flips once, the first time a real USD/SOL rate arrives. Lets the average lines
  // compute exactly once more instead of watching a ref they cannot react to.
  const [solRateReady, setSolRateReady] = useState(false);

  // Volume-weighted average entry and exit, drawn as horizontal lines on the chart.
  // Weighted by TOKEN amount, not trade count, so one big fill moves the line more
  // than several dust fills, that is what an average cost basis means.
  //
  // The log stores SOL in/out and the token amount, so price is solAmount/tokenAmount.
  // The chart's y-axis is market cap in USD, so the level is that price converted to
  // USD (solRateRef) and multiplied by supply.
  const { avgEntry, avgExit } = useMemo(() => {
    const source = isDemo
      ? demoTrades.filter((t) => t.mint === address)
      // Rows written before the wallet connected have no `wallet`, don't drop them.
      : loggedTrades.filter(
          (t) => t.mint === address && (!userWallet || !t.wallet || t.wallet === userWallet)
        );
    if (!source.length) return { avgEntry: null, avgExit: null };

    // Price a fill AT THE CHART'S OWN MARKET CAP.
    //
    // solAmount/tokenAmount is the EXECUTED price, it carries slippage and the 1%
    // fee, and converting it needs a USD/SOL rate from the moment of the trade that
    // we never stored. Both errors push the level off the candles, so the line could
    // not sit where the fill visibly happened. The candle covering the fill is already
    // in the exact units the chart plots, so read the level straight off it and no
    // conversion is involved at all.
    //
    // THE LEVEL MUST NOT MOVE ONCE SET. Reading it from the nearest candle means that,
    // for a fill you just made, the nearest candle is the LIVE one, and its `close`
    // tracks the price until the candle closes, dragging the line along with it. Two
    // defences, in order:
    //   1. `capUsd`, stamped onto the trade at execution time. Exact, and immune by
    //      construction. Every new fill has it.
    //   2. For fills logged before that existed: resolve from candles ONCE and freeze
    //      it in a ref. A frozen approximation beats a level that crawls.
    const candles = ohlcv;
    const candleCap = (ts: number): number | null => {
      if (!candles.length) return null;
      let best = candles[0];
      let bestGap = Math.abs(candles[0].timestamp - ts);
      for (const c of candles) {
        const gap = Math.abs(c.timestamp - ts);
        if (gap < bestGap) { bestGap = gap; best = c; }
      }
      // A fill far outside the loaded window has no candle to sit on.
      if (bestGap > 10 * 60 * 1000) return null;
      return best.close * chartSupply;
    };
    // Fall back to the executed price when the fill predates the loaded history.
    // NOTE declared before capForTrade, which calls it, a const arrow referenced
    // above its own declaration is a runtime TDZ crash that tsc will not catch.
    const rate = solRateRef.current || 0;
    const executedCap = (t: { solAmount: number; tokenAmount: number }) =>
      rate > 0 && t.tokenAmount > 0 ? (t.solAmount / t.tokenAmount) * rate * chartSupply : null;

    const frozen = frozenCapRef.current;
    const capForTrade = (t: { ts: number; solAmount: number; tokenAmount: number; capUsd?: number }, key: string) => {
      if (t.capUsd && t.capUsd > 0) return t.capUsd;
      const cached = frozen.get(key);
      if (cached !== undefined) return cached;
      const resolved = candleCap(t.ts) ?? executedCap(t);
      // Only freeze a real answer; null means "history hasn't loaded yet", which we
      // want to retry on the next render rather than cache forever.
      if (resolved && resolved > 0) frozen.set(key, resolved);
      return resolved;
    };

    // Track the CURRENT position: selling out closes the book, the next buy starts
    // a fresh average. A sell never moves the entry line.
    let qty = 0;
    let buyCap = 0, buyQty = 0;
    let sellCap = 0, sellQty = 0;

    for (const t of [...source].sort((a, b) => a.ts - b.ts)) {
      if (!(t.tokenAmount > 0) || !(t.solAmount > 0)) continue;
      // Stable identity so the frozen level survives re-renders and snapshot churn.
      const key = (t as { signature?: string }).signature || `${t.side}:${t.ts}:${t.tokenAmount}`;
      const cap = capForTrade(t, key);
      if (!cap || !isFinite(cap) || cap <= 0) continue;
      if (t.side === "buy") {
        if (qty <= 1e-9) { buyCap = 0; buyQty = 0; sellCap = 0; sellQty = 0; }
        qty += t.tokenAmount;
        buyCap += cap * t.tokenAmount;   // weighted by size
        buyQty += t.tokenAmount;
      } else {
        qty -= t.tokenAmount;
        sellCap += cap * t.tokenAmount;
        sellQty += t.tokenAmount;
        if (qty < 1e-9) qty = 0;
      }
    }

    return {
      avgEntry: buyQty > 0 ? buyCap / buyQty : null,
      // No sells in this position -> no exit line.
      avgExit: sellQty > 0 ? sellCap / sellQty : null,
    };
    // ohlcv is in here because the level is read off it, but past candles never change,
    // so the value is stable once the history has loaded.
  }, [isDemo, demoTrades, loggedTrades, address, userWallet, solRateReady, ohlcv, chartSupply]);

  useEffect(() => {
    const p = pulseToken as any;
    if (!p) return;
    const rate = p.marketCapSol > 0 ? p.marketCap / p.marketCapSol
               : (p.priceSol > 0 ? p.price / p.priceSol : 0);
    if (rate && isFinite(rate) && rate > 0) {
      solRateRef.current = rate;
      if (!solRateReady) setSolRateReady(true);
    }
  }, [pulseToken]);

  // Coins our feed carries get the sub-minute candle sizes and live socket ticks.
  const liveCoin = fromPulse || servedByPulse;
  const candleTf: CandleTf = liveCoin ? candleTfPulse : candleTfOther;
  // Null until the remembered chips are read, so the first fetch is the right one.
  const lineRange: LineRange | null = lineRangeOther == null ? null : liveCoin ? lineRangePulse : lineRangeOther;
  // What the chart shows, as a ref so the live socket handlers can read it WITHOUT
  // the socket effect depending on it, otherwise every chip tap tears down and
  // reopens the WebSocket, and each fresh connection is another chance to hit a
  // reset. The connection should live as long as the coin is open.
  // `lineMs` is the spacing of the line's points, from the chart answer.
  const liveChartRef = useRef<{ mode: ChartType; tf: CandleTf; lineMs: number }>({ mode: "candle", tf: "1s", lineMs: 60_000 });
  useEffect(() => {
    liveChartRef.current = { ...liveChartRef.current, mode: chartType, tf: candleTf };
  }, [chartType, candleTf]);

  useEffect(() => {
    setHasMounted(true);
  }, []);

  // LIVE: WebSocket subscription for real-time trades and OHLCV (Pulse tokens only)
  useEffect(() => {
    if (!address || !servedByPulse) return;

    // Reuse the ONE shared realtime socket (the same connection the pulse feed uses)
    // instead of opening a second one. New connection handshakes to the box get reset;
    // an already-established WebSocket survives, so piggybacking on it is what keeps
    // the chart live-updating on client-side navigation (not just on a full reload).
    const socket = ensureRealtimeSocket();
    socketRef.current = socket;

    const subscribe = () => {
      console.log(`🔌 Subscribing to live trades for token ${address.slice(0, 8)}...`);
      socket.emit("subscribe:token", { address });
    };
    // If the shared socket is already connected (the common navigation case), the
    // "connect" event won't fire again, subscribe right now.
    if (socket.connected) subscribe();
    socket.on("connect", subscribe);

    // LIVE: Handle real-time trade events. A hyped final-stretch / migrated coin fires
    // 50-100 trades/sec; doing a React render per trade blocks the main thread, the
    // socket misses its heartbeat, and the server drops it (that was the disconnect).
    // So buffer EVERY trade and flush the whole batch once per animation frame, nothing
    // is dropped, and there's one render per frame no matter how fast the trades come.
    type TradeMsg = { mint: string; type: string; tokenAmount: number; solAmount: number; marketCapSol: number; marketCap?: number; priceUsd?: number; solPrice?: number; volume24h?: number; liquidity?: number; trader: string; signature: string; timestamp: number };
    const pendingTrades: TradeMsg[] = [];
    let flushRaf: number | null = null;

    const processTrade = (data: TradeMsg) => {
      // Add new trade to the top of the list. Use the REAL SOL price the API sent
      // (fall back to 200 only if an old build omits it), hardcoding it made the
      // market cap flicker to the wrong multiple on every trade.
      const rate = data.solPrice || solRateRef.current || 0;
      const solPrice = rate || 200; // last resort, only for a single trade row's USD
      const priceUsd = data.priceUsd ?? (data.tokenAmount > 0 ? (data.solAmount * solPrice) / data.tokenAmount : 0);
      const totalValueUsd = data.solAmount * solPrice;

      const newTrade: Trade = {
        txHash: data.signature,
        timestamp: data.timestamp,
        type: data.type as "buy" | "sell",
        wallet: data.trader,
        tokenAmount: data.tokenAmount.toString(),
        tokenAmountUsd: totalValueUsd,
        otherAmount: data.solAmount.toString(),
        otherSymbol: "SOL",
        otherAmountUsd: totalValueUsd,
        priceUsd: priceUsd,
        totalValueUsd: totalValueUsd,
      };

      setTrades((prev) => [newTrade, ...prev].slice(0, 50));

      // Update token market cap using functional update to avoid stale closure.
      // Prefer the USD value the API computed with the live SOL price.
      // Only update with a POSITIVE value, a bad feed trade can emit marketCap:0
      // (?? doesn't catch 0), which would nuke the displayed cap to $0. Ignore those
      // and keep the last good number instead.
      const feedMc = (data.marketCap && data.marketCap > 0)
        ? data.marketCap
        : (rate > 0 && data.marketCapSol > 0 ? data.marketCapSol * rate : null);
      if (feedMc && feedMc > 0) {
        setPulseToken((prev) => prev ? {
          ...prev,
          marketCap: feedMc,
          // price and marketCapSol MUST move with marketCap. The swap widget derives
          // the live SOL price as price * marketCapSol / marketCap, so updating only
          // marketCap left the other two stale and drove that ratio the WRONG WAY -
          // PnL drifted opposite to the actual price instead of tracking it.
          price: (priceUsd && priceUsd > 0) ? priceUsd : prev.price,
          marketCapSol: (data.marketCapSol && data.marketCapSol > 0) ? data.marketCapSol : (prev as any).marketCapSol,
          // Live volume + liquidity from the feed (only overwrite with real values).
          volume24h: (data.volume24h && data.volume24h > 0) ? data.volume24h : prev.volume24h,
          liquidity: (data.liquidity && data.liquidity > 0) ? data.liquidity : prev.liquidity,
        } : null);
      }

      // LIVE chart: tick the current candle from this trade. The feed emits no
      // ohlcv:update, so we build the live candle from the trade stream, works
      // on every timeframe with no polling.
      // The fetched candles are in USD price (chart renders close * supply as the
      // dollar market cap), so the live tick MUST use the USD price too. Using
      // priceSol (solAmount/tokenAmount) is ~73x smaller and collapses/freezes the
      // candle. priceUsd was already computed above from data.priceUsd.
      if (data.tokenAmount > 0 && data.solAmount > 0 && priceUsd > 0) {
        // Candles fold into their own size; the line moves its last point, and adds
        // one once a point's worth of time has passed.
        const view = liveChartRef.current;
        const intervalMs = (view.mode === "line" ? view.lineMs : CANDLE_TF_MS[view.tf]) || 250;
        // Bucket by RECEIVE time to match the server's receive-time fine candles,
        // so live ticks line up with the fetched history and give sub-second detail.
        const ts = Date.now();
        const bucket = Math.floor(ts / intervalMs) * intervalMs;
        setOhlcv((prev) => {
          if (prev.length === 0) return prev;
          const last = prev[prev.length - 1];
          // Reject absurd ticks (a bad trade > 20x or < 5% of the last close) so a
          // single garbage event can't spike or nuke the candle. Same units now (USD).
          if (last.close > 0 && (priceUsd > last.close * 20 || priceUsd < last.close * 0.05)) return prev;
          // A newer 1s bucket → open a fresh candle. Otherwise (same bucket OR a
          // few seconds of block-time jitter, common with PROCESSED commitment)
          // update the current live candle, never drop the trade, so the chart
          // always ticks on every trade.
          if (bucket > last.timestamp) {
            // high/low must span the connected open as well as the trade price -
            // with open taken from the previous close they are rarely equal, and a
            // body outside [low, high] renders past the top of the y-axis.
            return [...prev, {
              timestamp: bucket,
              open: last.close,
              high: Math.max(priceUsd, last.close),
              low: Math.min(priceUsd, last.close),
              close: priceUsd,
              volume: data.solAmount,
            }];
          }
          const u = [...prev];
          u[u.length - 1] = {
            ...last,
            high: Math.max(last.high, priceUsd),
            low: Math.min(last.low, priceUsd),
            close: priceUsd,
            volume: (last.volume || 0) + data.solAmount,
          };
          return u;
        });
      }
    };

    // Flush all buffered trades in one frame. React 18 batches the setState calls made
    // in this loop into a SINGLE re-render, so 100 buffered trades cost one render, not
    // 100. Every trade is still applied in order (list, market cap, candle fold).
    const flushTrades = () => {
      flushRaf = null;
      const batch = pendingTrades.splice(0, pendingTrades.length);
      for (const d of batch) processTrade(d);
    };

    const onTrade = (data: TradeMsg) => {
      if (data.mint !== address) return;
      pendingTrades.push(data);
      // Bound the buffer so a backgrounded tab (rAF paused) can't accumulate forever;
      // trades that scroll off while you're not looking don't matter, the newest do.
      if (pendingTrades.length > 300) pendingTrades.splice(0, pendingTrades.length - 300);
      if (flushRaf == null) flushRaf = requestAnimationFrame(flushTrades);
    };
    socket.on("trade", onTrade);

    // LIVE: Handle real-time OHLCV candle updates (1-second candles)
    const onOhlcv = (data: { mint: string; candle: { timestamp: number; open: number; high: number; low: number; close: number; volume: number } }) => {
      if (data.mint !== address) return;
      // Live candles apply to every sub-minute tier, not just 1s, the coarser ones
      // fold trades into their own bucket via CANDLE_TF_MS. Never on the line.
      const view = liveChartRef.current;
      if (view.mode !== "candle" || !["1s", "5s", "15s"].includes(view.tf)) return;

      setOhlcv((prev) => {
        const lastCandle = prev[prev.length - 1];
        if (!lastCandle) return [data.candle];

        // The socket forwards the RAW aggregator candle, whose open is simply the
        // first trade price in the bucket. The HTTP history is continuity-corrected
        // server-side (each bar opens where the last closed), so appending the raw
        // candle re-introduced the gaps the fetch had just removed, which is why
        // the chart looked right after a refresh and drifted apart while live.
        // Connect it here, exactly like the per-trade path above already does.
        if (lastCandle.timestamp === data.candle.timestamp) {
          // Same bucket: keep the open we already connected, let the rest move.
          const updated = [...prev];
          updated[updated.length - 1] = { ...data.candle, open: lastCandle.open };
          return updated;
        }
        const open = lastCandle.close;
        return [
          ...prev,
          // Widen the wick to cover the joined open, otherwise the body can sit
          // outside [low, high], KLineChart builds the y-axis range from low/high
          // alone, so such a bar renders past the top of the scale.
          {
            ...data.candle,
            open,
            high: Math.max(data.candle.high, open),
            low: Math.min(data.candle.low, open),
          },
        ];
      });
    };
    socket.on("ohlcv:update", onOhlcv);

    return () => {
      // Leave only THIS token's room + handlers, never disconnect the shared socket
      // (the pulse feed and other views ride the same connection).
      socket.emit("unsubscribe:token", { address });
      socket.off("connect", subscribe);
      socket.off("trade", onTrade);
      socket.off("ohlcv:update", onOhlcv);
      if (flushRaf != null) cancelAnimationFrame(flushRaf);
      socketRef.current = null;
    };
    // NOTE: Do NOT include pulseToken in deps - it changes every second from polling
    // which would cause reconnection loop. We access it via closure in event handlers.
    // The chart mode and size are intentionally NOT deps, the handlers read them via liveChartRef
    // so switching timeframes never tears down the live connection.
  }, [address, servedByPulse]);

  const { tokens, fetchTokens } = useTokenStore();
  const { getTokenByAddress, fetchTokenOHLCV } = usePulseStore();

  const storeToken = useMemo(
    () => tokens.find((t) => t.address === address),
    [tokens, address]
  );

  const cachedPulseToken = useMemo(
    () => (hasMounted ? getTokenByAddress(address) : undefined),
    [getTokenByAddress, address, hasMounted]
  );

  // Majors: name and logo are known up front, numbers come from CoinGecko.
  const majorToken = useMemo<PulseTokenData | null>(
    () =>
      major
        ? {
            address,
            symbol: major.symbol,
            name: major.name,
            logoUri: major.logo,
            price: majorQuote?.price ?? 0,
            priceChange24h: majorQuote?.change24h ?? 0,
            volume24h: majorQuote?.volume24h ?? 0,
            liquidity: 0,
            marketCap: majorQuote?.marketCap ?? 0,
            txCount: 0,
            createdAt: 0,
          }
        : null,
    [major, majorQuote, address]
  );

  // For Pulse tokens: ALWAYS prefer freshly fetched pulseToken (from API) over cached data
  // Cached data (storeToken, cachedPulseToken) may have stale prices/market cap
  // For Dashboard tokens: ALWAYS prefer dashboardToken (fresh Birdeye data) over storeToken (stale DB data)
  const token = major
    ? majorToken
    : fromPulse
    ? (pulseToken || storeToken || cachedPulseToken)
    : (dashboardToken || storeToken);

  // Socials for coins whose source has none (dex coins opened from the feed path):
  // /api/tokens fills them from DexScreener. Once per coin.
  const [extraSocials, setExtraSocials] = useState<{ address: string; twitter?: string; telegram?: string; website?: string } | null>(null);
  const hasSocials = !!(token?.twitter || token?.telegram || token?.website);
  useEffect(() => {
    if (major || !token || hasSocials || extraSocials?.address === address) return;
    let off = false;
    fetch(`/api/tokens/${address}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (off) return;
        setExtraSocials({ address, twitter: d?.twitter || undefined, telegram: d?.telegram || undefined, website: d?.website || undefined });
      })
      .catch(() => {});
    return () => { off = true; };
  }, [major, address, !!token, hasSocials, extraSocials?.address]);

  // About text from the coin's launch tweet, for coins with no description. Once per
  // coin, only when its page is opened (the route's only caller).
  const [tweetAbout, setTweetAbout] = useState<{ address: string; about: string | null } | null>(null);
  const hasDescription = !!token?.description?.trim();
  useEffect(() => {
    if (major || !token || hasDescription || tweetAbout?.address === address) return;
    let off = false;
    fetch(`/api/coin-about/${address}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!off) setTweetAbout({ address, about: typeof d?.about === "string" && d.about.trim() ? d.about.trim() : null });
      })
      .catch(() => {});
    return () => { off = true; };
  }, [major, address, !!token, hasDescription, tweetAbout?.address]);

  // The chart's supply, once per coin, from the same numbers as the market cap above
  // it, so the line ends on the figure in the header. Within 2% of 1B is a pump.fun
  // mint and rounding.
  useEffect(() => {
    if (major || derivedSupply?.address === address) return;
    const mc = token?.marketCap ?? 0;
    const px = token?.price ?? 0;
    if (!(mc > 0) || !(px > 0)) return;
    let s = mc / px;
    if (!isFinite(s) || s <= 0) return;
    if (Math.abs(s / PUMP_FUN_SUPPLY - 1) < 0.02) s = PUMP_FUN_SUPPLY;
    setDerivedSupply({ address, supply: s });
  }, [major, address, token?.marketCap, token?.price, derivedSupply]);

  // Fetch dashboard token from Birdeye API (for non-pulse tokens)
  // ALWAYS fetch fresh data - don't skip if storeToken exists (it has stale DB data)
  const fetchDashboardToken = useCallback(async () => {
    if (dashboardTokenLoading || dashboardToken) return;

    setDashboardTokenLoading(true);
    try {
      const response = await fetch(`/api/tokens/${address}`);
      if (response.ok) {
        const data = await response.json();
        // Map Birdeye token data to PulseTokenData format
        setDashboardToken({
          address: data.address,
          symbol: data.symbol,
          name: data.name,
          logoUri: data.logoUri,
          price: data.price || 0,
          priceChange24h: data.priceChange24h || 0,
          volume24h: data.volume24h || 0,
          liquidity: data.liquidity || 0,
          marketCap: data.marketCap || 0,
          txCount: 0,
          createdAt: data.createdAt ? new Date(data.createdAt).getTime() : Date.now(),
          // Present only when the answer came from the DexScreener fallback.
          description: data.description || undefined,
          twitter: data.twitter || undefined,
          telegram: data.telegram || undefined,
          website: data.website || undefined,
        });
      }
    } catch (error) {
      console.error("Failed to fetch dashboard token:", error);
    } finally {
      setDashboardTokenLoading(false);
    }
  }, [address, dashboardTokenLoading, dashboardToken]);

  // Fetch pulse token from Pulse API (for pump.fun tokens)
  // Called on initial load and periodically for real-time price/market cap updates
  const fetchPulseToken = useCallback(async (isPolling = false) => {
    // Only block concurrent fetches on initial load, not polling
    if (!isPolling && pulseTokenLoading) return;

    if (!isPolling) setPulseTokenLoading(true);
    try {
      const response = await fetch(`/api/pulse/token/${address}`);
      if (response.ok) {
        const data = await response.json();
        // Keep the last known logo sticky, the 1s poll sometimes returns a
        // response without logoUri (feed hiccup / fallback source), and replacing
        // the whole object would blank the image a second after it loaded.
        setPulseToken((prev: any) =>
          prev ? { ...data, logoUri: data.logoUri || prev.logoUri } : data
        );
      }
    } catch (error) {
      console.error("Failed to fetch pulse token:", error);
    } finally {
      if (!isPolling) setPulseTokenLoading(false);
    }
  }, [address, pulseTokenLoading]);

  useEffect(() => {
    if (tokens.length === 0) {
      fetchTokens();
    }
  }, [tokens.length, fetchTokens]);

  // Fetch token data based on source with periodic polling for real-time updates
  useEffect(() => {
    if (!address || major) return;

    if (fromPulse) {
      // Price/chart/trades ride the WebSocket; the stats under the chart (fees,
      // liquidity, counts) only come from this endpoint, so refresh it every 2s
      // while the page is visible or they freeze at whatever they were on open.
      fetchPulseToken(false);
      tokenDataIntervalRef.current = setInterval(() => {
        if (document.visibilityState === "visible") fetchPulseToken(true);
      }, 2000);
    } else {
      // For Dashboard tokens, fetch fresh data from Birdeye API (no polling needed)
      fetchDashboardToken();
      // Birdeye has no fee data; the pulse record does (pump coins opened from a
      // link or the homepage, not from Pulse), so read the fees from it.
      fetchPulseToken(false);
    }

    return () => {
      if (tokenDataIntervalRef.current) {
        clearInterval(tokenDataIntervalRef.current);
        tokenDataIntervalRef.current = null;
      }
    };
  }, [address, fromPulse]); // Note: intentionally exclude fetchPulseToken/fetchDashboardToken to avoid infinite loops

  // Chart history, one request per chip. Line: the chosen range, ending now. Candles:
  // the newest 1000 of the chosen size, older ones paged in as the user pans left
  // (loadOlder). /api/chart picks the source (our feed, Birdeye, Binance for majors)
  // and says whether the coin is on our live feed.
  const chartQuery = !lineRange
    ? null
    : chartType === "line"
      ? `mode=line&range=${lineRange}`
      : `mode=candle&tf=${candleTf}`;
  useEffect(() => {
    if (!address || !chartQuery) return; // wait for the remembered chips
    // A slower answer for the chip the user just left must not land on this one.
    let cancelled = false;
    setOhlcv([]);
    setChartLoading(true);
    fetchChart(address, chartQuery)
      .then((j) => {
        if (cancelled) return;
        if (j.live && !major && !servedByPulseRef.current) {
          // Our feed has this coin, so the live socket is worth subscribing to. It
          // also gets the sub-minute sizes; keep the size on screen if it has one.
          servedByPulseRef.current = true;
          setServedByPulse(true);
          setCandleTfPulse((p) => (PULSE_CANDLE_TFS.some((t) => t.value === candleTfOther) ? candleTfOther : p));
        }
        if (j.interval && j.interval > 0) liveChartRef.current = { ...liveChartRef.current, lineMs: j.interval * 1000 };
        setOhlcv(Array.isArray(j.data) ? j.data : []);
      })
      .catch((err) => {
        if (!cancelled) console.error("Failed to fetch chart:", err);
      })
      .finally(() => {
        if (!cancelled) setChartLoading(false);
      });
    // Fetch ONCE per coin and chip. Live ticks arrive over the WebSocket.
    return () => {
      cancelled = true;
    };
    // candleTfOther is read only to carry the size over when the coin turns out live.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, chartQuery, major]);

  const loadOlder = useCallback(
    async (beforeMs: number): Promise<OHLCV[]> => {
      const j = await fetchChart(address, `mode=candle&tf=${candleTf}&before=${Math.floor(beforeMs)}`);
      return Array.isArray(j.data) ? j.data : [];
    },
    [address, candleTf]
  );

  // A coin launched in demo has no socket feed: redraw its candles and trades
  // locally after each paper trade on it.
  const isDemoCoin = useDemoStore((s) => s.isDemo && !!s.launches?.[address]);
  const demoCoinTradeCount = isDemoCoin ? demoTrades.filter((t) => t.mint === address).length : 0;
  useEffect(() => {
    if (!isDemoCoin || !demoCoinTradeCount) return;
    if (chartType === "candle") {
      fetch(`/api/pulse/ohlcv/${address}?timeframe=${candleTf}`)
        .then((r) => r.json())
        .then((j) => { if (j?.data?.length) setOhlcv(j.data); })
        .catch(() => {});
    }
    fetch(`/api/pulse/trades/${address}?limit=50`)
      .then((r) => r.json())
      .then((j) => setTrades(j?.trades || []))
      .catch(() => {});
  }, [isDemoCoin, demoCoinTradeCount, address, chartType, candleTf]);

  // Seed recent trades ONCE from REST; live trades arrive over the WebSocket
  // ("trade" events) and accumulate. Do NOT poll/replace, that was overwriting
  // the socket-accumulated list every 2s and clearing it back to 1-2 rows.
  useEffect(() => {
    if (!address || major) return;
    let cancelled = false;
    setTradesLoading(true);
    (async () => {
      try {
        const response = await fetch(`/api/pulse/trades/${address}?limit=50`);
        if (response.ok && !cancelled) {
          const data = await response.json();
          // Merge with whatever the socket already delivered (it can beat this fetch,
          // and replacing-only-when-empty then threw the whole history away).
          const hist: Trade[] = data.trades || [];
          setTrades((prev) => {
            const seen = new Set(prev.map((t) => t.txHash).filter(Boolean));
            const merged = [...prev, ...hist.filter((t) => !t.txHash || !seen.has(t.txHash))];
            return merged.sort((a, b) => b.timestamp - a.timestamp);
          });
        }
      } catch (err) {
        console.error("Failed to fetch trades:", err);
      } finally {
        if (!cancelled) setTradesLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [address]);

  // SOL rate for every other coin, so the swap widget can value a position whose
  // snapshot has no SOL market cap.
  useEffect(() => {
    if (major) return;
    let alive = true;
    const load = () =>
      fetch("/api/tickers")
        .then((r) => r.json())
        .then((d: { symbol: string; price: number }[]) => {
          const p = Array.isArray(d) ? Number(d.find((q) => q.symbol === "SOL")?.price) : 0;
          if (alive && p > 0) setSolUsd(p);
        })
        .catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [major]);

  // Majors: quotes every minute from CoinGecko (their chart comes from /api/chart).
  useEffect(() => {
    if (!major) return;
    let alive = true;
    const load = () =>
      fetch("/api/majors")
        .then((r) => r.json())
        .then((d: MajorQuote[]) => {
          if (!alive || !Array.isArray(d)) return;
          setMajorQuote(d.find((q) => q.symbol === major.symbol) ?? null);
          setSolUsd(d.find((q) => q.symbol === "SOL")?.price ?? 0);
        })
        .catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [major]);

  const [copied, setCopied] = useState(false);

  const handleCopyAddress = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      // Fallback for older browsers
      const textArea = document.createElement("textarea");
      textArea.value = address;
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand("copy");
      document.body.removeChild(textArea);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const logo = getTokenLogoUrl(token?.logoUri, address);
  // Coins our feed carries trade live; majors trade through Jupiter (not SOL itself).
  const live = fromPulse || servedByPulse;
  // Search's Recent list: this coin, once its name is known.
  useEffect(() => {
    if (!token?.symbol) return;
    recordRecentCoin({ mint: address, symbol: token.symbol, name: token.name || token.symbol, logo, source: major ? "major" : live ? "pulse" : "dex" });
  }, [address, token?.symbol, token?.name, logo, major, live]);
  const tradable = live || (!!major && major.symbol !== "SOL");
  const heroReady = major ? (majorQuote?.price ?? 0) > 0 : !!token;
  const hero = major ? fullUsd(token?.price ?? 0) : usd(token?.marketCap);
  const heroUnit = (v: number) => (v > 0 ? (major ? fullUsd(v) : usd(v)) : "$0.00");

  // The move under the hero: across the line's range when one is on screen (1D reads
  // the coin's own 24h figure), otherwise the last 24h. In the hero's unit, so a pump
  // coin's move is in market cap and a major's in price.
  const heroMove = (() => {
    const first = ohlcv[0]?.close ?? 0;
    const last = ohlcv[ohlcv.length - 1]?.close ?? 0;
    if (chartType === "line" && lineRange && lineRange !== "1D" && ohlcv.length >= 2 && first > 0 && last > 0) {
      return { pct: (last / first - 1) * 100, abs: Math.abs(last - first) * chartSupply, label: RANGE_NAME[lineRange] };
    }
    const pct = token?.priceChange24h ?? 0;
    const now = major ? token?.price ?? 0 : token?.marketCap ?? 0;
    return { pct, abs: pct > -100 ? Math.abs(now - now / (1 + pct / 100)) : 0, label: "Today" };
  })();

  // 1H / 1D / 1W / 1M. A period shows only when the loaded history reaches back that far.
  const dayChange = token?.priceChange24h;
  const perf = useMemo(() => {
    const out: { label: string; pct: number }[] = [];
    const last = ohlcv[ohlcv.length - 1]?.close ?? 0;
    const now = Date.now();
    for (const [label, ms] of PERIODS) {
      if (label === "1D") {
        if (heroReady && typeof dayChange === "number" && isFinite(dayChange)) out.push({ label, pct: dayChange });
        continue;
      }
      if (!(last > 0) || ohlcv.length < 2) continue;
      const cutoff = now - ms;
      if (ohlcv[0].timestamp > cutoff) continue;
      let then = 0;
      for (const c of ohlcv) {
        if (c.timestamp > cutoff) break;
        then = c.close;
      }
      if (then > 0) out.push({ label, pct: (last / then - 1) * 100 });
    }
    return out;
  }, [ohlcv, dayChange, heroReady]);

  // Holder count for coins on our feed (the same book the Holders tab reads), once per coin.
  const [holderCount, setHolderCount] = useState<{ address: string; n: number } | null>(null);
  useEffect(() => {
    if (!live || !address) return;
    let alive = true;
    fetch(`/api/pulse/holders/${address}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { holderCount?: number } | null) => {
        if (alive && d && typeof d.holderCount === "number" && d.holderCount > 0) setHolderCount({ address, n: d.holderCount });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [live, address]);

  // What the wallet holds of this coin: the paper wallet in demo, the chain otherwise
  // (the balance endpoint the swap widget and useWalletValue read).
  const demoPositions = useDemoStore((s) => s.positions);
  const demoSol = useDemoStore((s) => s.solBalance);
  const [heldOnChain, setHeldOnChain] = useState<{ key: string; amount: number } | null>(null);
  useEffect(() => {
    if (isDemo || !userWallet || !address) return;
    const key = `${userWallet}:${address}`;
    const isSol = major?.symbol === "SOL";
    let alive = true;
    const load = () =>
      fetch(`/api/trading/balance?address=${userWallet}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((b: { sol?: { uiBalance?: number }; tokens?: { mint: string; uiBalance: number }[] } | null) => {
          if (!alive || !b) return;
          const amount = isSol ? b.sol?.uiBalance ?? 0 : b.tokens?.find((t) => t.mint === address)?.uiBalance ?? 0;
          setHeldOnChain({ key, amount });
        })
        .catch(() => {});
    load();
    // A fill just landed: read again once the chain has it.
    const soon = setTimeout(load, 4000);
    const t = setInterval(() => { if (document.visibilityState === "visible") load(); }, 30_000);
    return () => { alive = false; clearTimeout(soon); clearInterval(t); };
  }, [isDemo, userWallet, address, major, loggedTrades.length]);

  // Line: ranges. Candles: sizes, sub-minute ones only for coins on our feed.
  const timeframes: readonly { value: string; label: string }[] =
    chartType === "line" ? (liveCoin ? PULSE_LINE_RANGES : LINE_RANGES) : liveCoin ? PULSE_CANDLE_TFS : OTHER_CANDLE_TFS;
  const activeTf: string | null = chartType === "line" ? lineRange : candleTf;
  const pickTf = (v: string) => {
    try {
      if (chartType === "line") {
        if (!isLineRange(v)) return;
        if (liveCoin) setLineRangePulse(v);
        else setLineRangeOther(v);
        localStorage.setItem(liveCoin ? LS_RANGE_PULSE : LS_RANGE, v);
      } else if (isCandleTf(v)) {
        if (liveCoin) setCandleTfPulse(v);
        else setCandleTfOther(v);
        localStorage.setItem(liveCoin ? LS_TF_PULSE : LS_TF_OTHER, v);
      }
    } catch {}
  };
  // The chart's axis timeframe: the candle size, or the label granularity of a range.
  const axisTf: ChartTf = chartType === "line" ? RANGE_AXIS_TF[lineRange ?? "1D"] : candleTf;

  type FeeData = { feesPaidSol?: number; feesPrioritySol?: number; feesBribeSol?: number; feesPlatformSol?: number } | null;
  const feeData = (typeof (token as FeeData)?.feesPaidSol === "number" ? token : pulseToken) as FeeData;
  const feesPaid = feeData?.feesPaidSol;
  const feeRows = typeof feeData?.feesPrioritySol === "number"
    ? [
        ["Priority", feeData.feesPrioritySol],
        ["Bribe", feeData.feesBribeSol ?? 0],
        ["Platform", feeData.feesPlatformSol ?? 0],
      ] as const
    : null;
  const pulseData = token as PulseTokenData | null;
  const headerTax = major ? null : polyxTax(pulseData);
  const swapProps = {
    defaultOutputMint: address,
    outputSymbol: token?.symbol || "TOKEN",
    outputDecimals: major?.decimals ?? 6,
    outputImage: logo || undefined,
    currentPriceSol: major
      ? (solUsd > 0 && token?.price ? token.price / solUsd : 0)
      : (pulseData?.marketCapSol && token?.marketCap && token?.price
          ? (token.price * pulseData.marketCapSol) / token.marketCap
          // Coins without a SOL market cap in their data (migrated, outside the feed):
          // USD price over the SOL rate. Without this the widget valued holdings and
          // PnL at 0.
          : solUsd > 0 && token?.price ? token.price / solUsd : 0),
    // Stamped on each fill in the chart's y-axis unit (see chartSupply).
    currentMarketCapUsd: major ? (token?.price || 0) : (token?.marketCap || 0),
    isGraduated: major ? true : pulseData?.complete === true || pulseData?.destination === "pumpswap",
    launchpad: major ? undefined : pulseData?.launchpad,
  };

  // Your position: value and amount from the balance; average entry and profit from
  // this wallet's own fills (the swap widget's numbers), only when there are some.
  const heldAmount = isDemo
    ? major?.symbol === "SOL" ? demoSol : demoPositions[address]?.uiAmount ?? 0
    : heldOnChain?.key === `${userWallet}:${address}` ? heldOnChain.amount : 0;
  const position = (() => {
    if (!(heldAmount > 0) || !token) return null;
    const value = heldAmount * (token.price || 0);
    const fills = isDemo
      ? demoTrades.filter((t) => t.mint === address)
      : loggedTrades.filter((t) => t.mint === address && (!userWallet || t.wallet === userWallet));
    const priceSol = swapProps.currentPriceSol;
    const p = fills.length && priceSol > 0 && solUsd > 0 ? tokenPnl(fills, priceSol) : null;
    const hasBasis = !!p && p.bought > 0 && p.solSpent > 0;
    // The average in the hero's unit: entry market cap for pump coins, price for majors.
    const avg = hasBasis ? avgEntry ?? p!.avgBuyPrice * solUsd * chartSupply : null;
    return {
      value,
      amount: heldAmount,
      avg: avg && isFinite(avg) && avg > 0 ? avg : null,
      profit: hasBasis ? { usd: p!.totalPnl * solUsd, pct: p!.pnlPercent } : null,
    };
  })();

  // About: whatever this coin actually has, nothing padded with dashes.
  const createdAt = pulseToken?.createdAt && pulseToken.createdAt > 0 ? pulseToken.createdAt : 0;
  const supply = major ? 0 : derivedSupply?.address === address ? derivedSupply.supply : (pulseToken as { supply?: number } | null)?.supply ?? 0;
  const aboutStats = ([
    { label: "Market cap", value: usd(token?.marketCap) },
    { label: "Volume 24h", value: usd(token?.volume24h) },
    { label: "Holders", value: holderCount?.address === address ? holderCount.n.toLocaleString("en-US") : "–" },
    ...(major ? [] : [
      { label: "Liquidity", value: usd(token?.liquidity) },
      { label: "Supply", value: supply > 0 ? compactCount(supply) : "–" },
    ]),
    { label: "Created", value: createdAt ? createdText(createdAt) : "–" },
    ...(major ? [] : [
      { label: "Fees paid", value: typeof feesPaid === "number" ? `${feesPaid.toFixed(3)} SOL` : "–", rows: feeRows },
    ]),
  ] as { label: string; value: string; rows?: readonly (readonly [string, number])[] | null }[]).filter((s) => s.value !== "–");
  const [aboutOpen, setAboutOpen] = useState(false);
  const description = token?.description?.trim() || (!major && tweetAbout?.address === address ? tweetAbout.about || "" : "");
  const extra = extraSocials?.address === address ? extraSocials : null;
  const xUrl = token?.twitter || extra?.twitter;
  const webUrl = token?.website || extra?.website;
  const tgUrl = token?.telegram || extra?.telegram;
  const socials = [
    xUrl && { href: linkUrl(xUrl, "https://x.com/"), label: "X", icon: <XLogo className="h-4 w-4" /> },
    webUrl && { href: linkUrl(webUrl, "https://"), label: "Website", icon: <Globe className="h-[18px] w-[18px]" /> },
    tgUrl && { href: linkUrl(tgUrl, "https://t.me/"), label: "Telegram", icon: <Send className="h-[17px] w-[17px] -translate-x-px" /> },
  ].filter(Boolean) as { href: string; label: string; icon: ReactNode }[];
  const surface = isDark ? "bg-white/[0.04]" : "bg-black/[0.03]";

  const muted = isDark ? "text-white/40" : "text-black/45";
  // Trades / Holders / Bubbles; only coins from the live feed have a holder book. Buying
  // and selling live in the fixed bottom bar (TradeBar).
  const panelTabs = live ? (
    <div className={`mb-3 flex gap-1 rounded-full p-1 ${isDark ? "bg-white/[0.04]" : "bg-black/[0.04]"}`}>
      {([["trades", "Trades"], ["holders", "Holders"], ["bubbles", "Bubbles"]] as const).map(([v, l]) => (
        <button
          key={v}
          onClick={() => setPanel(v)}
          className={`flex-1 rounded-full py-1.5 text-xs font-medium transition-colors ${
            panel === v ? "bg-[#D4785A] text-white" : isDark ? "text-white/50 hover:text-white" : "text-black/50 hover:text-black"
          }`}
        >
          {l}
        </button>
      ))}
    </div>
  ) : null;
  const sidePanel = () =>
    panel === "trades"
        ? (
          <div className={`h-[420px] overflow-auto rounded-2xl border ${isDark ? "border-white/10" : "border-black/10"}`}>
            <TradesTable trades={trades} isLoading={tradesLoading} symbol={token?.symbol || "TOKEN"} isDark={isDark} />
          </div>
        )
        : panel === "holders"
          ? <HoldersPanel address={address} isDark={isDark} />
          : <BubblemapsFrame address={address} isDark={isDark} />;
  const skeleton = `animate-pulse ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`;

  return (
    <div
      className={`mx-auto w-full max-w-6xl ${isDark ? "text-white" : "text-gray-900"} ${
        live ? "md:grid md:grid-cols-[minmax(0,1fr)_320px] md:gap-8" : ""
      }`}
      // Room for the fixed Sell / Buy bar.
      style={{ paddingBottom: "calc(var(--sab) + 96px)" }}
    >
      <div className="min-w-0">
        {/* Header: back, the coin, the star */}
        <div className="grid grid-cols-[44px_minmax(0,1fr)_44px] items-center">
          <Link
            href={fromPulse ? "/pulse" : "/dashboard"}
            // Back to wherever the user came from; the href is only the fallback
            // for a direct link with no history.
            onClick={(e) => {
              if (window.history.length > 1) { e.preventDefault(); window.history.back(); }
            }}
            aria-label="Back"
            className={`press -ml-2.5 flex h-11 w-11 items-center justify-center rounded-full ${isDark ? "text-white/85" : "text-black/80"}`}
          >
            <ChevronLeft className="h-7 w-7" strokeWidth={2.2} />
          </Link>
          <div className="flex min-w-0 items-center justify-center gap-2">
            <div className={`relative h-7 w-7 shrink-0 overflow-hidden rounded-full ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`}>
              {logo && <Image src={logo} alt={token?.symbol || ""} fill className="object-cover" unoptimized />}
            </div>
            {token ? (
              <>
                <span className="truncate text-[17px] font-semibold">{token.symbol}</span>
                {headerTax && (
                  <span
                    title={polyxTaxTitle(headerTax)}
                    className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-semibold tabular-nums ${isDark ? "bg-white/10 text-white/75" : "bg-black/[0.06] text-black/65"}`}
                  >
                    {bpsPct(headerTax.totalBps)} tax
                  </span>
                )}
              </>
            ) : (
              <div className={`h-4 w-16 rounded ${skeleton}`} />
            )}
          </div>
          <div className="flex justify-end">
            {token && (
              <WatchStar
                mint={address}
                meta={{ symbol: token.symbol, name: token.name, logo }}
                className={`press -mr-2.5 flex h-11 w-11 items-center justify-center rounded-full ${isDark ? "text-white/70" : "text-black/55"}`}
              />
            )}
          </div>
        </div>

        {/* The number that matters: market cap for pump coins, price for majors */}
        <div className="mt-7">
          {heroReady ? (
            <>
              <div className="text-[40px] leading-[1.05] font-bold tracking-tight tabular-nums">{hero}</div>
              <div className="mt-2.5 flex items-center gap-2 text-[15px] font-medium tabular-nums">
                <span className={`inline-flex items-center gap-1.5 ${heroMove.pct >= 0 ? "text-up" : "text-down"}`}>
                  <MoveArrow up={heroMove.pct >= 0} />
                  {heroUnit(heroMove.abs)} ({pctText(heroMove.pct)})
                </span>
                <span className={muted}>{heroMove.label}</span>
              </div>
            </>
          ) : (
            <>
              <div className={`h-[42px] w-48 rounded-xl ${skeleton}`} />
              <div className={`mt-2.5 h-4 w-32 rounded ${skeleton}`} />
            </>
          )}
        </div>

        {/* Chart: big, edge to edge on phones, nothing on top of it */}
        <div className="mt-6 -mx-4 sm:mx-0 h-[50dvh] min-h-[300px] max-h-[560px] md:h-[58vh] md:max-h-[720px]">
          {view === "3d" ? (
            <Chart3D
              data={ohlcv}
              isLoading={chartLoading && ohlcv.length === 0}
              showMarketCap={!major}
              marketCap={major ? undefined : token?.marketCap}
              price={token?.price}
              timeframe={axisTf}
              theme={isDark ? "dark" : "light"}
              showDrawingTools={false}
              bare
            />
          ) : (
          <KLineChart
            data={ohlcv}
            isLoading={chartLoading && ohlcv.length === 0}
            timeframe={axisTf}
            range={chartType === "line" ? lineRange ?? undefined : undefined}
            chartType={chartType}
            supply={chartSupply}
            userTrades={userTradeMarkers}
            kolTrades={kolMarkers}
            onWalletClick={setChartWallet}
            avgEntry={avgEntry}
            avgExit={avgExit}
            fit={chartType === "line"}
            loadOlder={chartType === "candle" ? loadOlder : undefined}
            lastLine={!major}
          />
          )}
        </div>
        {chartWallet && <TraderSheet wallet={chartWallet} isDark={isDark} onClose={() => setChartWallet(null)} />}

        {/* Timeframes, and the one chart switch: candles or a line */}
        <div className="mt-3 flex items-center gap-2">
          {/* Too wide for a phone (nine sizes): the row scrolls sideways. */}
          <div
            className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pr-4"
            // Chips fade out at the edge instead of being cut by the chart-style button.
            style={{ maskImage: "linear-gradient(to right, #000 calc(100% - 28px), transparent)", WebkitMaskImage: "linear-gradient(to right, #000 calc(100% - 28px), transparent)" }}
          >
            {timeframes.map((t) => (
              <button
                key={t.value}
                onClick={() => pickTf(t.value)}
                className={`press shrink-0 ${timeframes.length <= 7 ? "min-w-[2.75rem] px-3" : "px-2.5"} py-1.5 rounded-full text-[13px] font-semibold tabular-nums transition-colors ${
                  activeTf === t.value
                    ? "bg-[#D4785A] text-white"
                    : isDark ? "text-white/45 hover:text-white/80" : "text-black/45 hover:text-black/80"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          {/* One chart-style button: candles, line or 3D, from a small menu. */}
          <div className="relative shrink-0">
            <button
              onClick={() => setStyleMenu((o) => !o)}
              aria-label="Chart style"
              className={`press h-9 w-9 flex items-center justify-center rounded-full transition-colors ${
                styleMenu ? (isDark ? "bg-white/15 text-white" : "bg-black/10 text-black") : isDark ? "bg-white/[0.06] text-white/70" : "bg-black/[0.05] text-black/60"
              }`}
            >
              {view === "3d" ? <Box className="h-4 w-4" /> : chartType === "candle" ? <CandlestickChart className="h-4 w-4" /> : <LineChart className="h-4 w-4" />}
            </button>
            {styleMenu && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setStyleMenu(false)} />
                <div className={`absolute right-0 bottom-full mb-2 z-50 w-36 overflow-hidden rounded-2xl border p-1 shadow-xl backdrop-blur-xl ${
                  isDark ? "bg-[#1a1a1a]/95 border-white/10" : "bg-white/95 border-black/10"
                }`}>
                  {([
                    ["candle", "Candles", CandlestickChart],
                    ["line", "Line", LineChart],
                    ["3d", "3D", Box],
                  ] as const).map(([id, label, Icon]) => {
                    const on = id === "3d" ? view === "3d" : view === "2d" && chartType === id;
                    return (
                      <button
                        key={id}
                        onClick={() => {
                          if (id === "3d") pickView("3d");
                          else { pickView("2d"); setChartType(id); }
                          setStyleMenu(false);
                        }}
                        className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium ${
                          on ? (isDark ? "bg-white/10 text-white" : "bg-black/[0.06] text-black") : isDark ? "text-white/70 hover:bg-white/5" : "text-black/70 hover:bg-black/[0.04]"
                        }`}
                      >
                        <Icon className="h-4 w-4" />
                        {label}
                        {on && <Check className="ml-auto h-3.5 w-3.5" />}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Period performance */}
        {perf.length >= 2 && (
          <div className="mt-7 flex items-start gap-8">
            {perf.map((p) => (
              <div key={p.label} className="min-w-0">
                <div className={`text-[13px] ${muted}`}>{p.label}</div>
                <div className={`mt-1 text-[15px] font-semibold tabular-nums ${p.pct >= 0 ? "text-up" : "text-down"}`}>
                  {signedPct(p.pct)}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Your position */}
        {position && (
          <div className={`mt-8 rounded-2xl p-5 ${surface}`}>
            <div className="text-[17px] font-semibold">Your position</div>
            <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-5">
              <div className="min-w-0">
                <div className={`text-[13px] ${muted}`}>Value</div>
                <div className="mt-1 truncate text-lg font-semibold tabular-nums">{money(position.value)}</div>
              </div>
              <div className="min-w-0">
                <div className={`text-[13px] ${muted}`}>Amount</div>
                <div className="mt-1 truncate text-lg font-semibold tabular-nums">
                  {formatTokenAmount(position.amount)} <span className={`text-[15px] font-medium ${muted}`}>{token?.symbol}</span>
                </div>
              </div>
              {position.avg != null && (
                <div className="min-w-0">
                  <div className={`text-[13px] ${muted}`}>{major ? "Avg price" : "Avg entry"}</div>
                  <div className="mt-1 truncate text-lg font-semibold tabular-nums">{heroUnit(position.avg)}</div>
                </div>
              )}
              {position.profit && (
                <div className="min-w-0">
                  <div className={`text-[13px] ${muted}`}>Profit</div>
                  <div className={`mt-1 truncate text-lg font-semibold tabular-nums ${position.profit.usd >= 0 ? "text-up" : "text-down"}`}>
                    {position.profit.usd >= 0 ? "+" : "-"}{money(position.profit.usd)}{" "}
                    <span className="text-[15px] font-medium">({signedPct(position.profit.pct)})</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* About */}
        {token && (
          <div className="mt-9">
            <div className="text-[17px] font-semibold truncate">About {token.name || token.symbol}</div>
            {description && (
              <button
                type="button"
                onClick={() => setAboutOpen((o) => !o)}
                className={`mt-3 block w-full text-left text-[15px] leading-relaxed whitespace-pre-line break-words ${isDark ? "text-white/70" : "text-black/70"} ${aboutOpen ? "" : "line-clamp-3"}`}
              >
                {description}
              </button>
            )}
            <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-5">
              {aboutStats.map((s) => (
                <div
                  key={s.label}
                  className={`min-w-0 ${s.rows ? "relative group cursor-default" : ""}`}
                  tabIndex={s.rows ? 0 : undefined}
                >
                  <div className={`text-[13px] ${muted}`}>{s.label}</div>
                  <div className="mt-1 truncate text-base font-semibold tabular-nums">{s.value}</div>
                  {s.rows && (
                    <div
                      className={`pointer-events-none absolute left-0 bottom-full mb-2 z-20 w-44 rounded-xl border p-3 text-left text-xs opacity-0 transition-opacity group-hover:opacity-100 group-focus:opacity-100 ${
                        isDark ? "bg-[#141414] border-white/10" : "bg-white border-black/10 shadow-lg"
                      }`}
                    >
                      {s.rows.map(([k, v]) => (
                        <div key={k} className="flex justify-between py-0.5">
                          <span className={muted}>{k}</span>
                          <span className="tabular-nums">{v.toFixed(3)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              <div className="min-w-0">
                <div className={`text-[13px] ${muted}`}>Contract</div>
                <button
                  type="button"
                  onClick={handleCopyAddress}
                  aria-label="Copy address"
                  className="press mt-1 flex max-w-full items-center gap-1.5 text-base font-semibold tabular-nums"
                >
                  {copied ? <Check className="h-4 w-4 shrink-0 text-up" /> : <Copy className={`h-4 w-4 shrink-0 ${muted}`} />}
                  <span className="truncate">{address.slice(0, 4)}…{address.slice(-4)}</span>
                </button>
              </div>
            </div>
            {socials.length > 0 && (
              <div className="mt-6 flex items-center gap-2.5">
                {socials.map((s) => (
                  <a
                    key={s.label}
                    href={s.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={s.label}
                    className={`press flex h-10 w-10 items-center justify-center rounded-full ${
                      isDark ? "bg-white/[0.06] text-white/80" : "bg-black/[0.05] text-black/70"
                    }`}
                  >
                    {s.icon}
                  </a>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Phones: trades / holders right under the chart */}
        {live && (
          <div className="mt-4 md:hidden">
            {panelTabs}
            {sidePanel()}
          </div>
        )}

      </div>

      {/* Desktop: trades / holders stay beside the chart */}
      {live && (
        <aside className="hidden md:block">
          <div className="sticky top-0">
            {panelTabs}
            {sidePanel()}
          </div>
        </aside>
      )}

      {/* The one way to buy or sell: a fixed Sell / Buy bar above the tab bar. */}
      {tradable && <TradeBar {...swapProps} tax={headerTax} />}
    </div>
  );
}

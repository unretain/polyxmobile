"use client";

import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { useKolBuys } from "@/lib/useKolBuys";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useDemoStore } from "@/stores/demoStore";
import { useTradeLogStore } from "@/stores/tradeLogStore";
import { useParams, useSearchParams } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import dynamic from "next/dynamic";
import {
  ArrowLeft,
  ExternalLink,
  Copy,
  Globe,
  Twitter,
  Star,
} from "lucide-react";
import { formatPercent, shortenAddress, cn } from "@/lib/utils";
import { useTokenStore } from "@/stores/tokenStore";
import { usePulseStore, getTrackedWallets, type OHLCV } from "@/stores/pulseStore";
import { useThemeStore } from "@/stores/themeStore";
import { useWatchlistStore, type WatchMeta } from "@/stores/watchlistStore";
import { feel } from "@/lib/feel";
import { MAJORS, MAJOR_RANGES, type MajorQuote, type MajorRange } from "@/lib/majors";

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
import { CandlestickChart, LineChart, Check } from "lucide-react";
import { SwapWidget } from "@/components/trading";
import { SwapPanel } from "@/components/trading/SwapPanel";
import { HoldersPanel, BubblemapsFrame } from "@/components/token/HoldersPanel";
import { TraderSheet } from "@/components/token/TraderSheet";
import { useTrackedWallets } from "@/lib/useTracked";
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

// ============================================================================
// BIRDEYE API CONFIGS (for Dashboard tokens like ETH, SOL, etc.)
// Birdeye intervals: "1m" | "5m" | "15m" | "1h" | "4h" | "1d"
// ============================================================================
// LINE CHART: period = time range (how far back to show)
const BIRDEYE_LINE_CONFIG: Record<string, { interval: string; seconds: number }> = {
  "1m": { interval: "1m", seconds: 60 },          // 1 min candles for last 1 minute (will show 1 point)
  "15m": { interval: "1m", seconds: 900 },        // 1 min candles for last 15 minutes
  "1h": { interval: "1m", seconds: 3600 },        // 1 min candles for 1 hour
  "24h": { interval: "5m", seconds: 86400 },      // 5 min candles for 24 hours
  "7d": { interval: "1h", seconds: 86400 * 7 },   // 1 hour candles for 7 days
  "30d": { interval: "4h", seconds: 86400 * 30 }, // 4 hour candles for 30 days
  "3m": { interval: "1d", seconds: 86400 * 90 },  // 1 day candles for 3 months
  "1y": { interval: "1d", seconds: 86400 * 365 }, // 1 day candles for 1 year
  "5y": { interval: "1d", seconds: 86400 * 365 * 5 }, // 1 day candles for 5 years
};

const BIRDEYE_CANDLE_CONFIG: Record<string, { interval: string; seconds: number }> = {
  "1m": { interval: "1m", seconds: 86400 * 7 },       // 1 min candles, 7 days of data (max ~10080 candles)
  "5m": { interval: "5m", seconds: 86400 * 30 },      // 5 min candles, 30 days of data
  "15m": { interval: "15m", seconds: 86400 * 90 },    // 15 min candles, 90 days of data
  "1h": { interval: "1h", seconds: 86400 * 365 * 2 }, // 1 hour candles, 2 years of data
  "4h": { interval: "4h", seconds: 86400 * 365 * 3 }, // 4 hour candles, 3 years of data
  "1d": { interval: "1d", seconds: 86400 * 365 * 5 }, // 1 day candles, 5 years of data
  "1w": { interval: "1w", seconds: 86400 * 365 * 10 }, // Weekly candles from DB cache (10 years)
  "1M": { interval: "1M", seconds: 86400 * 365 * 10 }, // Monthly candles from DB cache (10 years)
};

// ============================================================================
// MORALIS API CONFIGS (for Pulse tokens - pump.fun memecoins)
// Moralis intervals: "1s" | "10s" | "30s" | "1min" | "5min" | "10min" | "30min" | "1h" | "4h" | "12h" | "1d" | "1w" | "1M"
// ============================================================================
// LINE CHART: period = time range (how far back to show)
const MORALIS_LINE_CONFIG: Record<string, { interval: string; seconds: number }> = {
  "1m": { interval: "1s", seconds: 60 },          // 1s candles for last 1 minute
  "15m": { interval: "1s", seconds: 900 },        // 1s candles for last 15 minutes
  "1h": { interval: "1min", seconds: 3600 },      // 1 min candles for 1 hour
  "24h": { interval: "5min", seconds: 86400 },    // 5 min candles for 24 hours
  "7d": { interval: "1h", seconds: 86400 * 7 },   // 1 hour candles for 7 days
  "30d": { interval: "4h", seconds: 86400 * 30 }, // 4 hour candles for 30 days
  "3m": { interval: "1d", seconds: 86400 * 90 },  // 1 day candles for 3 months
  "1y": { interval: "1d", seconds: 86400 * 365 }, // 1 day candles for 1 year
  "5y": { interval: "1w", seconds: 86400 * 365 * 5 }, // 1 week candles for 5 years
};

// CANDLESTICK CHART: period = candle interval (size of each candle)
// Backend fetches ALL data from DB - frontend just maps intervals
// The 'seconds' value is unused but kept for compatibility
const MORALIS_CANDLE_CONFIG: Record<string, { interval: string; seconds: number }> = {
  "1s": { interval: "1s", seconds: 0 },       // 250ms fine candles (server maps "1s" -> 250ms)
  "5s": { interval: "5s", seconds: 0 },
  "15s": { interval: "15s", seconds: 0 },
  "30s": { interval: "30s", seconds: 0 },
  "1m": { interval: "1min", seconds: 0 },     // 1 minute candles
  "5m": { interval: "5min", seconds: 0 },     // 5 minute candles
  "15m": { interval: "15min", seconds: 0 },   // 15 minute candles
  "1h": { interval: "1h", seconds: 0 },       // 1 hour candles
  "4h": { interval: "4h", seconds: 0 },       // 4 hour candles
  "1d": { interval: "1d", seconds: 0 },       // 1 day candles
  "1w": { interval: "1w", seconds: 0 },       // 1 week candles
  "1M": { interval: "1M", seconds: 0 },       // 1 month candles
};

// Get the appropriate config based on API source, chart type, and period
// Candle bucket size per timeframe, used to tick the live candle from trades.
const CANDLE_INTERVAL_MS: Record<string, number> = {
  // "1s" builds 250ms candles (4/sec) to match the server's fine tier, so trades
  // spread into thin distinct candles like Axiom instead of chunky 1s blocks.
  "1s": 250, "5s": 5000, "15s": 15000, "30s": 30000,
  "1m": 60000, "5m": 300000, "15m": 900000,
  "1h": 3600000, "4h": 14400000, "1d": 86400000, "1w": 604800000, "1M": 2592000000,
};

function getChartConfig(chartType: ChartType, period: string, isPulse: boolean) {
  if (isPulse) {
    // Pulse tokens use Moralis API
    if (chartType === "candle") {
      return MORALIS_CANDLE_CONFIG[period] || MORALIS_CANDLE_CONFIG["1m"];
    }
    return MORALIS_LINE_CONFIG[period] || MORALIS_LINE_CONFIG["24h"];
  } else {
    // Dashboard tokens use Birdeye API
    if (chartType === "candle") {
      return BIRDEYE_CANDLE_CONFIG[period] || BIRDEYE_CANDLE_CONFIG["1m"];
    }
    return BIRDEYE_LINE_CONFIG[period] || BIRDEYE_LINE_CONFIG["24h"];
  }
}

// Timeframes shown under the chart. Pump coins get the fast tiers; anything
// else (no feed) starts at a minute.
const PULSE_TIMEFRAMES = [
  { value: "1s", label: "1s" },
  { value: "5s", label: "5s" },
  { value: "15s", label: "15s" },
  { value: "1m", label: "1m" },
  { value: "5m", label: "5m" },
  { value: "15m", label: "15m" },
  { value: "1h", label: "1h" },
  { value: "4h", label: "4h" },
];
const DASHBOARD_TIMEFRAMES = [
  { value: "1m", label: "1m" },
  { value: "5m", label: "5m" },
  { value: "15m", label: "15m" },
  { value: "1h", label: "1h" },
  { value: "4h", label: "4h" },
  { value: "1d", label: "1d" },
  { value: "1w", label: "1w" },
];
type ChartTf = "1s" | "5s" | "15s" | "30s" | "1m" | "5m" | "15m" | "1h" | "4h" | "1d" | "1w" | "1M";
// Axis label granularity for each majors range (30m bars at 1D, 4h at 1W/1M, 4d at 1Y).
const MAJOR_AXIS_TF: Record<MajorRange, ChartTf> = { "1d": "15m", "1w": "4h", "1m": "4h", "1y": "1d" };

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
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-[#D4785A] border-t-transparent" />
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
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className={`border-b text-left ${isDark ? 'border-white/10 text-white/50' : 'border-black/10 text-black/50'}`}>
            <th className="pb-2 pr-4 font-medium">Time</th>
            <th className="pb-2 pr-4 font-medium">Type</th>
            <th className="pb-2 pr-4 font-medium">Amount</th>
            <th className="pb-2 pr-4 font-medium">Price</th>
            <th className="pb-2 pr-4 font-medium">Value</th>
            <th className="pb-2 pr-4 font-medium">Wallet</th>
            <th className="pb-2 font-medium">Tx</th>
          </tr>
        </thead>
        <tbody>
          {trades.map((trade, i) => (
            <tr key={trade.txHash + i} className={`border-b ${isDark ? 'border-white/5 hover:bg-white/5' : 'border-black/5 hover:bg-black/5'}`}>
              <td className={`py-2 pr-4 text-xs ${isDark ? 'text-white/50' : 'text-black/50'}`}>
                {new Date(trade.timestamp).toLocaleTimeString()}
              </td>
              <td className="py-2 pr-4">
                <span className={cn(
                  "px-2 py-0.5 text-xs font-medium",
                  trade.type === "buy" ? "bg-up/20 text-up" : "bg-down/20 text-down"
                )}>
                  {trade.type.toUpperCase()}
                </span>
              </td>
              <td className="py-2 pr-4 font-mono text-xs">
                <span className={`font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>{formatTokenAmount(trade.tokenAmount || "0")}</span>
                <span className={`ml-1 ${isDark ? 'text-white/50' : 'text-black/50'}`}>{trade.tokenSymbol || symbol}</span>
              </td>
              <td className={`py-2 pr-4 font-mono text-xs ${isDark ? 'text-white/50' : 'text-black/50'}`}>
                ${trade.priceUsd?.toFixed(8) || "-"}
              </td>
              <td className="py-2 pr-4 font-mono text-xs">
                <span className={`font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>${trade.totalValueUsd?.toFixed(2) || "0.00"}</span>
                <span className={`ml-1 ${isDark ? 'text-white/50' : 'text-black/50'}`}>
                  ({trade.otherAmount ? formatTokenAmount(trade.otherAmount) : "-"} {trade.otherSymbol || "SOL"})
                </span>
              </td>
              <td className="py-2 pr-4">
                <button
                  type="button"
                  onClick={() => trade.wallet && setOpenWallet(trade.wallet)}
                  className="text-[#D4785A] hover:underline font-mono text-xs"
                >
                  {shortenAddress(trade.wallet, 4)}
                </button>
              </td>
              <td className="py-2">
                <a
                  href={`https://solscan.io/tx/${trade.txHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={isDark ? 'text-white/50 hover:text-white' : 'text-black/50 hover:text-black'}
                >
                  <ExternalLink className="h-4 w-4" />
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {openWallet && <TraderSheet wallet={openWallet} isDark={isDark} onClose={() => setOpenWallet(null)} />}
    </div>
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
      <Star className={`h-4 w-4 ${on ? "fill-[#D4785A] text-[#D4785A]" : ""}`} />
    </button>
  );
}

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
  // The y-axis unit: market cap (price x 1B) for pump coins, plain price for majors.
  const chartSupply = major ? 1 : PUMP_FUN_SUPPLY;
  // True once our feed has actually served candles for this coin.
  const [servedByPulse, setServedByPulse] = useState(fromPulse);
  const [pulseToken, setPulseToken] = useState<PulseTokenData | null>(null);
  const [panel, setPanel] = useState<"trade" | "trades" | "holders" | "bubbles">("trade");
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
  const [chartType, setChartType] = useState<ChartType>("candle");
  // 2D (klinecharts) or 3D, remembered across coins and visits.
  const [view, setView] = useState<"2d" | "3d">("2d");
  useEffect(() => {
    try { if (localStorage.getItem("polyx-chart-view") === "3d") setView("3d"); } catch {}
  }, []);
  const pickView = (v: "2d" | "3d") => {
    setView(v);
    try { localStorage.setItem("polyx-chart-view", v); } catch {}
  };
  const [chartPeriod, setChartPeriod] = useState<string | null>(null); // Loaded from localStorage
  const [majorQuote, setMajorQuote] = useState<MajorQuote | null>(null);
  const [solUsd, setSolUsd] = useState(0);
  const [majorRange, setMajorRange] = useState<MajorRange>("1d");
  // State for dashboard token data (from Birdeye API)
  const [dashboardToken, setDashboardToken] = useState<PulseTokenData | null>(null);
  const [dashboardTokenLoading, setDashboardTokenLoading] = useState(false);
  const ohlcvIntervalRef = useRef<NodeJS.Timeout | null>(null);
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

  // Current timeframe as a ref so the live socket handlers can read it WITHOUT the
  // socket effect depending on chartPeriod, otherwise every timeframe switch tears
  // down and reopens the WebSocket, and each fresh connection is another chance to
  // hit a reset. The connection should live as long as the coin is open.
  const chartPeriodRef = useRef<string | null>(null);
  useEffect(() => { chartPeriodRef.current = chartPeriod; }, [chartPeriod]);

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
        const intervalMs = CANDLE_INTERVAL_MS[chartPeriodRef.current || "1s"] || 250;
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
      // fold trades into their own bucket via CANDLE_INTERVAL_MS.
      if (!["1s", "5s", "15s", "30s"].includes(chartPeriodRef.current || "")) return;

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
    // chartPeriod is intentionally NOT a dep, the handlers read it via chartPeriodRef
    // so switching timeframes never tears down the live connection.
  }, [address, servedByPulse]);

  // Timeframe: the last one used, if it is still on offer; else the source default.
  useEffect(() => {
    const storageKey = fromPulse ? "polyx-chart-period-pulse" : "polyx-chart-period-dashboard";
    const saved = localStorage.getItem(storageKey);
    const offered = (fromPulse ? PULSE_TIMEFRAMES : DASHBOARD_TIMEFRAMES).map((t) => t.value);
    setChartPeriod(saved && offered.includes(saved) ? saved : fromPulse ? "1s" : "15m");
  }, [fromPulse]);

  // Save chart period to localStorage when it changes
  useEffect(() => {
    if (!chartPeriod) return; // Don't save initial null
    const storageKey = fromPulse ? "polyx-chart-period-pulse" : "polyx-chart-period-dashboard";
    localStorage.setItem(storageKey, chartPeriod);
  }, [chartPeriod, fromPulse]);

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

  // Fetch OHLCV data based on chart type and period
  // CRITICAL: Dashboard tokens use Birdeye API, Pulse tokens use Moralis API
  // IMPORTANT: Never overwrite existing data with empty array (prevents chart crashes)
  useEffect(() => {
    if (!address || !chartPeriod || major) return; // Wait for period to load from localStorage

    // Always candle intervals; Line only changes how the same candles are drawn,
    // so switching it never refetches.
    const config = getChartConfig("candle", chartPeriod, fromPulse);
    let isInitialFetch = true;
    // A slower answer for the timeframe the user just left must not land on this one.
    let cancelled = false;

    const fetchOhlcv = async () => {
      try {
        let response;
        let ohlcvData: OHLCV[] = [];

        // Our own feed FIRST, whatever the url says, it costs one request, and
        // skipping it on the strength of a query parameter is what left charts blank.
        try {
          response = await fetch(
            `/api/pulse/ohlcv/${address}?timeframe=${config.interval}`
          );
          if (response.ok) {
            const result = await response.json();
            ohlcvData = result.data || [];
          }
        } catch { /* fall through to the provider below */ }

        if (ohlcvData.length > 0) {
          // Our feed has this coin, so the live socket below is worth subscribing to.
          setServedByPulse(true);
        } else {
          // DASHBOARD TOKENS: Use Birdeye API via /api/tokens/:address/ohlcv
          // Birdeye needs time range params
          const now = Math.floor(Date.now() / 1000);
          const fromDate = now - config.seconds;
          response = await fetch(
            `/api/tokens/${address}/ohlcv?timeframe=${config.interval}&from=${fromDate}&to=${now}`
          );

          if (!response.ok) {
            throw new Error(`Tokens API error: ${response.status}`);
          }

          // Birdeye returns array directly, not wrapped in {data: [...]}
          ohlcvData = await response.json();
        }

        if (cancelled) return;
        // CRITICAL: Only update state if we got valid data
        // Never overwrite existing data with empty array (causes chart crash!)
        if (ohlcvData.length > 0) {
          setOhlcv(ohlcvData);
        } else if (isInitialFetch) {
          // Only set empty on initial fetch if there's truly no data
          setOhlcv([]);
        }
        // If polling returns empty but we have existing data, keep the existing data

        setChartLoading(false);
        isInitialFetch = false;
      } catch (err) {
        if (cancelled) return;
        console.error("Failed to fetch OHLCV:", err);
        // On error, don't clear existing data - just stop loading
        setChartLoading(false);
        isInitialFetch = false;
      }
    };

    // Clear existing data when switching timeframes so loading spinner shows
    setOhlcv([]);
    setChartLoading(true);
    fetchOhlcv();

    // Fetch ONCE per token/timeframe. Live candles arrive over the WebSocket
    // ("ohlcv:update"). No polling, the chart stays cached until the user
    // switches timeframe/token or refreshes.
    return () => {
      cancelled = true;
      if (ohlcvIntervalRef.current) clearInterval(ohlcvIntervalRef.current);
    };
  }, [address, chartPeriod, fromPulse, major]);

  // A coin launched in demo has no socket feed: redraw its candles and trades
  // locally after each paper trade on it.
  const isDemoCoin = useDemoStore((s) => s.isDemo && !!s.launches?.[address]);
  const demoCoinTradeCount = isDemoCoin ? demoTrades.filter((t) => t.mint === address).length : 0;
  useEffect(() => {
    if (!isDemoCoin || !chartPeriod || !demoCoinTradeCount) return;
    const tf = getChartConfig("candle", chartPeriod, fromPulse).interval;
    fetch(`/api/pulse/ohlcv/${address}?timeframe=${tf}`)
      .then((r) => r.json())
      .then((j) => { if (j?.data?.length) setOhlcv(j.data); })
      .catch(() => {});
    fetch(`/api/pulse/trades/${address}?limit=50`)
      .then((r) => r.json())
      .then((j) => setTrades(j?.trades || []))
      .catch(() => {});
  }, [isDemoCoin, demoCoinTradeCount, address, chartPeriod, fromPulse]);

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

  // Majors: quotes every minute, candles per range, both from CoinGecko.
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

  useEffect(() => {
    if (!major) return;
    let alive = true;
    const days = MAJOR_RANGES.find((r) => r.value === majorRange)?.days ?? 1;
    setOhlcv([]);
    setChartLoading(true);
    fetch(`/api/majors/${major.symbol}/ohlc?days=${days}`)
      .then((r) => r.json())
      .then((d) => { if (alive) setOhlcv(Array.isArray(d) ? d : []); })
      .catch(() => {})
      .finally(() => { if (alive) setChartLoading(false); });
    return () => { alive = false; };
  }, [major, majorRange]);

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

  const isPositive = (token?.priceChange24h ?? 0) >= 0;
  const logo = getTokenLogoUrl(token?.logoUri, address);
  // Coins our feed carries trade live; majors trade through Jupiter (not SOL itself).
  const live = fromPulse || servedByPulse;
  const tradable = live || (!!major && major.symbol !== "SOL");
  const heroReady = major ? (majorQuote?.price ?? 0) > 0 : !!token;
  const hero = major ? fullUsd(token?.price ?? 0) : usd(token?.marketCap);

  const timeframes: { value: string; label: string }[] = major
    ? MAJOR_RANGES.map((r) => ({ value: r.value, label: r.label }))
    : live ? PULSE_TIMEFRAMES : DASHBOARD_TIMEFRAMES;
  const activeTf = major ? majorRange : chartPeriod;
  const pickTf = (v: string) => (major ? setMajorRange(v as MajorRange) : setChartPeriod(v));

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
  const stats = major
    ? [
        { label: "Market cap", value: usd(token?.marketCap) },
        { label: "Volume", value: usd(token?.volume24h) },
      ]
    : [
        { label: "Volume", value: usd(token?.volume24h) },
        { label: "Liquidity", value: usd(token?.liquidity) },
        { label: "Fees paid", value: typeof feesPaid === "number" ? `${feesPaid.toFixed(3)} SOL` : "–", rows: feeRows },
      ] as { label: string; value: string; rows?: readonly (readonly [string, number])[] | null }[];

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

  const muted = isDark ? "text-white/40" : "text-black/45";
  // Trade / Holders / Bubbles share the buy box's slot; only coins from the live feed have a holder book.
  const panelTabs = live ? (
    <div className={`mb-3 flex gap-1 rounded-full p-1 ${isDark ? "bg-white/[0.04]" : "bg-black/[0.04]"}`}>
      {([["trade", "Swap"], ["trades", "Trades"], ["holders", "Holders"], ["bubbles", "Bubbles"]] as const).map(([v, l]) => (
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
  const sidePanel = (compact: boolean) =>
    panel === "trade" || !live
      // SOL can't be bought with SOL: its page trades SOL against USDC instead.
      ? major?.symbol === "SOL"
        ? <SwapPanel />
        : <SwapWidget {...swapProps} {...(compact ? { compactMobile: true } : {})} />
      : panel === "trades"
        ? (
          <div className={`h-[420px] overflow-auto rounded-2xl border ${isDark ? "border-white/10" : "border-black/10"}`}>
            <TradesTable trades={trades} isLoading={tradesLoading} symbol={token?.symbol || "TOKEN"} isDark={isDark} />
          </div>
        )
        : panel === "holders"
          ? <HoldersPanel address={address} isDark={isDark} />
          : <BubblemapsFrame address={address} isDark={isDark} />;
  const skeleton = `animate-pulse ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`;
  const iconBtn = `p-2 rounded-full transition-colors ${
    isDark ? "text-white/50 hover:bg-white/10 hover:text-white" : "text-black/50 hover:bg-black/5 hover:text-black"
  }`;

  return (
    <div
      className={`mx-auto w-full max-w-6xl pb-6 ${isDark ? "text-white" : "text-gray-900"} ${
        tradable ? "md:grid md:grid-cols-[minmax(0,1fr)_320px] md:gap-8" : ""
      }`}
    >
      <div className="min-w-0">
        {/* Identity */}
        <div className="flex items-center gap-3">
          <Link
            href={fromPulse ? "/pulse" : "/dashboard"}
            // Back to wherever the user came from; the href is only the fallback
            // for a direct link with no history.
            onClick={(e) => {
              if (window.history.length > 1) { e.preventDefault(); window.history.back(); }
            }}
            aria-label="Back"
            className={`-ml-2 ${iconBtn}`}
          >
            <ArrowLeft className="h-5 w-5" />
          </Link>
          <div className={`relative h-9 w-9 shrink-0 overflow-hidden rounded-full ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`}>
            {logo && <Image src={logo} alt={token?.symbol || ""} fill className="object-cover" unoptimized />}
          </div>
          <div className="min-w-0 flex-1">
            {token ? (
              <>
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-base font-semibold leading-tight truncate">{token.symbol}</span>
                  {headerTax && (
                    <span
                      title={polyxTaxTitle(headerTax)}
                      className="shrink-0 px-1.5 py-px rounded-full text-[10px] font-semibold tabular-nums text-white bg-[#D4785A]"
                    >
                      {bpsPct(headerTax.totalBps)} tax
                    </span>
                  )}
                </div>
                <div className={`text-xs truncate ${muted}`}>{token.name}</div>
              </>
            ) : (
              <>
                <div className={`h-4 w-20 rounded ${skeleton}`} />
                <div className={`mt-1.5 h-3 w-28 rounded ${skeleton}`} />
              </>
            )}
          </div>
          {token && (
            <WatchStar mint={address} meta={{ symbol: token.symbol, name: token.name, logo }} className={iconBtn} />
          )}
          {token?.website && (
            <a
              href={token.website.startsWith("http") ? token.website : `https://${token.website}`}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Website"
              className={iconBtn}
            >
              <Globe className="h-4 w-4" />
            </a>
          )}
          {token?.twitter && (
            <a
              href={token.twitter.startsWith("http") ? token.twitter : `https://x.com/${token.twitter.replace("@", "")}`}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="X"
              className={iconBtn}
            >
              <Twitter className="h-4 w-4" />
            </a>
          )}
          <button onClick={handleCopyAddress} aria-label="Copy address" className={iconBtn}>
            {copied ? <Check className="h-4 w-4 text-up" /> : <Copy className="h-4 w-4" />}
          </button>
        </div>

        {/* The number that matters: market cap for pump coins, price for majors */}
        <div className="mt-5">
          {heroReady ? (
            <>
              <div className="text-[34px] leading-none font-semibold tracking-tight tabular-nums">{hero}</div>
              <div className={`mt-2 text-sm font-medium tabular-nums ${isPositive ? "text-up" : "text-down"}`}>
                {formatPercent(token?.priceChange24h ?? 0)}
              </div>
            </>
          ) : (
            <>
              <div className={`h-[34px] w-44 rounded-lg ${skeleton}`} />
              <div className={`mt-2 h-4 w-16 rounded ${skeleton}`} />
            </>
          )}
        </div>

        {/* Chart: big, edge to edge on phones, nothing on top of it */}
        <div className="mt-4 -mx-4 sm:mx-0 h-[50dvh] min-h-[300px] max-h-[560px] md:h-[58vh] md:max-h-[720px]">
          {view === "3d" ? (
            <Chart3D
              data={ohlcv}
              isLoading={chartLoading && ohlcv.length === 0}
              showMarketCap={!major}
              marketCap={major ? undefined : token?.marketCap}
              price={token?.price}
              timeframe={major ? MAJOR_AXIS_TF[majorRange] : (chartPeriod || "1h")}
              theme={isDark ? "dark" : "light"}
              showDrawingTools={false}
              bare
            />
          ) : (
          <KLineChart
            data={ohlcv}
            isLoading={chartLoading && ohlcv.length === 0}
            timeframe={major ? MAJOR_AXIS_TF[majorRange] : ((chartPeriod || "1h") as ChartTf)}
            chartType={chartType}
            supply={chartSupply}
            userTrades={userTradeMarkers}
            kolTrades={kolMarkers}
            onWalletClick={setChartWallet}
            avgEntry={avgEntry}
            avgExit={avgExit}
          />
          )}
        </div>
        {chartWallet && <TraderSheet wallet={chartWallet} isDark={isDark} onClose={() => setChartWallet(null)} />}

        {/* Timeframes, and the one chart switch: candles or a line */}
        <div className="mt-2 flex items-center gap-1">
          <div className="flex flex-1 items-center justify-between sm:justify-start sm:gap-1">
            {timeframes.map((t) => (
              <button
                key={t.value}
                onClick={() => pickTf(t.value)}
                className={`px-1.5 sm:px-2.5 py-1.5 rounded-lg text-xs font-medium tabular-nums transition-colors ${
                  activeTf === t.value
                    ? "bg-[#D4785A] text-white"
                    : isDark ? "text-white/45 hover:text-white/80" : "text-black/45 hover:text-black/80"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className={`flex shrink-0 rounded-lg p-0.5 ${isDark ? "bg-white/[0.06]" : "bg-black/[0.05]"}`}>
            {(["2d", "3d"] as const).map((v) => (
              <button
                key={v}
                onClick={() => pickView(v)}
                className={`px-1.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                  view === v
                    ? "bg-[#D4785A] text-white"
                    : isDark ? "text-white/45 hover:text-white/80" : "text-black/45 hover:text-black/80"
                }`}
              >
                {v.toUpperCase()}
              </button>
            ))}
          </div>
          {view === "2d" && <button
            onClick={() => setChartType((c) => (c === "candle" ? "line" : "candle"))}
            aria-label={chartType === "candle" ? "Show line" : "Show candles"}
            className={`p-1.5 rounded-lg transition-colors ${isDark ? "text-white/45 hover:text-white/80" : "text-black/45 hover:text-black/80"}`}
          >
            {chartType === "candle" ? <CandlestickChart className="h-4 w-4" /> : <LineChart className="h-4 w-4" />}
          </button>}
        </div>

        {/* A few numbers, no boxes */}
        <div
          className={`mt-4 grid ${stats.length === 2 ? "grid-cols-2" : "grid-cols-3"} gap-3 border-y py-3 ${
            isDark ? "border-white/[0.06]" : "border-black/[0.06]"
          }`}
        >
          {stats.map((s) => (
            <div
              key={s.label}
              className={`min-w-0 ${s.rows ? "relative group cursor-default" : ""}`}
              tabIndex={s.rows ? 0 : undefined}
            >
              <div className={`text-[11px] ${muted}`}>{s.label}</div>
              <div className="mt-0.5 text-sm font-medium tabular-nums truncate">{s.value}</div>
              {s.rows && (
                <div
                  className={`pointer-events-none absolute right-0 bottom-full mb-2 z-20 w-44 rounded-xl border p-3 text-xs opacity-0 transition-opacity group-hover:opacity-100 group-focus:opacity-100 ${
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
        </div>

        {/* Phones: trade right under the chart */}
        {tradable && (
          <div className="mt-4 md:hidden">
            {panelTabs}
            {sidePanel(true)}
          </div>
        )}

      </div>

      {/* Desktop: the trade panel stays beside the chart */}
      {tradable && (
        <aside className="hidden md:block">
          <div className="sticky top-0">
            {panelTabs}
            {sidePanel(false)}
          </div>
        </aside>
      )}
    </div>
  );
}

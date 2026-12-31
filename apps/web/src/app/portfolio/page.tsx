"use client";

import { useState, useEffect, useMemo, useRef, useCallback, createContext, useContext } from "react";
import { useRouter } from "next/navigation";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { RentBanner } from "@/components/wallet/RentBanner";
import { PumpCashbackCard } from "@/components/portfolio/PumpCashbackCard";
import { useTradeLogStore, type LoggedTrade } from "@/stores/tradeLogStore";
import { useDemoStore } from "@/stores/demoStore";
import { tokenPnl } from "@/lib/portfolio";
import type { PnlPoint } from "@/components/charts/PnlLine";
import { PnlChart } from "@/components/portfolio/PnlChart";
import { Sol } from "@/components/ui/Sol";
import { imgSrc } from "@/lib/imgSrc";
import { formatNumber, shortenAddress, cn } from "@/lib/utils";
import {
  getLaunchedCoins,
  claimAll,
  claimableSol,
  hasClaimable,
  type LaunchedCoin,
} from "@/lib/launchedCoins";
import Link from "next/link";
import {
  ChevronLeft,
  ChevronRight,
  CalendarDays,
  Share,
  X,
  Download,
  Copy,
  Check,
  Image as ImageIcon,
  Loader2,
} from "lucide-react";
import Image from "next/image";

type Period = "1d" | "7d" | "30d" | "all" | "calendar";

interface DailyPnL {
  date: string;
  pnl: number;
  trades: number;
  volume: number;
}

interface Position {
  mint: string;
  symbol: string;
  name: string;
  image: string | null;
  totalBought: number;
  totalSold: number;
  avgBuyPrice: number;
  avgSellPrice: number;
  totalBuyCost: number;
  totalSellRevenue: number;
  currentBalance: number;
  realizedPnl: number;
  unrealizedPnl: number;
  trades: number;
  lastTradeAt: string | null;
  isOpen: boolean;
}

interface PnLData {
  period: string;
  startDate: string;
  endDate: string;
  cumulativePnLBaseline: number;
  summary: {
    totalRealizedPnl: number;
    totalVolume: number;
    totalTrades: number;
    currentStreak: number;
    bestStreak: number;
    winRate: number;
  };
  dailyPnL: DailyPnL[];
  /** Running realized PnL after every sell, by time (local wallets only). */
  points?: PnlPoint[];
  calendarData?: Record<string, DailyPnL>;
  positions: Position[];
  activePositions: Position[];
  closedPositions: Position[];
}

// Live market data per traded mint, refreshed on a timer. Carries the logo as well
// as the price: the logo captured in the trade log is frequently null (a brand-new
// coin's metadata often hasn't resolved at the moment the swap confirms), which is
// why positions fell back to initials while the same coin showed a logo on pulse.
export interface MarketInfo {
  priceSol: number;
  logoUri: string | null;
  symbol: string | null;
  name: string | null;
}

// Build the portfolio straight from the locally-logged trades, valuing open
// positions at the current price (market: mint -> live price/metadata) for
// unrealized PnL. This is the reliable source for a client-side wallet, the shared
// feed's trader field is too flaky to reconstruct history from. Runs each mint
// through the same tokenPnl() the swap panel uses, so the numbers always agree.
function buildLocalPortfolio(trades: LoggedTrade[], market: Map<string, MarketInfo>): PnLData {
  const byMint = new Map<string, LoggedTrade[]>();
  const meta = new Map<string, { symbol: string; image: string | null; last: number }>();
  const daily = new Map<string, DailyPnL>();
  let totalVolume = 0;

  for (const t of trades) {
    if (!byMint.has(t.mint)) byMint.set(t.mint, []);
    byMint.get(t.mint)!.push(t);
    const m = meta.get(t.mint);
    if (!m || t.ts > m.last) {
      meta.set(t.mint, { symbol: t.symbol || t.mint.slice(0, 4), image: t.image || m?.image || null, last: t.ts });
    } else if (t.image && !m.image) {
      m.image = t.image;
    }
    totalVolume += t.solAmount;

    // Daily realized PnL is dated by the sell; value each sell against its running avg.
    const dateKey = new Date(t.ts).toISOString().split("T")[0];
    let d = daily.get(dateKey);
    if (!d) { d = { date: dateKey, pnl: 0, trades: 0, volume: 0 }; daily.set(dateKey, d); }
    d.trades++;
    d.volume += t.solAmount;
  }

  const positions: Position[] = [];
  for (const [mint, mintTrades] of byMint) {
    const live = market.get(mint);
    const p = tokenPnl(mintTrades, live?.priceSol || 0);
    const m = meta.get(mint)!;
    positions.push({
      mint,
      symbol: live?.symbol || m.symbol,
      name: live?.name || "",
      // Live logo wins: the trade-log copy is a snapshot from confirmation time and
      // is null for most fresh launches.
      image: live?.logoUri || m.image,
      totalBought: p.bought,
      totalSold: p.sold,
      avgBuyPrice: p.avgBuyPrice,
      avgSellPrice: p.sold > 0 ? p.solReceived / p.sold : 0,
      totalBuyCost: p.solSpent,
      totalSellRevenue: p.solReceived,
      currentBalance: p.holding,
      realizedPnl: p.realizedPnl,
      unrealizedPnl: p.unrealizedPnl,
      trades: mintTrades.length,
      lastTradeAt: new Date(m.last).toISOString(),
      isOpen: p.holding > 0.000001,
    });
  }
  positions.sort((a, b) => new Date(b.lastTradeAt || 0).getTime() - new Date(a.lastTradeAt || 0).getTime());

  // Daily realized PnL for the chart/streaks (from sells only, they carry a date),
  // and each sell's own realized PnL for the line.
  const sells: PnlPoint[] = [];
  for (const [mint, mintTrades] of byMint) {
    const sorted = [...mintTrades].sort((a, b) => a.ts - b.ts);
    let bought = 0, cost = 0;
    for (const t of sorted) {
      if (t.side === "buy") { bought += t.tokenAmount; cost += t.solAmount; }
      else {
        const avg = bought > 0 ? cost / bought : 0;
        const pnl = t.solAmount - avg * t.tokenAmount;
        sells.push({ t: t.ts, pnl });
        const dateKey = new Date(t.ts).toISOString().split("T")[0];
        const d = daily.get(dateKey);
        if (d) d.pnl += pnl;
      }
    }
  }

  const dailyPnL = Array.from(daily.values()).sort((a, b) => a.date.localeCompare(b.date));
  sells.sort((a, b) => a.t - b.t);
  let running = 0;
  const firstTs = trades.reduce((m, t) => Math.min(m, t.ts), Infinity);
  const points: PnlPoint[] = sells.length
    ? [{ t: Math.min(firstTs, sells[0].t), pnl: 0 }, ...sells.map((s) => ({ t: s.t, pnl: (running += s.pnl) }))]
    : [];
  let currentStreak = 0, bestStreak = 0, temp = 0;
  for (const d of dailyPnL) {
    if (d.pnl > 0) { temp++; if (temp > bestStreak) bestStreak = temp; } else { temp = 0; }
  }
  for (const d of [...dailyPnL].reverse()) { if (d.pnl > 0) currentStreak++; else break; }

  // Headline "Total PnL" = realized + unrealized across all positions.
  const totalPnl = positions.reduce((s, p) => s + p.realizedPnl + p.unrealizedPnl, 0);
  const winRate = dailyPnL.length ? dailyPnL.filter((d) => d.pnl > 0).length / dailyPnL.length : 0;

  return {
    period: "all", startDate: new Date(0).toISOString(), endDate: new Date().toISOString(),
    cumulativePnLBaseline: 0,
    summary: { totalRealizedPnl: totalPnl, totalVolume, totalTrades: trades.length, currentStreak, bestStreak, winRate },
    dailyPnL,
    points,
    positions,
    activePositions: positions.filter((p) => p.isOpen),
    closedPositions: positions.filter((p) => !p.isOpen && p.totalSold > 0),
  };
}

export default function PortfolioPage() {
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();
  const loggedTrades = useTradeLogStore((s) => s.trades);
  const [period, setPeriod] = useState<Period>("30d");
  const [unit, setUnit] = useState<Unit>(() => (typeof window !== "undefined" && localStorage.getItem("polyx-portfolio-unit") === "usd" ? "usd" : "sol"));
  const pickUnit = (u: Unit) => { setUnit(u); try { localStorage.setItem("polyx-portfolio-unit", u); } catch {} };
  const [solUsd, setSolUsd] = useState(0);
  useEffect(() => {
    let alive = true;
    fetch("/api/tickers")
      .then((r) => r.json())
      .then((d: { symbol: string; price: number }[]) => {
        const p = Array.isArray(d) ? Number(d.find((q) => q.symbol === "SOL")?.price) : 0;
        if (alive && p > 0) setSolUsd(p);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const [calendarYear, setCalendarYear] = useState(new Date().getFullYear());
  const [calendarMonth, setCalendarMonth] = useState(new Date().getMonth() + 1);
  const [serverData, setServerData] = useState<PnLData | null>(null);
  const [market, setMarket] = useState<Map<string, MarketInfo>>(new Map());
  const [isLoading, setIsLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<"open" | "closed" | "launched">("open");
  // The range to go back to when the calendar is closed.
  const [lastRange, setLastRange] = useState<Range>("30d");
  const [scrub, setScrub] = useState<number | null>(null);

  // Share card state
  const [showShareModal, setShowShareModal] = useState(false);
  const [customBgImage, setCustomBgImage] = useState<string | null>(null);
  const [isGeneratingCard, setIsGeneratingCard] = useState(false);
  const [cardCopied, setCardCopied] = useState(false);
  const [selectedDayForShare, setSelectedDayForShare] = useState<DailyPnL | null>(null);
  const shareCanvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Mobile wallet: the portfolio is built from the local trade log (the reliable
  // record of this wallet's own trades, the shared feed's trader field is too flaky
  // to reconstruct history from).
  // Plus this wallet's Polyx curve trades, read from chain by the feed. Those cover
  // what the local log can't: a launch's first buy, trades from another device.
  const [chainTrades, setChainTrades] = useState<LoggedTrade[]>([]);
  useEffect(() => {
    const addr = wallet?.publicKey;
    if (!addr) { setChainTrades([]); return; }
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch(`/api/pulse/polyx-trades/${addr}`, { cache: "no-store" });
        if (!r.ok) return;
        const j = await r.json();
        if (!alive || !Array.isArray(j.data)) return;
        setChainTrades(j.data.map((t: any) => ({
          mint: t.mint, symbol: "", side: t.isBuy ? "buy" : "sell",
          solAmount: Number(t.solAmount) || 0, tokenAmount: Number(t.tokenAmount) || 0,
          ts: Number(t.ts) || Date.now(), wallet: addr, signature: t.signature,
        })));
      } catch { /* keep the last good list */ }
    };
    load();
    const id = setInterval(load, 15000);
    return () => { alive = false; clearInterval(id); };
  }, [wallet?.publicKey]);

  const isDemo = useDemoStore((s) => s.isDemo);
  const demoTrades = useDemoStore((s) => s.trades);
  const demoLaunches = useDemoStore((s) => s.launches);
  const myTrades = useMemo<LoggedTrade[]>(() => {
    if (!wallet?.publicKey) return [];
    // Demo: the paper trades are the history, priced live like real ones.
    if (isDemo) {
      return demoTrades.map((t) => ({
        mint: t.mint, symbol: t.symbol, side: t.side, solAmount: t.solAmount, tokenAmount: t.tokenAmount,
        ts: t.ts, wallet: wallet.publicKey, image: demoLaunches?.[t.mint]?.image,
      }));
    }
    const logged = loggedTrades.filter((t) => t.wallet === wallet.publicKey);
    if (!chainTrades.length) return logged;
    // Same signature in both: the chain's amounts are exact, the log's are the
    // estimate made at confirmation; keep the log's extras (logo, cap at fill).
    const chainBySig = new Map(chainTrades.map((t) => [t.signature, t]));
    const merged = logged.map((t) => {
      const c = t.signature ? chainBySig.get(t.signature) : undefined;
      return c && c.mint === t.mint ? { ...t, solAmount: c.solAmount, tokenAmount: c.tokenAmount } : t;
    });
    const loggedSigs = new Set(logged.map((t) => t.signature).filter(Boolean));
    for (const c of chainTrades) if (!loggedSigs.has(c.signature)) merged.push(c);
    return merged;
  }, [loggedTrades, chainTrades, wallet?.publicKey, isDemo, demoTrades, demoLaunches]);
  const mints = useMemo(() => [...new Set(myTrades.map((t) => t.mint))], [myTrades]);
  const mintsKey = mints.join(",");

  // Poll live price + metadata for every traded mint.
  //
  // This used to run ONCE, inside the PnL fetch. An open position's PnL is entirely
  // unrealized, so a single snapshot meant the number was frozen the moment the page
  // loaded and never moved again no matter how the coin traded. It also only pulled
  // the price, leaving the logo to the trade log's (usually null) capture.
  useEffect(() => {
    if (!mintsKey) return;
    let alive = true;

    const load = async () => {
      const fresh = new Map<string, Partial<MarketInfo>>();
      await Promise.all(
        mints.map(async (mint) => {
          try {
            const r = await fetch(`/api/pulse/token/${mint}`, { cache: "no-store" });
            if (!r.ok) return;
            const j = await r.json();
            // priceSol = USD price / (USD SOL rate). Derive the rate from the
            // token's own marketCap/marketCapSol so it's internally consistent.
            const solUsd = j.marketCapSol > 0 ? j.marketCap / j.marketCapSol : 0;
            const ps =
              typeof j.priceSol === "number" && j.priceSol > 0
                ? j.priceSol
                : solUsd > 0 && j.price
                ? j.price / solUsd
                : 0;
            const info: Partial<MarketInfo> = {};
            if (ps > 0) info.priceSol = ps;
            if (j.logoUri) info.logoUri = j.logoUri;
            if (j.symbol) info.symbol = j.symbol;
            if (j.name) info.name = j.name;
            if (Object.keys(info).length) fresh.set(mint, info);
          } catch {
            /* keep whatever we already had for this mint */
          }
        })
      );
      if (!alive || !fresh.size) return;
      // Merge field-by-field: a poll that comes back without a price must not wipe
      // the last good one and drop the position back to a frozen 0.
      setMarket((prev) => {
        const next = new Map(prev);
        for (const [mint, info] of fresh) {
          next.set(mint, { ...(next.get(mint) || { priceSol: 0, logoUri: null, symbol: null, name: null }), ...info });
        }
        return next;
      });
    };

    load();
    const id = setInterval(load, 4000);
    return () => { alive = false; clearInterval(id); };
  }, [mintsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const localData = useMemo(
    () => (myTrades.length ? buildLocalPortfolio(myTrades, market) : null),
    [myTrades, market]
  );

  // Local (mobile-wallet) data wins when we have it; otherwise the server PnL.
  const data = localData ?? serverData;

  // Fetch PnL data
  useEffect(() => {
    async function fetchPnL() {
      setIsLoading(true);
      try {
        if (myTrades.length) return; // served by localData

        const params = new URLSearchParams({ period });
        if (period === "calendar") {
          params.set("year", calendarYear.toString());
          params.set("month", calendarMonth.toString());
        }
        if (wallet?.publicKey) params.set("address", wallet.publicKey);
        const res = await fetch(`/api/trading/pnl?${params}`);
        if (res.ok) {
          const json = await res.json();
          setServerData(json);
        }
      } catch (error) {
        console.error("Failed to fetch PnL:", error);
      } finally {
        setIsLoading(false);
      }
    }
    fetchPnL();
  }, [period, calendarYear, calendarMonth, wallet?.publicKey, myTrades.length]);

  // The PnL line: a point after every sell for a local wallet. The server's history
  // (custodial accounts) only has days, so those become one point per day.
  const pnlPoints = useMemo<PnlPoint[]>(() => {
    if (data?.points?.length) {
      // Local history is all-time; 1D/7D/30D show that window, counted from 0 at its start.
      const days = period === "1d" ? 1 : period === "7d" ? 7 : period === "30d" ? 30 : 0;
      if (!days) return data.points;
      const from = Date.now() - days * 86_400_000;
      const before = [...data.points].reverse().find((p) => p.t < from)?.pnl ?? 0;
      const inside = data.points.filter((p) => p.t >= from).map((p) => ({ t: p.t, pnl: p.pnl - before }));
      // Start where trading starts: the window's edge, or the first trade if later.
      return inside.length ? [{ t: Math.max(from, data.points[0].t), pnl: 0 }, ...inside] : [];
    }
    if (!data?.dailyPnL?.length) return [];
    const base = data.cumulativePnLBaseline || 0;
    let cumulative = base;
    const days = data.dailyPnL.map((d) => ({ t: Date.parse(`${d.date}T23:59:59Z`), pnl: (cumulative += d.pnl) }));
    return [{ t: days[0].t - 86_400_000, pnl: base }, ...days];
  }, [data, period]);

  // Calendar navigation
  const prevMonth = () => {
    if (calendarMonth === 1) {
      setCalendarMonth(12);
      setCalendarYear(calendarYear - 1);
    } else {
      setCalendarMonth(calendarMonth - 1);
    }
  };

  const nextMonth = () => {
    if (calendarMonth === 12) {
      setCalendarMonth(1);
      setCalendarYear(calendarYear + 1);
    } else {
      setCalendarMonth(calendarMonth + 1);
    }
  };

  const monthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];

  // Generate PnL card on canvas
  const generatePnLCard = useCallback(async (): Promise<Blob | null> => {
    const canvas = shareCanvasRef.current;
    if (!canvas) return null;

    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    const width = 800;
    const height = 600;
    canvas.width = width;
    canvas.height = height;

    // Draw background
    if (customBgImage) {
      const img = new window.Image();
      img.crossOrigin = "anonymous";
      await new Promise<void>((resolve, reject) => {
        img.onload = () => {
          // Cover fit
          const scale = Math.max(width / img.width, height / img.height);
          const w = img.width * scale;
          const h = img.height * scale;
          const x = (width - w) / 2;
          const y = (height - h) / 2;
          ctx.drawImage(img, x, y, w, h);
          resolve();
        };
        img.onerror = reject;
        img.src = customBgImage;
      });
    } else {
      // Default: a solid dark card, no gradient.
      ctx.fillStyle = SHARE_BG;
      ctx.fillRect(0, 0, width, height);
    }

    // Dark overlay so text reads over a custom photo
    if (customBgImage) {
      ctx.fillStyle = "rgba(0, 0, 0, 0.3)";
      ctx.fillRect(0, 0, width, height);
    }

    // Get PnL data
    const pnl = selectedDayForShare?.pnl ?? data?.summary.totalRealizedPnl ?? 0;
    const isPositive = pnl >= 0;
    const trades = selectedDayForShare?.trades ?? data?.summary.totalTrades ?? 0;
    const winRate = ((data?.summary.winRate || 0) * 100).toFixed(0);

    // Logo
    ctx.font = "bold 36px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "left";
    ctx.fillStyle = "white";
    ctx.fillText("[poly", 40, 60);
    ctx.fillStyle = "#D4785A";
    ctx.fillText("x", 40 + ctx.measureText("[poly").width, 60);
    ctx.fillStyle = "white";
    ctx.fillText("]", 40 + ctx.measureText("[polyx").width, 60);

    // Period label
    ctx.textAlign = "center";
    ctx.font = "20px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "rgba(255, 255, 255, 0.8)";
    const periodLabel = selectedDayForShare
      ? new Date(selectedDayForShare.date).toLocaleDateString(undefined, {
          weekday: "long", month: "long", day: "numeric", year: "numeric"
        })
      : period === "calendar"
        ? `${monthNames[calendarMonth - 1]} ${calendarYear}`
        : period === "all" ? "All Time" : `Last ${period.toUpperCase()}`;
    ctx.fillText(`${periodLabel} PnL`, width / 2, height * 0.38);

    // PnL value
    ctx.font = "bold 72px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = isPositive ? "#7FD39B" : "#EF8A80";
    const pnlText = `${isPositive ? "+" : ""}${pnl.toFixed(4)} SOL`;
    ctx.fillText(pnlText, width / 2, height * 0.52);

    // Stats
    ctx.font = "18px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "rgba(255, 255, 255, 0.6)";
    const statsText = selectedDayForShare
      ? `${trades} trade${trades !== 1 ? "s" : ""} • ${(selectedDayForShare.volume || 0).toFixed(4)} SOL volume`
      : `${trades} trades • ${winRate}% win rate`;
    ctx.fillText(statsText, width / 2, height * 0.62);

    // Footer
    ctx.font = "16px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }), 40, height - 40);
    ctx.textAlign = "right";
    ctx.fillText("polyx.trade", width - 40, height - 40);

    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    });
  }, [customBgImage, selectedDayForShare, data, period, calendarMonth, calendarYear, monthNames]);

  // Download card
  const handleDownloadCard = async () => {
    setIsGeneratingCard(true);
    try {
      const blob = await generatePnLCard();
      if (blob) {
        // Phones (and the iOS app, which can't save a download): the share sheet, with Save Image.
        const file = new File([blob], `polyx-pnl-${new Date().toISOString().split("T")[0]}.png`, { type: "image/png" });
        if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({ files: [file] });
            return;
          } catch (e) {
            if ((e as Error)?.name === "AbortError") return;
          }
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `polyx-pnl-${new Date().toISOString().split("T")[0]}.png`;
        a.click();
        URL.revokeObjectURL(url);
      }
    } finally {
      setIsGeneratingCard(false);
    }
  };

  // Copy card to clipboard. Safari (and the iOS app) only allow the write while
  // the tap is still "live", so it starts right away and gets the image as a
  // promise; drawing the card first and then writing is refused as not from a tap.
  const handleCopyCard = () => {
    setIsGeneratingCard(true);
    const png = generatePnLCard().then((b) => {
      if (!b) throw new Error("Card image failed");
      return b;
    });
    const done = (ok: boolean) => {
      setIsGeneratingCard(false);
      if (ok) {
        setCardCopied(true);
        setTimeout(() => setCardCopied(false), 1500);
      }
    };
    try {
      navigator.clipboard
        .write([new ClipboardItem({ "image/png": png })])
        .then(() => done(true))
        .catch(async (err) => {
          // Browsers that want the finished Blob rather than a promise.
          try {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": await png })]);
            done(true);
          } catch {
            console.error("Failed to copy:", err);
            done(false);
          }
        });
    } catch (err) {
      console.error("Failed to copy:", err);
      done(false);
    }
  };

  const strong = isDark ? "text-white" : "text-black";
  const muted = isDark ? "text-white/45" : "text-black/45";
  const isCalendar = period === "calendar";

  // Local history has no calendar map of its own; it's the same days, keyed by date.
  const calendarData = useMemo<Record<string, DailyPnL>>(
    () => data?.calendarData ?? Object.fromEntries((data?.dailyPnL || []).map((d) => [d.date, d])),
    [data]
  );
  const monthKey = `${calendarYear}-${String(calendarMonth).padStart(2, "0")}`;
  const monthDays = useMemo(
    () => Object.values(calendarData)
      .filter((d) => d.date.startsWith(monthKey) && d.trades > 0)
      .sort((a, b) => b.date.localeCompare(a.date)),
    [calendarData, monthKey]
  );

  const total = data?.summary.totalRealizedPnl || 0;
  const startPnl = pnlPoints[0]?.pnl ?? 0;
  const scrubbed = scrub != null ? pnlPoints[scrub] : null;
  const endPoint = scrubbed ?? pnlPoints[pnlPoints.length - 1];
  const change = isCalendar
    ? monthDays.reduce((s, d) => s + d.pnl, 0)
    : endPoint ? endPoint.pnl - startPnl : 0;
  const changeLabel = isCalendar
    ? `${monthNames[calendarMonth - 1]} ${calendarYear}`
    : scrubbed
      ? new Date(scrubbed.t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
      : RANGE_LABEL[period as Range];

  const roundBtn = (on: boolean) =>
    `p-2 rounded-full border backdrop-blur-md transition-colors ${
      on
        ? isDark ? "bg-white/15 border-white/20 text-white" : "bg-black/10 border-black/15 text-black"
        : isDark ? "bg-white/5 border-white/10 hover:bg-white/10 text-white" : "bg-black/5 border-black/10 hover:bg-black/10 text-black"
    }`;

  const open = data?.activePositions || [];
  const closed = data?.closedPositions || [];

  return (
    <UnitCtx.Provider value={{ unit, solUsd }}>
    <div className={strong}>
      {/* Rent to recover from emptied token accounts */}
      <div className="mb-3"><RentBanner /></div>

      <div className="flex items-center justify-between gap-2">
        <div className={`flex items-center p-0.5 rounded-full border backdrop-blur-md ${isDark ? "bg-white/5 border-white/10" : "bg-black/5 border-black/10"}`}>
          {(["sol", "usd"] as const).map((u) => (
            <button
              key={u}
              onClick={() => pickUnit(u)}
              aria-label={u === "sol" ? "Show in SOL" : "Show in USD"}
              className={cn(
                "h-8 w-9 rounded-full flex items-center justify-center text-sm font-semibold transition-colors",
                unit === u ? (isDark ? "bg-white/15 text-white" : "bg-black/10 text-black") : isDark ? "text-white/45" : "text-black/45"
              )}
            >
              {u === "sol" ? <Sol className="h-4 w-4" /> : "$"}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
        <button
          aria-label="Calendar"
          onClick={() => setPeriod(isCalendar ? lastRange : "calendar")}
          className={roundBtn(isCalendar)}
        >
          <CalendarDays className="h-5 w-5" />
        </button>
        <button
          aria-label="Share"
          onClick={() => {
            setSelectedDayForShare(null);
            setShowShareModal(true);
          }}
          className={roundBtn(false)}
        >
          <Share className="h-5 w-5" />
        </button>
        </div>
      </div>

      {/* PnL */}
      <div className="mt-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-4xl font-semibold tracking-tight tabular-nums">
            <Amt v={total} sign icon="h-7 w-7" />
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-sm tabular-nums">
            <span className={cn("inline-flex items-center gap-1 font-medium", change >= 0 ? "text-up" : "text-down")}><Amt v={change} sign icon="h-3 w-3" /></span>
            <span className={muted}>{changeLabel}</span>
          </div>
        </div>
        <div className="mt-2 flex shrink-0 items-center gap-0.5">
          {RANGES.map((r) => (
            <button
              key={r}
              onClick={() => { setPeriod(r); setLastRange(r); }}
              className={cn(
                "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                period === r
                  ? isDark ? "bg-white/[0.08] text-white" : "bg-black/[0.06] text-black"
                  : muted
              )}
            >
              {RANGE_CHIP[r]}
            </button>
          ))}
        </div>
      </div>

      {/* Cumulative PnL, or the month calendar with its days */}
      {isCalendar ? (
        <>
          <PnLCalendar
            year={calendarYear}
            month={calendarMonth}
            data={calendarData}
            onPrevMonth={prevMonth}
            onNextMonth={nextMonth}
            onDayClick={(day) => {
              setSelectedDayForShare(day);
              setShowShareModal(true);
            }}
            monthName={monthNames[calendarMonth - 1]}
            isDark={isDark}
          />
          <div className="mt-2">
            {monthDays.map((day) => (
              <button
                key={day.date}
                onClick={() => {
                  setSelectedDayForShare(day);
                  setShowShareModal(true);
                }}
                className="press flex w-full items-center justify-between py-3 text-left"
              >
                <div>
                  <div className="text-sm font-semibold">
                    {new Date(`${day.date}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                  </div>
                  <div className={`text-xs ${muted}`}>{day.trades} trade{day.trades !== 1 ? "s" : ""}</div>
                </div>
                <div className={cn("flex items-center gap-1 text-sm font-semibold tabular-nums", day.pnl >= 0 ? "text-up" : "text-down")}>
                  <Amt v={day.pnl} sign />
                </div>
              </button>
            ))}
            {monthDays.length === 0 && (
              <p className={`py-8 text-center text-sm ${muted}`}>No trades this month</p>
            )}
          </div>
        </>
      ) : (
        <div className="-mx-1 mt-4">
          <PnlChart points={pnlPoints} onScrub={setScrub} isDark={isDark} />
        </div>
      )}

      {/* Stats */}
      <div className="mt-5 grid grid-cols-4 gap-2">
        <Stat label="Volume" isDark={isDark}>
          <Amt v={data?.summary.totalVolume || 0} />
        </Stat>
        <Stat label="Win rate" isDark={isDark}>{((data?.summary.winRate || 0) * 100).toFixed(0)}%</Stat>
        <Stat label="Streak" isDark={isDark}>
          {data?.summary.currentStreak || 0} day{(data?.summary.currentStreak || 0) === 1 ? "" : "s"}
        </Stat>
        <Stat label="Trades" isDark={isDark}>{data?.summary.totalTrades || 0}</Stat>
      </div>

      {/* Tabs */}
      <div className="mt-7 flex items-center gap-6">
        {([
          ["open", "Open", open.length],
          ["closed", "Closed", closed.length],
          ["launched", "Launched", null],
        ] as const).map(([key, label, count]) => (
          <button
            key={key}
            onClick={() => setActiveTab(key)}
            className={cn("relative pb-2 text-sm font-semibold transition-colors", activeTab === key ? strong : muted)}
          >
            {label}
            {count != null && <span className={cn("ml-1 font-normal", muted)}>{count}</span>}
            {activeTab === key && (
              <span className="absolute bottom-0 left-0 h-0.5 w-5 rounded-full bg-current" />
            )}
          </button>
        ))}
      </div>

      <div className="mt-1">
        {activeTab === "launched" ? (
          <LaunchedSection isDark={isDark} />
        ) : isLoading && !data ? (
          <Spinner />
        ) : activeTab === "open" ? (
          <>
            <div className="mt-2"><PumpCashbackCard isDark={isDark} /></div>
            {open.map((pos) => <PositionRow key={pos.mint} position={pos} isDark={isDark} />)}
            {open.length === 0 && <p className={`py-12 text-center text-sm ${muted}`}>No open positions</p>}
          </>
        ) : (
          <>
            {closed.map((pos) => <PositionRow key={pos.mint} position={pos} isDark={isDark} />)}
            {closed.length === 0 && <p className={`py-12 text-center text-sm ${muted}`}>No closed positions</p>}
          </>
        )}
      </div>

      {/* Hidden canvas for generating share card */}
      <canvas ref={shareCanvasRef} className="hidden" />

      {/* Hidden file input for custom background */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) {
            const reader = new FileReader();
            reader.onload = (ev) => {
              setCustomBgImage(ev.target?.result as string);
            };
            reader.readAsDataURL(file);
          }
        }}
      />

      {/* Share Modal */}
      {showShareModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className={`relative w-full max-w-sm rounded-2xl overflow-hidden border ${isDark ? "bg-[#111] border-white/10" : "bg-white border-black/10"}`}>
            <div className="flex items-center justify-between px-4 pt-4">
              <h3 className="text-base font-semibold">Share PnL</h3>
              <button
                aria-label="Close"
                onClick={() => setShowShareModal(false)}
                className={`p-1.5 rounded-full transition-colors ${isDark ? "hover:bg-white/10 text-white/60" : "hover:bg-black/5 text-black/50"}`}
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Card Preview */}
            <div className="p-4">
              <div
                className="relative w-full aspect-[4/3] rounded-xl overflow-hidden"
                style={{ background: customBgImage ? `url(${customBgImage}) center/cover` : SHARE_BG }}
              >
                {customBgImage && <div className="absolute inset-0 bg-black/30" />}
                <div className="relative h-full flex flex-col justify-between p-4 text-white">
                  <span className="text-xl font-bold">[poly<span className="text-[#D4785A]">x</span>]</span>
                  <div className="text-center">
                    {selectedDayForShare ? (
                      <>
                        <p className="text-xs opacity-80 mb-1">
                          {new Date(selectedDayForShare.date).toLocaleDateString(undefined, {
                            weekday: "long", month: "long", day: "numeric"
                          })}
                        </p>
                        <p className={`text-3xl font-bold ${selectedDayForShare.pnl >= 0 ? "text-up" : "text-down"}`}>
                          {selectedDayForShare.pnl >= 0 ? "+" : ""}{selectedDayForShare.pnl.toFixed(4)} SOL
                        </p>
                        <p className="text-xs opacity-60 mt-1">
                          {selectedDayForShare.trades} trade{selectedDayForShare.trades !== 1 ? "s" : ""}
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="text-xs opacity-80 mb-1">
                          {period === "calendar"
                            ? `${monthNames[calendarMonth - 1]} ${calendarYear}`
                            : period === "all" ? "All Time" : `Last ${period.toUpperCase()}`} PnL
                        </p>
                        <p className={`text-3xl font-bold ${total >= 0 ? "text-up" : "text-down"}`}>
                          {total >= 0 ? "+" : ""}{total.toFixed(4)} SOL
                        </p>
                        <p className="text-xs opacity-60 mt-1">
                          {data?.summary.totalTrades || 0} trades • {((data?.summary.winRate || 0) * 100).toFixed(0)}% win rate
                        </p>
                      </>
                    )}
                  </div>
                  <div className="flex items-center justify-between text-[10px] opacity-60">
                    <span>{new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</span>
                    <span>polyx.trade</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="px-4 pb-4">
              {/* Background */}
              <div className="flex gap-1 mb-3">
                {([
                  [!customBgImage, "Default", () => setCustomBgImage(null)],
                  [!!customBgImage, "Custom", () => fileInputRef.current?.click()],
                ] as const).map(([on, label, act]) => (
                  <button
                    key={label}
                    onClick={act}
                    className={cn(
                      "flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                      on
                        ? isDark ? "bg-white/[0.12] text-white" : "bg-black/[0.08] text-black"
                        : muted
                    )}
                  >
                    {label === "Custom" && <ImageIcon className="w-3 h-3" />}
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={handleCopyCard}
                  disabled={isGeneratingCard}
                  className={cn(
                    "flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl transition-colors disabled:opacity-50",
                    isDark ? "bg-white/[0.08] hover:bg-white/[0.12] text-white" : "bg-black/[0.06] hover:bg-black/10 text-black"
                  )}
                >
                  {cardCopied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  <span className="text-sm font-medium">{cardCopied ? "Copied" : "Copy"}</span>
                </button>
                <button
                  onClick={handleDownloadCard}
                  disabled={isGeneratingCard}
                  className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#D4785A] text-white transition-opacity disabled:opacity-50"
                >
                  {isGeneratingCard ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  <span className="text-sm font-medium">Download</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
    </UnitCtx.Provider>
  );
}

type Range = "1d" | "7d" | "30d" | "all";
const RANGES: Range[] = ["1d", "7d", "30d", "all"];
const RANGE_CHIP: Record<Range, string> = { "1d": "24h", "7d": "7d", "30d": "30d", all: "All" };
const RANGE_LABEL: Record<Range, string> = { "1d": "Past 24h", "7d": "Past 7 days", "30d": "Past 30 days", all: "All time" };
/** The share card's default background: solid, no gradient. */
const SHARE_BG = "#141414";

type Unit = "sol" | "usd";
const UnitCtx = createContext<{ unit: Unit; solUsd: number }>({ unit: "sol", solUsd: 0 });

/** A SOL amount in the chosen unit: SOL with the logo, or dollars. */
function Amt({ v, sign = false, icon = "h-3.5 w-3.5" }: { v: number; sign?: boolean; icon?: string }) {
  const { unit, solUsd } = useContext(UnitCtx);
  if (unit === "usd" && solUsd > 0) {
    const u = v * solUsd;
    const a = Math.abs(u);
    const s = a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1000 ? a.toLocaleString("en-US", { maximumFractionDigits: 0 }) : a.toFixed(2);
    return <>{u < 0 ? "-" : sign ? "+" : ""}${s}</>;
  }
  return <>{sign ? signed(v) : formatNumber(v, 2)}<Sol className={icon} /></>;
}

/** Signed SOL amount: 4 decimals, 2 once it's in the hundreds. */
function signed(v: number) {
  const a = Math.abs(v);
  return `${v < 0 ? "-" : "+"}${a.toFixed(a >= 100 ? 2 : 4)}`;
}

function Spinner() {
  return (
    <div className="flex items-center justify-center py-16">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-current border-t-transparent opacity-40" />
    </div>
  );
}

function Stat({ label, isDark, children }: { label: string; isDark: boolean; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className={`text-xs ${isDark ? "text-white/45" : "text-black/45"}`}>{label}</div>
      <div className="mt-0.5 flex items-center gap-1 truncate text-sm font-semibold tabular-nums">{children}</div>
    </div>
  );
}

function TokenLogo({ src, label }: { src: string | null; label: string }) {
  const [failed, setFailed] = useState(false);
  // The logo arrives on a later poll for fresh launches, so a failure against the
  // old (null/stale) src must not stick.
  useEffect(() => { setFailed(false); }, [src]);
  return (
    <div className="w-10 h-10 rounded-full overflow-hidden bg-white/10 flex-shrink-0">
      {/* unoptimized like every other logo on the site: these are already resized and
          cached by our own /img service, Next's optimizer breaks them. */}
      {src && !failed ? (
        <Image
          src={imgSrc(src)!}
          alt={label}
          width={40}
          height={40}
          unoptimized
          onError={() => setFailed(true)}
          className="w-full h-full object-cover"
        />
      ) : (
        <div className="w-full h-full flex items-center justify-center text-xs font-bold opacity-50">
          {label.slice(0, 2)}
        </div>
      )}
    </div>
  );
}

// PnL Calendar Component
function PnLCalendar({
  year,
  month,
  data,
  onPrevMonth,
  onNextMonth,
  onDayClick,
  monthName,
  isDark,
}: {
  year: number;
  month: number;
  data: Record<string, DailyPnL>;
  onPrevMonth: () => void;
  onNextMonth: () => void;
  onDayClick?: (day: DailyPnL) => void;
  monthName: string;
  isDark: boolean;
}) {
  const daysInMonth = new Date(year, month, 0).getDate();
  const firstDayOfMonth = new Date(year, month - 1, 1).getDay();
  const days = Array.from({ length: daysInMonth }, (_, i) => i + 1);
  const weekDays = ["S", "M", "T", "W", "T", "F", "S"];
  const muted = isDark ? "text-white/40" : "text-black/40";

  return (
    <div className="mt-4">
      <div className="flex items-center justify-between mb-3">
        <button aria-label="Previous month" onClick={onPrevMonth} className={`p-1.5 rounded-full ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}>
          <ChevronLeft className="w-4 h-4" />
        </button>
        <h3 className="text-sm font-semibold">{monthName} {year}</h3>
        <button aria-label="Next month" onClick={onNextMonth} className={`p-1.5 rounded-full ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}>
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>

      <div className="grid grid-cols-7 gap-1 mb-1">
        {weekDays.map((day, i) => (
          <div key={i} className={`text-center text-[10px] font-medium ${muted}`}>{day}</div>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-1">
        {Array.from({ length: firstDayOfMonth }).map((_, i) => (
          <div key={`empty-${i}`} className="aspect-square" />
        ))}
        {days.map((day) => {
          const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
          const dayData = data[dateStr];
          const pnl = dayData?.pnl || 0;
          const hasTrades = dayData && dayData.trades > 0;

          return (
            <div
              key={day}
              onClick={() => hasTrades && dayData && onDayClick?.(dayData)}
              className={cn(
                "aspect-square rounded-lg flex flex-col items-center justify-center text-[10px] tabular-nums transition-transform",
                hasTrades
                  ? pnl > 0
                    ? "bg-up/15 text-up cursor-pointer active:scale-95"
                    : pnl < 0
                    ? "bg-down/15 text-down cursor-pointer active:scale-95"
                    : isDark ? "bg-white/5 text-white/60" : "bg-black/5 text-black/50"
                  : isDark ? "text-white/30" : "text-black/25"
              )}
            >
              <span className="font-medium">{day}</span>
              {hasTrades && (
                <span className="text-[8px] font-medium">
                  {pnl >= 0 ? "+" : ""}{pnl.toFixed(2)}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PositionRow({ position, isDark }: { position: Position; isDark: boolean }) {
  const router = useRouter();
  // Realized + unrealized. Showing realized alone meant every open position read
  // "+0.0000 / +0.0%" forever, you haven't sold, so nothing is realized yet.
  const pnl = position.realizedPnl + position.unrealizedPnl;
  const pnlPercent = position.totalBuyCost > 0 ? (pnl / position.totalBuyCost) * 100 : 0;
  const up = pnl >= 0;
  const label = position.symbol || shortenAddress(position.mint, 4);
  const muted = isDark ? "text-white/45" : "text-black/45";

  return (
    <button
      onClick={() => router.push(`/token/${position.mint}?source=pulse`)}
      className="press flex w-full items-center gap-3 py-3 text-left"
    >
      <TokenLogo src={position.image} label={label} />
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold truncate">{label}</div>
        <div className={`text-xs tabular-nums ${muted}`}>
          {position.isOpen
            ? `${formatNumber(position.currentBalance, 2)} held`
            : `${position.trades} trade${position.trades !== 1 ? "s" : ""}`}
        </div>
      </div>
      <div className="text-right flex-shrink-0">
        <div className={cn("flex items-center justify-end gap-1 text-sm font-semibold tabular-nums", up ? "text-up" : "text-down")}>
          <Amt v={pnl} sign />
        </div>
        <div className={cn("text-xs tabular-nums", up ? "text-up" : "text-down")}>
          {pnlPercent >= 0 ? "+" : ""}{pnlPercent.toFixed(1)}%
        </div>
      </div>
    </button>
  );
}

// Launched coins: every coin this wallet created on the Polyx launchpad, with the
// creator fees it is owed (curve + graduated pool) and one button to claim them all.
function LaunchedSection({ isDark }: { isDark: boolean }) {
  const owner = useMobileWalletStore((s) => s.wallet?.publicKey);
  const [coins, setCoins] = useState<LaunchedCoin[] | null>(null);
  const [claiming, setClaiming] = useState(false);
  const [error, setError] = useState("");
  const reqId = useRef(0);

  const load = useCallback(async () => {
    const id = ++reqId.current;
    if (!owner) { setCoins([]); return; }
    // Demo: the coins launched on this device, nothing on chain.
    const demo = useDemoStore.getState();
    if (demo.isDemo) {
      setCoins(
        Object.values(demo.launches || {})
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((l) => ({
            mint: l.mint, name: l.name, symbol: l.symbol, image: l.image || null, graduated: false,
            curveFees: BigInt(0), poolSolFees: BigInt(0), poolTokenFees: BigInt(0),
            decimals: 6, pool: null, tokenProgram: "",
          }))
      );
      return;
    }
    try {
      const list = await getLaunchedCoins(owner);
      if (id === reqId.current) setCoins(list);
    } catch {
      if (id === reqId.current) setCoins((prev) => prev ?? []);
    }
  }, [owner]);

  useEffect(() => {
    setCoins(null);
    load();
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
  }, [load]);

  const total = useMemo(() => (coins || []).reduce((s, c) => s + claimableSol(c), 0), [coins]);
  const canClaim = !!coins?.some(hasClaimable);
  const muted = isDark ? "text-white/45" : "text-black/45";

  const onClaimAll = async () => {
    if (!coins || !canClaim || claiming) return;
    setError("");
    setClaiming(true);
    try {
      const mnemonic = await useMobileWalletStore.getState().getMnemonic();
      if (!mnemonic) throw new Error("Wallet locked");
      await claimAll(mnemonic, coins);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Claim failed");
    } finally {
      await load();
      setClaiming(false);
    }
  };

  if (coins === null) return <Spinner />;
  if (coins.length === 0) return <p className={`py-12 text-center text-sm ${muted}`}>No launched coins</p>;

  return (
    <div>
      <div className="flex items-center justify-between gap-2 py-3">
        <div>
          <div className={`text-xs ${muted}`}>Claimable</div>
          <div className="mt-0.5 flex items-center gap-1 text-sm font-semibold tabular-nums">
            {total.toFixed(4)}
            <Sol className="h-3.5 w-3.5" />
          </div>
        </div>
        <button
          onClick={onClaimAll}
          disabled={!canClaim || claiming}
          className="flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-[#D4785A] text-white text-xs font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {claiming && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          Claim all
        </button>
      </div>

      {error && (
        <div className="mb-2 text-xs text-down bg-down/10 border border-down/20 rounded-xl px-3 py-2">{error}</div>
      )}

      {coins.map((c) => (
        <LaunchedRow key={c.mint} coin={c} isDark={isDark} />
      ))}
    </div>
  );
}

function LaunchedRow({ coin, isDark }: { coin: LaunchedCoin; isDark: boolean }) {
  const label = coin.symbol || shortenAddress(coin.mint, 4);
  const sol = claimableSol(coin);
  const tokens = Number(coin.poolTokenFees) / 10 ** coin.decimals;
  const muted = isDark ? "text-white/45" : "text-black/45";

  return (
    <Link href={`/token/${coin.mint}?source=pulse`} className="press flex items-center gap-3 py-3">
      <TokenLogo src={coin.image} label={label} />
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold truncate">{label}</div>
        <div className={`text-xs truncate ${muted}`}>
          {coin.name ? `${coin.name} · ` : ""}{coin.graduated ? "Graduated" : "Bonding"}
        </div>
      </div>
      <div className="text-right flex-shrink-0">
        <div className={cn("flex items-center justify-end gap-1 text-sm font-semibold tabular-nums", sol > 0 ? "text-up" : muted)}>
          {sol.toFixed(4)}
          <Sol className="h-3.5 w-3.5" />
        </div>
        {tokens > 0 && (
          <div className={`text-xs tabular-nums ${muted}`}>
            {formatNumber(tokens, 2)} {coin.symbol || ""}
          </div>
        )}
      </div>
    </Link>
  );
}

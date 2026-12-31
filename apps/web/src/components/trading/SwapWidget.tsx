"use client";

import { feeRate } from "@/lib/platformFee";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useDemoStore } from "@/stores/demoStore";
import { useTradeLogStore } from "@/stores/tradeLogStore";
import { tokenPnl } from "@/lib/portfolio";
import { FEE_HEADROOM_SOL } from "@/lib/instantBuy";
import { Loader2, RefreshCw, RotateCcw, Pencil, X, ArrowLeftRight } from "lucide-react";
import { useThemeStore } from "@/stores/themeStore";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
import { createPortal } from "react-dom";
import { OnrampModal } from "@/components/onramp/OnrampModal";
import { applePayAvailable } from "@/lib/polyxPay";
import { feel, noteTrade } from "@/lib/feel";
import { executeSwap as executeClientSwap, executeClientPumpSwap } from "@/lib/mobileSwap";
import { getCurve, quoteTokensOut, quoteSolOut, curvePriceSol, buyOnCurve, sellOnCurve } from "@/lib/polyxLaunchpad";
import { getSolPool, quoteSwap, swapWithSol } from "@/lib/polyxSwap";

type Venue = "jupiter" | "pumpfun" | "polyx" | "polyxpool";

/**
 * Quote a Polyx coin on its own bonding curve, or on its Polyx pool once it has
 * graduated. Neither venue is visible to Jupiter or pump.fun. `out` is in whole
 * units (tokens on a buy, SOL on a sell); `impact` is a percentage.
 */
async function polyxQuote(
  mint: string, isBuy: boolean, amount: number
): Promise<{ out: number; impact: number; venue: "polyx" | "polyxpool" } | null> {
  const curve = await getCurve(mint);
  if (curve && !curve.complete) {
    const out = isBuy ? quoteTokensOut(amount, curve) : quoteSolOut(amount, curve);
    if (!(out > 0)) return null;
    const spot = curvePriceSol(curve);
    const ideal = spot > 0 ? (isBuy ? amount / spot : amount * spot) : 0;
    return { out, impact: ideal > 0 ? Math.max(0, (1 - out / ideal) * 100) : 0, venue: "polyx" };
  }
  const pool = await getSolPool(mint);
  if (!pool) return null;
  const coinIsA = pool.mintA === mint;
  const coinDec = coinIsA ? pool.decimalsA : pool.decimalsB;
  const inDec = isBuy ? 9 : coinDec;
  const outDec = isBuy ? coinDec : 9;
  const q = quoteSwap(BigInt(Math.round(amount * 10 ** inDec)), pool, isBuy ? !coinIsA : coinIsA);
  if (!q) return null;
  return { out: Number(q.amountOut) / 10 ** outDec, impact: q.priceImpact * 100, venue: "polyxpool" };
}

const SOL_MINT = "So11111111111111111111111111111111111111112";

interface QuoteResponse {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  outAmountMin: string;
  priceImpactPct: number;
  slippageBps: number;
  routePlan: Array<{ label: string; percent: number }>;
  source?: Venue;
  _rawQuote?: unknown;
}

interface BalanceResponse {
  walletAddress: string;
  sol: {
    mint: string;
    balance: string;
    uiBalance: number;
    decimals: number;
  };
  tokens: Array<{
    mint: string;
    balance: string;
    uiBalance: number;
    decimals: number;
  }>;
}

interface SwapWidgetProps {
  defaultOutputMint?: string;
  outputSymbol?: string;
  outputDecimals?: number;
  outputImage?: string;
  currentPriceSol?: number;
  // Live market cap in USD, stamped onto each logged fill so the chart's average
  // lines can be pinned to where the trade actually happened.
  currentMarketCapUsd?: number;
  isGraduated?: boolean;
  /** "polyx" when the coin trades on Polyx's own curve/pool, not pump.fun's. */
  launchpad?: "polyx";
  compactMobile?: boolean;
}

interface TokenStats {
  bought: number;      // tokens bought
  sold: number;        // tokens sold
  holding: number;     // tokens still held
  solSpent: number;    // SOL paid in
  solReceived: number; // SOL taken out
  pnlSol: number;      // realized + unrealized, in SOL
  pnlPercent: number;
}

  // Compact SOL: these sit in a narrow four-column row, so keep them short but never
  // round a real position down to "0".
  const fmtSol = (v: number) => {
    const a = Math.abs(v);
    if (a === 0) return "0";
    if (a >= 100) return v.toFixed(1);
    if (a >= 1) return v.toFixed(2);
    if (a >= 0.001) return v.toFixed(3);
    // Fixed, not exponential. A PnL of "+1.3e-4" is unreadable at a glance in a stats
    // row, "+0.0001" says the same thing and lines up with the column above it.
    return v.toFixed(4);
  };

// Sound effects for trades
const CARD_BUY_ON = !!process.env.NEXT_PUBLIC_CROSSMINT_CLIENT_API_KEY;

const playTradeSound = (isBuy: boolean) => {
  try {
    const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();

    oscillator.connect(gainNode);
    gainNode.connect(audioContext.destination);

    if (isBuy) {
      // Buy sound: ascending ding (C5 -> E5 -> G5)
      oscillator.frequency.setValueAtTime(523.25, audioContext.currentTime); // C5
      oscillator.frequency.setValueAtTime(659.25, audioContext.currentTime + 0.1); // E5
      oscillator.frequency.setValueAtTime(783.99, audioContext.currentTime + 0.2); // G5
      oscillator.type = 'sine';
    } else {
      // Sell sound: descending ding (G5 -> E5 -> C5)
      oscillator.frequency.setValueAtTime(783.99, audioContext.currentTime); // G5
      oscillator.frequency.setValueAtTime(659.25, audioContext.currentTime + 0.1); // E5
      oscillator.frequency.setValueAtTime(523.25, audioContext.currentTime + 0.2); // C5
      oscillator.type = 'sine';
    }

    gainNode.gain.setValueAtTime(0.3, audioContext.currentTime);
    gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.3);

    oscillator.start(audioContext.currentTime);
    oscillator.stop(audioContext.currentTime + 0.3);
  } catch (e) {
    // Audio not supported or blocked - fail silently
  }
};

export function SwapWidget({
  defaultOutputMint,
  outputSymbol = "TOKEN",
  outputDecimals = 9,
  outputImage,
  currentPriceSol = 0,
  currentMarketCapUsd = 0,
  isGraduated = true,
  launchpad,
  compactMobile = false,
}: SwapWidgetProps) {
  const isPolyx = launchpad === "polyx";
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();
  const { showToast } = useToast();
  const [inputAmount, setInputAmount] = useState("");
  const [slippage] = useState(3000); // 30% default slippage for memecoins
  const [quote, setQuoteRaw] = useState<QuoteResponse | null>(null);
  // Every route quotes the swap itself; what you receive is 1% less (the platform
  // fee comes off the SOL side), so the box and the trade log show that.
  const setQuote = useCallback((q: QuoteResponse | null) => {
    const k = 1 - feeRate();
    setQuoteRaw(q && k < 1 ? {
      ...q,
      outAmount: String(Math.floor(Number(q.outAmount) * k)),
      outAmountMin: q.outAmountMin ? String(Math.floor(Number(q.outAmountMin) * k)) : q.outAmountMin,
    } : q);
  }, []);
  const [balance, setBalance] = useState<BalanceResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isBuy, setIsBuy] = useState(true);
  // A landed trade gets the success haptic + chime; a failure buzzes.
  useEffect(() => { if (success) { feel("success"); noteTrade(); } }, [success]);
  useEffect(() => { if (error) feel("error"); }, [error]);
  const [tradingSource, setTradingSource] = useState<Venue | null>(null);
  // Sell mode: percentage vs absolute amount toggle
  const [sellMode, setSellMode] = useState<"percent" | "amount">("percent");
  const [selectedPercent, setSelectedPercent] = useState<number | null>(null);
  // Custom percentage editing
  const [isEditingPercents, setIsEditingPercents] = useState(false);
  const [customPercents, setCustomPercents] = useState([5, 25, 50, 100]);
  const [editingPercents, setEditingPercents] = useState([5, 25, 50, 100]);
  // Custom SOL buy amounts editing
  const [isEditingSolAmounts, setIsEditingSolAmounts] = useState(false);
  const [customSolAmounts, setCustomSolAmounts] = useState([0.1, 0.25, 0.5, 1]);
  const [editingSolAmounts, setEditingSolAmounts] = useState([0.1, 0.25, 0.5, 1]);
  // Token stats (bought/sold/holding/PnL) computed LIVE from the local trade log +
  // current price, so PnL reflects unrealized value and updates as the price moves.
  const loggedTrades = useTradeLogStore((s) => s.trades);
  const isDemoStats = useDemoStore((s) => s.isDemo);
  const demoTradesStats = useDemoStore((s) => s.trades);
  const demoPositions = useDemoStore((s) => s.positions);
  const tokenStats = useMemo<TokenStats | null>(() => {
    if (!defaultOutputMint) return null;
    const rows = isDemoStats
      ? demoTradesStats.filter((t) => t.mint === defaultOutputMint)
      : loggedTrades.filter(
          (t) => t.mint === defaultOutputMint && (!wallet?.publicKey || t.wallet === wallet.publicKey)
        );
    if (!rows.length) return { bought: 0, sold: 0, holding: 0, solSpent: 0, solReceived: 0, pnlSol: 0, pnlPercent: 0 };
    const p = tokenPnl(rows, currentPriceSol);
    // Holding is what the wallet actually holds once the balance has loaded. The log
    // can only approximate it (a buy is logged at its quote, not its exact fill), and
    // after a 100% sell that left a phantom remainder nobody could sell.
    // Same source the sell button checks, so "Holding 32.6M" can never sit next to
    // "Insufficient": the paper wallet in demo, the chain otherwise.
    const onChain = isDemoStats
      ? demoPositions[defaultOutputMint]?.uiAmount ?? 0
      : balance && balance.walletAddress === wallet?.publicKey
        ? balance.tokens.find((t) => t.mint === defaultOutputMint)?.uiBalance ?? 0
        : null;
    return {
      bought: p.bought, sold: p.sold, holding: onChain ?? p.holding,
      solSpent: p.solSpent, solReceived: p.solReceived,
      pnlSol: p.totalPnl, pnlPercent: p.pnlPercent,
    };
  }, [defaultOutputMint, loggedTrades, demoTradesStats, demoPositions, isDemoStats, wallet?.publicKey, currentPriceSol, balance]);

  // Position row units: USD, SOL, or token amounts. Tap the switch to cycle; remembered.
  const [statUnit, setStatUnit] = useState<"usd" | "sol" | "tok">("usd");
  useEffect(() => {
    try { const u = localStorage.getItem("polyx-stat-unit"); if (u === "usd" || u === "sol" || u === "tok") setStatUnit(u); } catch {}
  }, []);
  const cycleStatUnit = () => setStatUnit((u) => {
    const next = u === "usd" ? "sol" : u === "sol" ? "tok" : "usd";
    try { localStorage.setItem("polyx-stat-unit", next); } catch {}
    return next;
  });
  const [solUsd, setSolUsd] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => fetch("/api/tickers").then((r) => r.json()).then((t) => {
      const p = Array.isArray(t) ? Number(t.find((x: { symbol: string }) => x.symbol === "SOL")?.price) : 0;
      if (alive && p > 0) setSolUsd(p);
    }).catch(() => {});
    load();
    const id = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const fmtTokAmt = (v: number) =>
    v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : v.toFixed(v < 1 && v > 0 ? 4 : 0);
  const fmtUsdAmt = (v: number) => {
    const a = Math.abs(v);
    const n = a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}K` : a >= 1 ? a.toFixed(2) : a.toFixed(a === 0 ? 0 : 3);
    return "$" + n;
  };
  const statsRow = (() => {
    const st = tokenStats ?? { bought: 0, sold: 0, holding: 0, solSpent: 0, solReceived: 0, pnlSol: 0, pnlPercent: 0 };
    const holdSol = st.holding * (currentPriceSol || 0);
    const usdOk = solUsd > 0;
    const unit = statUnit === "usd" && !usdOk ? "sol" : statUnit;
    const money = (sol: number) => (unit === "usd" ? fmtUsdAmt(sol * solUsd) : `${fmtSol(sol)} SOL`);
    const bought = unit === "tok" ? fmtTokAmt(st.bought) : money(st.solSpent);
    const sold = unit === "tok" ? fmtTokAmt(st.sold) : money(st.solReceived);
    const holding = unit === "tok" ? fmtTokAmt(st.holding) : money(holdSol);
    const pnlAbs = unit === "usd" ? fmtUsdAmt(st.pnlSol * solUsd) : `${fmtSol(Math.abs(st.pnlSol))} SOL`;
    const sign = st.pnlSol > 0 ? "+" : st.pnlSol < 0 ? "-" : "+";
    const pnlTone = st.pnlSol > 0 ? "text-up" : st.pnlSol < 0 ? "text-down" : isDark ? "text-white/50" : "text-gray-500";
    const label = cn("text-[11px]", isDark ? "text-white/30" : "text-gray-400");
    return (
      <div className="grid grid-cols-4 gap-2 items-start">
        <div className="flex flex-col items-center gap-0.5 text-center">
          <div className={label}>Bought</div>
          <div className="text-[13px] font-semibold tabular-nums text-up">{bought}</div>
        </div>
        <div className="flex flex-col items-center gap-0.5 text-center">
          <div className={label}>Sold</div>
          <div className="text-[13px] font-semibold tabular-nums text-down">{sold}</div>
        </div>
        <div className="flex flex-col items-center gap-0.5 text-center">
          <div className={label}>Holding</div>
          <div className={cn("text-[13px] font-semibold tabular-nums", isDark ? "text-white/80" : "text-gray-800")}>{holding}</div>
        </div>
        <div className="flex flex-col items-center gap-0.5 text-center">
          <button
            type="button"
            onClick={cycleStatUnit}
            aria-label={`Show in ${unit === "usd" ? "SOL" : unit === "sol" ? "tokens" : "USD"}`}
            className={cn("inline-flex items-center gap-1", label)}
          >
            PnL <ArrowLeftRight className="h-3 w-3" />
          </button>
          <div className={cn("text-[13px] font-semibold tabular-nums leading-tight", pnlTone)}>
            <div>{sign}{unit === "usd" ? pnlAbs.replace("$-", "$") : pnlAbs}</div>
            <div className="text-[10px] opacity-70">{st.pnlPercent >= 0 ? "+" : ""}{st.pnlPercent.toFixed(1)}%</div>
          </div>
        </div>
      </div>
    );
  })();

  const inputMint = isBuy ? SOL_MINT : defaultOutputMint;
  const outputMint = isBuy ? defaultOutputMint : SOL_MINT;
  const inputSymbol = isBuy ? "SOL" : outputSymbol;
  const inputDecimals = isBuy ? 9 : outputDecimals;
  const amountNum = parseFloat(inputAmount);
  const amountValid = !isNaN(amountNum) && amountNum > 0;
  // Where the swap will actually execute. Known from the coin itself, it does NOT
  // need the quote to come back, which is why the button no longer waits on one.
  const venue: Venue = tradingSource ?? (isPolyx ? (isGraduated ? "polyxpool" : "polyx") : isGraduated ? "jupiter" : "pumpfun");

  // Track if user has no wallet (400 response) - don't keep polling
  const [noWallet, setNoWallet] = useState(false);

  const fetchBalance = useCallback(async () => {
    // Demo mode: synth a balance from the paper-trading store, no network.
    const demo = useDemoStore.getState();
    if (demo.isDemo) {
      setBalance({
        walletAddress: wallet?.publicKey || "",
        sol: {
          mint: "So11111111111111111111111111111111111111112",
          balance: String(Math.round(demo.solBalance * 1e9)),
          uiBalance: demo.solBalance,
          decimals: 9,
        },
        tokens: Object.values(demo.positions).map((p) => ({
          mint: p.mint,
          balance: String(Math.round(p.uiAmount * 1e6)),
          uiBalance: p.uiAmount,
          decimals: 6,
        })),
      });
      return;
    }
    if (!wallet || noWallet) return;
    try {
      const res = await fetch(`/api/trading/balance?address=${wallet.publicKey}`);
      if (res.ok) {
        const data = await res.json();
        setBalance(data);
      } else if (res.status === 400) {
        // User doesn't have a wallet yet - stop polling
        setNoWallet(true);
      }
    } catch (err) {
      console.error("Failed to fetch balance:", err);
    }
  }, [wallet, noWallet]);


  useEffect(() => {
    fetchBalance();
    // Auto-refresh balance every 30 seconds (balance updates immediately after swaps anyway)
    const interval = setInterval(() => {
      fetchBalance();
    }, 30000);
    return () => clearInterval(interval);
  }, [fetchBalance]);

  useEffect(() => {
    const fetchQuote = async () => {
      if (!inputAmount || !inputMint || !outputMint) {
        setQuote(null);
        setTradingSource(null);
        return;
      }

      const amountNum = parseFloat(inputAmount);
      if (isNaN(amountNum) || amountNum <= 0) {
        setQuote(null);
        setTradingSource(null);
        return;
      }

      const rawAmount = Math.floor(amountNum * Math.pow(10, inputDecimals)).toString();
      setLoading(true);
      setError(null);

      try {
        // Polyx coins: priced straight off our own curve (or pool), client-side.
        if (isPolyx) {
          const tokenMint = isBuy ? outputMint : inputMint;
          const q = await polyxQuote(tokenMint, isBuy, amountNum);
          if (!q) throw new Error("This trade is too large for the curve right now");
          const outDec = isBuy ? outputDecimals : 9;
          const outRaw = Math.floor(q.out * 10 ** outDec);
          setQuote({
            inputMint, outputMint, inAmount: rawAmount,
            outAmount: String(outRaw),
            outAmountMin: String(Math.floor(outRaw * (1 - slippage / 10000))),
            priceImpactPct: q.impact,
            slippageBps: slippage,
            routePlan: [{ label: q.venue === "polyx" ? "Polyx" : "Polyx pool", percent: 100 }],
            source: q.venue,
          });
          setTradingSource(q.venue);
          return;
        }
        // Bonding-curve (not graduated) coins → pump.fun native route on OUR RPC,
        // NO Jupiter. Only graduated coins (trading on the Raydium/PumpSwap AMM) fall
        // through to Jupiter, where an aggregator is actually required to find a pool.
        if (!isGraduated) {
          const pumpRes = await fetch(
            `/api/trading/pump-quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${rawAmount}&slippage=${slippage}`
          );
          const pumpData = await pumpRes.json();
          if (pumpRes.ok) {
            setQuote({ ...pumpData, source: "pumpfun" });
            setTradingSource("pumpfun");
            return;
          }
          // Not on the curve anymore (just graduated) → fall through to Jupiter.
        }

        // Graduated coin (on the AMM) → Jupiter router.
        const res = await fetch(
          `/api/trading/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${rawAmount}&slippage=${slippage}`
        );
        const data = await res.json();
        if (res.ok) {
          setQuote({ ...data, source: "jupiter" });
          setTradingSource("jupiter");
          return;
        }

        let errorMsg = data.error || "Failed to get quote";
        if (errorMsg.includes("Unauthorized") || errorMsg.includes("401")) {
          errorMsg = "RPC connection error. Please try again later.";
        }
        throw new Error(errorMsg);
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : "Quote failed";
        if (!errorMsg.includes("No route found")) {
          setError(errorMsg);
        }
        setQuote(null);
        setTradingSource(null);
      } finally {
        setLoading(false);
      }
    };

    const debounce = setTimeout(fetchQuote, 150);
    return () => clearTimeout(debounce);
  }, [inputAmount, inputMint, outputMint, slippage, inputDecimals, isGraduated, isPolyx, isBuy, outputDecimals]);

  // What the swap moves, WITHOUT needing the quote.
  //
  // The quote was never an input to execution, executeSwap()/executeClientPumpSwap()
  // each fetch their own quote and build their own transaction from the raw amount.
  // It was only ever feeding the display and the trade log, so gating the button on
  // it just made every buy wait on a round trip for nothing. When it happens to be
  // loaded we use it (it's exact); otherwise we estimate off the live price, and the
  // trade log gets corrected either way once the fill is known.
  const estimateFill = () => {
    const outDec = isBuy ? outputDecimals : 9;
    const fromQuote = quote ? Number(quote.outAmount) / Math.pow(10, outDec) : 0;
    if (fromQuote > 0) return fromQuote;
    if (!(currentPriceSol > 0)) return 0;
    return isBuy ? amountNum / currentPriceSol : amountNum * currentPriceSol;
  };

  const getInputBalance = () => {
    if (!balance) return 0;
    if (inputMint === SOL_MINT) {
      return balance.sol.uiBalance;
    }
    // For sell mode, find the token by mint address
    const token = balance.tokens.find((t) => t.mint === inputMint);
    return token?.uiBalance || 0;
  };

  /**
   * Can this trade actually pay for itself?
   *
   * Checked BEFORE signing, because the swap paths send with skipPreflight, an
   * unaffordable transaction gets broadcast anyway, never lands, and then confirmation
   * polls for its full 45s timeout before admitting it. That is the "just loads
   * forever" symptom, and the trade was doomed before it left the browser.
   *
   * Only reported once a balance has actually loaded; `balance === null` means we
   * don't know yet, and blocking on "unknown" would be its own bug.
   */
  const needed = isBuy ? amountNum + FEE_HEADROOM_SOL : amountNum;
  const insufficient =
    !!balance && amountValid && needed > getInputBalance() + 1e-9;

  // Out of SOL on a buy: pay with Apple Pay / card instead (lands as this coin).
  const [cardOpen, setCardOpen] = useState(false);
  const cardBuy = isBuy && insufficient && CARD_BUY_ON && !isPolyx && !!outputMint && !useDemoStore.getState().isDemo;
  const cardModal = cardOpen && typeof document !== "undefined"
    ? createPortal(
        <OnrampModal isOpen onClose={() => setCardOpen(false)} targetMint={outputMint} targetSymbol={outputSymbol} />,
        document.body
      )
    : null;
  const onAction = () => (cardBuy ? setCardOpen(true) : handleSwap());

  const handleSwap = async () => {
    if (!amountValid || !inputMint || !outputMint) return;
    if (inputMint === outputMint) return; // nothing to swap
    if (insufficient) {
      const msg = isBuy
        ? `Not enough SOL, you have ${getInputBalance().toFixed(4)}, this needs ~${needed.toFixed(4)}`
        : `Not enough ${outputSymbol} to sell`;
      setError(msg);
      showToast(msg, "error");
      return;
    }

    // Demo mode: simulate the trade against the paper balance, never hits chain.
    const demo = useDemoStore.getState();
    if (demo.isDemo) {
      const spend = amountNum;
      // Can't spend SOL / tokens you don't have.
      if (isBuy && spend > demo.solBalance + 1e-9) {
        setError(`Insufficient balance, you have ${demo.solBalance.toFixed(3)} SOL`);
        return;
      }
      if (!isBuy) {
        const held = demo.positions[inputMint]?.uiAmount || 0;
        if (spend > held + 1e-6) {
          setError("Insufficient token balance");
          return;
        }
      }
      const outUi = estimateFill();
      if (!(outUi > 0)) {
        setError("No price yet, try again in a moment");
        return;
      }
      // capUsd pins the chart's average lines at this fill, same as a real trade.
      const cap = currentMarketCapUsd > 0 ? currentMarketCapUsd : undefined;
      if (isBuy) demo.paperBuy(outputMint, outputSymbol, spend, outUi, cap);
      else demo.paperSell(inputMint, outUi, spend, cap); // (mint, solReceived, tokensSold)
      playTradeSound(isBuy);
      showToast(
        isBuy
          ? `Bought ${spend} SOL of ${outputSymbol}`
          : `Sold ${fmtTok(spend)} ${outputSymbol} for ${fmtSol(outUi)} SOL`,
        "success"
      );
      setSuccess("Transaction successful!");
      setInputAmount("");
      setQuote(null);
      setTradingSource(null);
      fetchBalance();
      return;
    }

    setSwapping(true);
    setError(null);
    setSuccess(null);

    try {
      const rawAmount = Math.floor(amountNum * Math.pow(10, inputDecimals)).toString();

      // The OTHER leg of the trade, for the log: tokens received on a buy, SOL out on
      // a sell. Usually already known (the debounced quote landed while you were
      // reading the panel), but clicking a preset fires faster than that, and logging
      // a 0 there would poison the cost basis and the chart's average lines. Kicked
      // off in parallel with signing so it costs no wall clock.
      const fillPromise: Promise<number> = (async () => {
        const local = estimateFill();
        if (local > 0) return local;
        if (isPolyx) {
          const q = await polyxQuote(isBuy ? outputMint! : inputMint!, isBuy, amountNum).catch(() => null);
          return q?.out || 0;
        }
        try {
          const path = venue === "pumpfun" ? "pump-quote" : "quote";
          const r = await fetch(
            `/api/trading/${path}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${rawAmount}&slippage=${slippage}`
          );
          if (!r.ok) return 0;
          const j = await r.json();
          return Number(j.outAmount) / Math.pow(10, isBuy ? outputDecimals : 9) || 0;
        } catch {
          return 0;
        }
      })();

      // Try client-side swap first (for mobile wallets with local mnemonic).
      // Works for BOTH Jupiter (graduated) and pump.fun (bonding curve) so a buy
      // never requires a server session, the persisted wallet signs locally.
      const mnemonic = await useMobileWalletStore.getState().getMnemonic();

      if (mnemonic) {
        let result: { signature: string; explorerUrl: string } | undefined;
        if (venue === "polyx") {
          const tokenMint = isBuy ? outputMint! : inputMint!;
          result = isBuy
            ? await buyOnCurve(mnemonic, tokenMint, amountNum, undefined, slippage / 10000)
            : await sellOnCurve(mnemonic, tokenMint, amountNum, 0, slippage / 10000);
          // A full exit leaves an empty token account holding rent; close it, as the
          // pump.fun and Jupiter paths do.
          if (!isBuy) import("@/lib/rent").then((r) => r.closeTokenAccountIfEmpty(mnemonic, tokenMint)).catch(() => {});
        } else if (venue === "polyxpool") {
          const tokenMint = isBuy ? outputMint! : inputMint!;
          result = await swapWithSol(mnemonic, tokenMint, amountNum, isBuy ? "solToToken" : "tokenToSol", slippage);
          if (!isBuy) import("@/lib/rent").then((r) => r.closeTokenAccountIfEmpty(mnemonic, tokenMint)).catch(() => {});
        } else if (venue === "jupiter") {
          result = await executeClientSwap(mnemonic, inputMint!, outputMint!, rawAmount, slippage);
        } else {
          const tokenMint = isBuy ? outputMint! : inputMint!;
          result = await executeClientPumpSwap(mnemonic, tokenMint, rawAmount, slippage, isBuy);
        }
        const filled = await fillPromise;

        // Record the trade locally so B/S bubbles + portfolio show it instantly and
        // reliably, the shared feed's trader field is too flaky to depend on.
        if (wallet?.publicKey) {
          const tokenMint = isBuy ? outputMint! : inputMint!;
          // A buy knows its SOL exactly (it's what you typed); a sell knows its
          // token count exactly. The other leg comes from the fill estimate.
          const solAmount = isBuy ? amountNum : filled;
          const tokenAmount = isBuy ? filled : amountNum;
          const entry = {
            mint: tokenMint,
            symbol: outputSymbol,
            side: (isBuy ? "buy" : "sell") as "buy" | "sell",
            solAmount,
            tokenAmount,
            ts: Date.now(),
            wallet: wallet.publicKey,
            signature: result?.signature,
            image: outputImage,
            // Pin the level NOW. Recovering it later from the candle covering this
            // fill reads a `close` that keeps moving until that candle closes.
            capUsd: currentMarketCapUsd > 0 ? currentMarketCapUsd : undefined,
          };
          useTradeLogStore.getState().addTrade(entry);
          // Then replace the estimate with what the chain says happened (all fees in),
          // so PnL is the real exit PnL. Same signature, so it overwrites in place.
          if (result?.signature) {
            const owner = wallet.publicKey;
            import("@/lib/actualFill").then(({ actualFill }) => actualFill(result!.signature, owner, tokenMint)).then((real) => {
              if (real && Math.abs(real.tok) > 0 && Math.abs(real.sol) > 0) {
                useTradeLogStore.getState().addTrade({ ...entry, solAmount: Math.abs(real.sol), tokenAmount: Math.abs(real.tok) });
              }
            }).catch(() => {});
          }
        }

        // Confirmation says what you SPENT, in SOL, that's the number you chose and
        // the one that matters. The token count is an estimate until the fill lands.
        playTradeSound(isBuy);
        showToast(
          isBuy
            ? `Bought ${amountNum} SOL of ${outputSymbol}`
            : `Sold ${fmtTok(amountNum)} ${outputSymbol}${filled > 0 ? ` for ${fmtSol(filled)} SOL` : ""}`,
          "success"
        );

        setSuccess("Transaction successful!");
        setInputAmount("");
        setQuote(null);
        setTradingSource(null);
        fetchBalance();
        return;
      }

      // No local seed means nothing can sign: wallets are non-custodial and the
      // server holds no keys, so there is no server-side fallback.
      throw new Error(
        wallet
          ? "Wallet locked, re-import your recovery phrase in Settings to enable trading on this device."
          : "No wallet on this device, create or import one to trade."
      );
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : "Swap failed";
      setError(errorMsg);
      showToast(errorMsg, "error");
    } finally {
      setSwapping(false);
    }
  };

  // Compact token count for labels/toasts (5,432,109 -> 5.43M).
  const fmtTok = (v: number) =>
    v >= 1e9 ? `${(v / 1e9).toFixed(2)}B`
    : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M`
    : v >= 1e3 ? `${(v / 1e3).toFixed(2)}K`
    : v.toFixed(v < 1 ? 4 : 2);

  // The button says what you are SPENDING, not what a quote thinks you'll receive.
  // "Buy 0.5 SOL" is known instantly; "Buy → 6,427,519 MEME" needed a round trip and
  // was stale by the time you read it anyway.
  // Name the POOL the swap goes through, not the aggregator that found it. "Jupiter"
  // is a router, not a venue, it told you nothing about where your size was going.
  // Graduated coins carry the real pool in the route plan (PumpSwap, Raydium, Meteora...).
  const venueLabel = () => {
    if (venue === "pumpfun") return "Pump.fun";
    if (venue === "polyx") return "Polyx";
    if (venue === "polyxpool") return "Polyx pool";
    const hops = quote?.routePlan?.map((s) => s.label).filter(Boolean) ?? [];
    if (!hops.length) return "AMM";
    return [...new Set(hops)].join(" → ");
  };

  const actionLabel = () => {
    if (!amountValid) return "Enter Amount";
    if (cardBuy) return applePayAvailable() ? "Buy with Apple Pay" : "Buy with card";
    if (insufficient) return isBuy ? "Insufficient SOL" : `Insufficient ${outputSymbol}`;
    if (isBuy) return `Buy ${amountNum} SOL`;
    if (sellMode === "percent" && selectedPercent) return `Sell ${selectedPercent}% ${outputSymbol}`;
    return `Sell ${fmtTok(amountNum)} ${outputSymbol}`;
  };

  // Handle sell percentage selection
  const handleSellPercent = (percent: number) => {
    setSelectedPercent(percent);
    const tokenBalance = getInputBalance();
    if (tokenBalance > 0) {
      const amount = (tokenBalance * percent) / 100;
      setInputAmount(amount.toString());
    }
  };

  // Toggle sell mode between percentage and absolute amount
  const toggleSellMode = () => {
    setSellMode(prev => prev === "percent" ? "amount" : "percent");
    setSelectedPercent(null);
    setInputAmount("");
  };

  // Save custom percentages
  const saveCustomPercents = () => {
    const sorted = [...editingPercents].sort((a, b) => a - b);
    setCustomPercents(sorted);
    setIsEditingPercents(false);
  };

  // Save custom SOL amounts
  const saveCustomSolAmounts = () => {
    const sorted = [...editingSolAmounts].sort((a, b) => a - b);
    setCustomSolAmounts(sorted);
    setIsEditingSolAmounts(false);
  };

  if (!wallet) {
    return (
      <div className={cn(
        "rounded-2xl border p-4",
        isDark ? "bg-[#0d0d0d] border-white/10" : "bg-white border-gray-200"
      )}>
        <p className={cn("text-sm text-center", isDark ? "text-white/50" : "text-gray-500")}>Create a wallet to trade</p>
      </div>
    );
  }

  // Compact mobile version - just quick buttons and pencil
  if (compactMobile) {
    return (
      <div className={cn(
        "rounded-2xl border p-3",
        isDark ? "bg-[#0d0d0d] border-white/10" : "bg-white border-gray-200"
      )}>
        {cardModal}
        {/* Buy/Sell toggle */}
        <div className={cn("flex gap-1 mb-3 p-0.5 rounded-full", isDark ? "bg-black/40" : "bg-gray-100")}>
          <button
            onClick={() => setIsBuy(true)}
            className={cn(
              "flex-1 py-2 rounded-full text-xs font-medium transition-colors",
              isBuy
                ? "bg-[#7FD39B] text-black"
                : isDark ? "text-white/50" : "text-gray-400"
            )}
          >
            Buy
          </button>
          <button
            onClick={() => setIsBuy(false)}
            className={cn(
              "flex-1 py-2 rounded-full text-xs font-medium transition-colors",
              !isBuy
                ? "bg-down text-white"
                : isDark ? "text-white/50" : "text-gray-400"
            )}
          >
            Sell
          </button>
        </div>


        {/* Quick amount buttons */}
        {isBuy ? (
          <div className="flex gap-1.5 items-center">
            {isEditingSolAmounts ? (
              /* Editing SOL amounts */
              <div className="flex-1 flex gap-1">
                {editingSolAmounts.map((amt, i) => (
                  <input
                    key={i}
                    type="number"
                    value={amt}
                    onChange={(e) => {
                      const newVal = parseFloat(e.target.value) || 0;
                      setEditingSolAmounts(prev => {
                        const copy = [...prev];
                        copy[i] = Math.max(0.01, newVal);
                        return copy;
                      });
                    }}
                    className={cn(
                      "w-12 py-2 px-1 rounded-lg text-xs font-mono text-center outline-none",
                      isDark
                        ? "text-white bg-white/10 border border-white/20"
                        : "text-gray-900 bg-gray-100 border border-gray-300"
                    )}
                    step="0.01"
                    min="0.01"
                  />
                ))}
                <button
                  onClick={saveCustomSolAmounts}
                  className="px-2 py-2 rounded-lg text-xs bg-[#7FD39B] text-black"
                >
                  ✓
                </button>
                <button
                  onClick={() => {
                    setEditingSolAmounts([...customSolAmounts]);
                    setIsEditingSolAmounts(false);
                  }}
                  className={cn(
                    "px-2 py-2 rounded-lg text-xs",
                    isDark ? "text-white/50 bg-white/5" : "text-gray-500 bg-gray-50"
                  )}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ) : (
              /* Normal SOL amount buttons */
              <>
                {customSolAmounts.map((amt) => (
                  <button
                    key={amt}
                    onClick={() => setInputAmount(amt.toString())}
                    className={cn(
                      "flex-1 py-2.5 rounded-full text-xs font-mono transition-colors border",
                      inputAmount === amt.toString()
                        ? "bg-[#7FD39B]/20 text-[#7FD39B] border-[#7FD39B]/50"
                        : isDark
                          ? "text-white/60 bg-white/5 hover:bg-white/10 border-white/10"
                          : "text-gray-600 bg-gray-50 hover:bg-gray-100 border-gray-200"
                    )}
                  >
                    {amt}
                  </button>
                ))}
                <button
                  onClick={() => {
                    setEditingSolAmounts([...customSolAmounts]);
                    setIsEditingSolAmounts(true);
                  }}
                  className={cn(
                    "p-2 transition-colors",
                    isDark ? "text-white/40 hover:text-white/70" : "text-gray-400 hover:text-gray-600"
                  )}
                  title="Edit SOL amounts"
                >
                  <Pencil className="w-4 h-4" />
                </button>
              </>
            )}
          </div>
        ) : (
          /* Sell mode: percentage buttons with pencil */
          <div className="flex gap-1.5 items-center">
            {isEditingPercents ? (
              /* Editing mode */
              <div className="flex-1 flex gap-1">
                {editingPercents.map((pct, i) => (
                  <input
                    key={i}
                    type="number"
                    value={pct}
                    onChange={(e) => {
                      const newVal = parseInt(e.target.value) || 0;
                      setEditingPercents(prev => {
                        const copy = [...prev];
                        copy[i] = Math.min(100, Math.max(1, newVal));
                        return copy;
                      });
                    }}
                    className={cn(
                      "w-12 py-2 px-1 rounded-lg text-xs font-mono text-center outline-none",
                      isDark
                        ? "text-white bg-white/10 border border-white/20"
                        : "text-gray-900 bg-gray-100 border border-gray-300"
                    )}
                    min="1"
                    max="100"
                  />
                ))}
                <button
                  onClick={saveCustomPercents}
                  className="px-2 py-2 rounded-lg text-xs bg-[#D4785A] text-white"
                >
                  ✓
                </button>
                <button
                  onClick={() => {
                    setEditingPercents([...customPercents]);
                    setIsEditingPercents(false);
                  }}
                  className={cn(
                    "px-2 py-2 rounded-lg text-xs",
                    isDark ? "text-white/50 bg-white/5" : "text-gray-500 bg-gray-50"
                  )}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ) : (
              /* Normal percentage buttons */
              <>
                {customPercents.map((pct) => (
                  <button
                    key={pct}
                    onClick={() => handleSellPercent(pct)}
                    className={cn(
                      "flex-1 py-2.5 rounded-full text-xs font-mono transition-colors border",
                      selectedPercent === pct
                        ? "bg-down/15 text-down border-down/50"
                        : isDark
                          ? "text-white/60 bg-white/5 hover:bg-white/10 border-white/10"
                          : "text-gray-600 bg-gray-50 hover:bg-gray-100 border-gray-200"
                    )}
                  >
                    {pct}%
                  </button>
                ))}
                <button
                  onClick={() => {
                    setEditingPercents([...customPercents]);
                    setIsEditingPercents(true);
                  }}
                  className={cn(
                    "p-2 transition-colors",
                    isDark ? "text-white/40 hover:text-white/70" : "text-gray-400 hover:text-gray-600"
                  )}
                  title="Edit percentages"
                >
                  <Pencil className="w-4 h-4" />
                </button>
              </>
            )}
          </div>
        )}

        {/* Swap button. Live the moment an amount is entered, it does NOT wait for a
            quote, because execution doesn't use one (see estimateFill). */}
        {amountValid && (
          <button
            onClick={onAction}
            disabled={swapping || (insufficient && !cardBuy)}
            className={cn(
              "w-full mt-3 py-2.5 rounded-full text-xs font-medium transition-colors",
              swapping || (insufficient && !cardBuy)
                ? isDark ? "bg-white/5 text-white/30" : "bg-gray-100 text-gray-400"
                : isBuy
                ? "bg-[#7FD39B] text-black hover:bg-[#00dd8a]"
                : "bg-down text-white hover:bg-[#E07A70]"
            )}
          >
            {swapping ? (
              <span className="flex items-center justify-center gap-2">
                <Loader2 className="w-3 h-3 animate-spin" />
                Processing...
              </span>
            ) : (
              actionLabel()
            )}
          </button>
        )}

        {/* Error message */}
        {error && (
          <div className="mt-2 p-2 rounded-lg bg-down/10 border border-down/30 text-down text-[10px]">
            {error}
          </div>
        )}
        {success && (
          <div className="mt-2 p-2 rounded-lg bg-[#7FD39B]/10 border border-[#7FD39B]/30 text-[#7FD39B] text-[10px]">
            {success}
          </div>
        )}

        <div className={cn("mt-3 pt-2 border-t", isDark ? "border-white/10" : "border-black/10")}>{statsRow}</div>
      </div>
    );
  }

  return (
    <div className={cn(
      "rounded-2xl border overflow-hidden",
      isDark ? "bg-[#0d0d0d] border-white/10" : "bg-white border-gray-200"
    )}>
      {cardModal}
      {/* Tabs */}
      <div className={cn("flex border-b", isDark ? "border-white/10" : "border-gray-200")}>
        <button
          onClick={() => setIsBuy(true)}
          className={cn(
            "flex-1 py-2.5 rounded-full text-sm font-medium transition-colors",
            isBuy
              ? "bg-[#7FD39B] text-black"
              : isDark ? "text-white/50 hover:text-white/70" : "text-gray-400 hover:text-gray-600"
          )}
        >
          Buy
        </button>
        <button
          onClick={() => setIsBuy(false)}
          className={cn(
            "flex-1 py-2.5 rounded-full text-sm font-medium transition-colors",
            !isBuy
              ? "bg-down text-black"
              : isDark ? "text-white/50 hover:text-white/70" : "text-gray-400 hover:text-gray-600"
          )}
        >
          Sell
        </button>
      </div>

      <div className="p-4">
        {/* Amount Input */}
        <div className="mb-4">
          <div className="flex items-center justify-between mb-2">
            <span className={cn("text-xs flex-shrink-0", isDark ? "text-white/40" : "text-gray-400")}>Amount</span>
            <div className="flex items-center gap-2 min-w-0">
              <span className={cn("text-xs truncate max-w-[120px]", isDark ? "text-white/40" : "text-gray-400")} title={`${getInputBalance().toFixed(4)} ${inputSymbol}`}>
                {getInputBalance().toFixed(4)} {inputSymbol}
              </span>
              <button
                onClick={() => fetchBalance()}
                className={cn("p-1 transition-colors flex-shrink-0", isDark ? "hover:bg-white/5" : "hover:bg-gray-100")}
                title="Refresh balance"
              >
                <RefreshCw className={cn("w-3 h-3", isDark ? "text-white/40" : "text-gray-400")} />
              </button>
            </div>
          </div>
          {/* Fee warning for low balance */}
          {isBuy && balance && balance.sol.uiBalance < 0.01 && (
            <div className="mb-2 p-2 rounded-lg bg-white/5 border border-white/10 text-white/60 text-[10px]">
              Need ~0.003 SOL for fees
            </div>
          )}
          <div className={cn(
            "flex items-center gap-2 rounded-xl border p-3",
            isDark ? "bg-black/40 border-white/10" : "bg-gray-50 border-gray-200"
          )}>
            <input
              type="number"
              value={inputAmount}
              onChange={(e) => setInputAmount(e.target.value)}
              placeholder="0.0"
              className={cn(
                "flex-1 min-w-0 bg-transparent text-lg font-mono outline-none",
                isDark ? "text-white placeholder-white/20" : "text-gray-900 placeholder-gray-300"
              )}
            />
            <span className={cn("text-sm font-medium truncate max-w-[80px]", isDark ? "text-white/60" : "text-gray-500")} title={inputSymbol}>{inputSymbol}</span>
          </div>
          {/* Quick amounts - different for buy vs sell */}
          {isBuy ? (
            /* Buy mode: SOL amounts with editing */
            <div className="mt-2">
              {isEditingSolAmounts ? (
                /* Editing SOL amounts */
                <div className="space-y-2">
                  <div className="flex gap-1">
                    {editingSolAmounts.map((amt, i) => (
                      <input
                        key={i}
                        type="number"
                        value={amt}
                        onChange={(e) => {
                          const newVal = parseFloat(e.target.value) || 0;
                          setEditingSolAmounts(prev => {
                            const copy = [...prev];
                            copy[i] = Math.max(0.01, newVal);
                            return copy;
                          });
                        }}
                        className={cn(
                          "flex-1 py-1.5 px-2 rounded-lg text-xs font-mono text-center outline-none",
                          isDark
                            ? "text-white bg-white/10 border border-white/20 focus:border-[#7FD39B]"
                            : "text-gray-900 bg-gray-100 border border-gray-300 focus:border-[#7FD39B]"
                        )}
                        step="0.01"
                        min="0.01"
                      />
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={saveCustomSolAmounts}
                      className="flex-1 py-1.5 rounded-lg text-xs bg-[#7FD39B] text-black hover:bg-[#7FD39B]/80 transition-colors"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => {
                        setEditingSolAmounts([...customSolAmounts]);
                        setIsEditingSolAmounts(false);
                      }}
                      className={cn(
                        "px-3 py-1.5 rounded-lg text-xs transition-colors border",
                        isDark
                          ? "text-white/50 bg-white/5 hover:bg-white/10 border-white/10"
                          : "text-gray-500 bg-gray-50 hover:bg-gray-100 border-gray-200"
                      )}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ) : (
                /* Normal SOL amount buttons */
                <div className="flex gap-1 items-center">
                  {customSolAmounts.map((amt) => (
                    <button
                      key={amt}
                      onClick={() => setInputAmount(amt.toString())}
                      className={cn(
                        "flex-1 py-1.5 rounded-lg text-xs font-mono transition-colors border",
                        inputAmount === amt.toString()
                          ? "bg-[#7FD39B]/20 text-[#7FD39B] border-[#7FD39B]/50"
                          : isDark
                            ? "text-white/50 bg-white/5 hover:bg-white/10 border-white/10"
                            : "text-gray-500 bg-gray-50 hover:bg-gray-100 border-gray-200"
                      )}
                    >
                      {amt}
                    </button>
                  ))}
                  <button
                    onClick={() => {
                      setEditingSolAmounts([...customSolAmounts]);
                      setIsEditingSolAmounts(true);
                    }}
                    className={cn(
                      "p-1.5 transition-colors",
                      isDark ? "text-white/40 hover:text-white/70 hover:bg-white/5" : "text-gray-400 hover:text-gray-600 hover:bg-gray-100"
                    )}
                    title="Edit SOL amounts"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          ) : (
            /* Sell mode: percentage or amount with controls */
            <div className="mt-2">
              {isEditingPercents ? (
                /* Editing custom percentages */
                <div className="space-y-2">
                  <div className="flex gap-1">
                    {editingPercents.map((pct, i) => (
                      <input
                        key={i}
                        type="number"
                        value={pct}
                        onChange={(e) => {
                          const newVal = parseInt(e.target.value) || 0;
                          setEditingPercents(prev => {
                            const copy = [...prev];
                            copy[i] = Math.min(100, Math.max(1, newVal));
                            return copy;
                          });
                        }}
                        className={cn(
                          "flex-1 py-1.5 px-2 rounded-lg text-xs font-mono text-center outline-none",
                          isDark
                            ? "text-white bg-white/10 border border-white/20 focus:border-[#D4785A]"
                            : "text-gray-900 bg-gray-100 border border-gray-300 focus:border-[#D4785A]"
                        )}
                        min="1"
                        max="100"
                      />
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={saveCustomPercents}
                      className="flex-1 py-1.5 rounded-lg text-xs bg-[#D4785A] text-white hover:bg-[#D4785A]/80 transition-colors"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => {
                        setEditingPercents([...customPercents]);
                        setIsEditingPercents(false);
                      }}
                      className={cn(
                        "px-3 py-1.5 rounded-lg text-xs transition-colors border",
                        isDark
                          ? "text-white/50 bg-white/5 hover:bg-white/10 border-white/10"
                          : "text-gray-500 bg-gray-50 hover:bg-gray-100 border-gray-200"
                      )}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ) : (
                /* Normal sell controls */
                <div className="flex gap-1 items-center">
                  {sellMode === "percent" ? (
                    /* Percentage buttons */
                    <>
                      {customPercents.map((pct) => (
                        <button
                          key={pct}
                          onClick={() => handleSellPercent(pct)}
                          className={cn(
                            "flex-1 py-1.5 rounded-lg text-xs font-mono transition-colors border",
                            selectedPercent === pct
                              ? "bg-down/15 text-down border-down/50"
                              : isDark
                                ? "text-white/50 bg-white/5 hover:bg-white/10 border-white/10"
                                : "text-gray-500 bg-gray-50 hover:bg-gray-100 border-gray-200"
                          )}
                        >
                          {pct}%
                        </button>
                      ))}
                    </>
                  ) : (
                    /* Token amount buttons */
                    <>
                      {[0.1, 0.25, 0.5, 1].map((multiplier) => {
                        const tokenBal = getInputBalance();
                        const amt = tokenBal * multiplier;
                        return (
                          <button
                            key={multiplier}
                            onClick={() => setInputAmount(amt.toString())}
                            className={cn(
                              "flex-1 py-1.5 rounded-lg text-xs font-mono transition-colors border",
                              isDark
                                ? "text-white/50 bg-white/5 hover:bg-white/10 border-white/10"
                                : "text-gray-500 bg-gray-50 hover:bg-gray-100 border-gray-200"
                            )}
                          >
                            {amt >= 1000000 ? `${(amt / 1000000).toFixed(1)}M` :
                             amt >= 1000 ? `${(amt / 1000).toFixed(1)}K` :
                             amt.toFixed(amt < 1 ? 4 : 2)}
                          </button>
                        );
                      })}
                    </>
                  )}
                  {/* Rotate button */}
                  <button
                    onClick={toggleSellMode}
                    className={cn(
                      "p-1.5 transition-colors",
                      isDark ? "text-white/40 hover:text-white/70 hover:bg-white/5" : "text-gray-400 hover:text-gray-600 hover:bg-gray-100"
                    )}
                    title={sellMode === "percent" ? "Switch to token amounts" : "Switch to percentages"}
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                  {/* Edit button (only in percent mode) */}
                  {sellMode === "percent" && (
                    <button
                      onClick={() => {
                        setEditingPercents([...customPercents]);
                        setIsEditingPercents(true);
                      }}
                      className={cn(
                        "p-1.5 transition-colors",
                        isDark ? "text-white/40 hover:text-white/70 hover:bg-white/5" : "text-gray-400 hover:text-gray-600 hover:bg-gray-100"
                      )}
                      title="Edit percentages"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* No "You Receive" panel.
            It was the biggest thing on the widget and it showed an estimate that is
            stale the moment it renders, a memecoin's price moves between the quote
            and the signature, so the eight digits it printed were never the number
            you got. What you control is the SOL you spend, which the button states.
            Price impact below is the part worth knowing before committing. */}

        {/* Quote Details */}
        {quote && (
          <div className="mb-4 space-y-2 text-xs">
            <div className="flex justify-between">
              <span className={isDark ? "text-white/40" : "text-gray-400"}>Price Impact</span>
              <span
                className={cn(
                  "font-mono",
                  quote.priceImpactPct > 5
                    ? "text-down"
                    : quote.priceImpactPct > 1
                    ? "text-[#D4785A]"
                    : "text-[#7FD39B]"
                )}
              >
                {quote.priceImpactPct.toFixed(2)}%
              </span>
            </div>
            <div className="flex justify-between items-center">
              <span className={isDark ? "text-white/40" : "text-gray-400"}>Route</span>
              <span className={cn(
                "px-2 py-0.5 text-xs font-medium",
                venue === "pumpfun"
                  ? "bg-pink-500/20 text-pink-400"
                  : venue === "polyx" || venue === "polyxpool"
                  ? "bg-[#D4785A] text-white"
                  : "bg-[#7FD39B]/20 text-[#7FD39B]"
              )}>
                {venueLabel()}
              </span>
            </div>
          </div>
        )}

        {/* Error/Success Messages */}
        {error && (
          <div className="mb-4 p-2 rounded-lg bg-down/10 border border-down/30 text-down text-xs">
            {error}
          </div>
        )}
        {success && (
          <div className="mb-4 p-2 rounded-lg bg-[#7FD39B]/10 border border-[#7FD39B]/30 text-[#7FD39B] text-xs">
            {success}
          </div>
        )}

        {/* Action Button */}
        <button
          onClick={onAction}
          disabled={!amountValid || swapping || (insufficient && !cardBuy)}
          className={cn(
            "w-full py-3 rounded-xl text-sm font-medium transition-colors",
            !amountValid || swapping || (insufficient && !cardBuy)
              ? isDark ? "bg-white/5 text-white/30 cursor-not-allowed" : "bg-gray-100 text-gray-400 cursor-not-allowed"
              : isBuy
              ? "bg-[#7FD39B] text-black hover:bg-[#00dd8a]"
              : "bg-down text-white hover:bg-[#E07A70]"
          )}
        >
          {swapping ? (
            <span className="flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              Processing...
            </span>
          ) : (
            actionLabel()
          )}
        </button>

        {/* Stats row, ALWAYS rendered (computed from the trade log, not the balance fetch). */}
        <div className={cn("mt-4 pt-3 border-t", isDark ? "border-white/5" : "border-black/5")}>{statsRow}</div>
      </div>
    </div>
  );
}

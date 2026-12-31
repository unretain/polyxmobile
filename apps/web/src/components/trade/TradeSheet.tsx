"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpDown, ChevronRight, Delete } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useDemoStore } from "@/stores/demoStore";
import { confirmed, failed, haptic, noteTrade } from "@/lib/feel";
import { feeRate } from "@/lib/platformFee";
import { FEE_HEADROOM_SOL } from "@/lib/instantBuy";
import { bpsPct, type PolyxTax } from "@/lib/polyxTax";
import { cn } from "@/lib/utils";
import { SlideToConfirm } from "./SlideToConfirm";
import { Receipt, fmtPrice, type ReceiptRow } from "./Receipt";
import {
  SLIPPAGE_BPS,
  defaultVenue,
  executeTrade,
  getPriorityFeeSol,
  quoteTrade,
  venueHasPriorityFee,
  type TradeBalance,
  type TradeCoin,
  type TradeQuote,
  type TradeResult,
} from "./tradeEngine";

export interface TradeSheetProps extends TradeCoin {
  open: boolean;
  side: "buy" | "sell";
  onClose: () => void;
  /** SOL and this coin's balance (useTradeBalance); null while unknown. */
  balance: TradeBalance | null;
  /** Called once a trade lands, so the page can refresh its balance. */
  onTraded?: () => void;
  /** A Polyx coin's creator / LP fee, shown in the breakdown. */
  tax?: PolyxTax | null;
}

type Step = "amount" | "fees" | "done";
type Unit = "sol" | "usd" | "tok" | "pct";

const MAX_DIGITS = 12;
const BUY_CHIPS: Array<[string, number]> = [["0.1", 0.1], ["0.5", 0.5], ["1 SOL", 1], ["Max", 0]];
const SELL_CHIPS: Array<[string, number]> = [["25%", 25], ["50%", 50], ["75%", 75], ["Max", 100]];

const fmtTok = (v: number) =>
  v >= 1e9 ? `${(v / 1e9).toFixed(2)}B`
  : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M`
  : v >= 1e3 ? `${(v / 1e3).toFixed(2)}K`
  : v.toFixed(v < 1 ? 4 : 2).replace(/\.?0+$/, "") || "0";
const fmtSol = (v: number) => {
  if (!(v > 0)) return "0";
  const dp = v >= 100 ? 2 : v >= 1 ? 4 : v >= 0.0001 ? 6 : 9;
  return v.toFixed(dp).replace(/\.?0+$/, "");
};
const floorTo = (v: number, dp: number) => {
  const f = 10 ** dp;
  const x = Math.floor(v * f) / f;
  return x > 0 ? x.toFixed(dp).replace(/\.?0+$/, "") : "0";
};

/** Buy / Sell sheet for one coin: keypad amount, fee breakdown, slide to confirm, receipt. */
export function TradeSheet(props: TradeSheetProps) {
  const { open, side, onClose, balance, onTraded, tax, ...coinProps } = props;
  // The chain knows the mint's real decimals once the balance is in.
  const coin: TradeCoin = { ...coinProps, decimals: balance?.tokenDecimals ?? coinProps.decimals };
  const { symbol, logo } = coin;
  const isBuy = side === "buy";
  const { isDark } = useThemeStore();
  const wallet = useMobileWalletStore((s) => s.wallet);

  const [step, setStep] = useState<Step>("amount");
  const [dir, setDir] = useState<"fwd" | "back" | "">("");
  const [unit, setUnit] = useState<Unit>(isBuy ? "sol" : "tok");
  const [amount, setAmount] = useState("0");
  const [preset, setPreset] = useState<string | null>(null);
  const [shake, setShake] = useState(0);
  const [quoted, setQuote] = useState<(TradeQuote & { for: number }) | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<TradeResult | null>(null);
  const [solUsd, setSolUsd] = useState(0);
  const [failShake, setFailShake] = useState(0);
  // What the fill paid in fees, frozen when it lands (the live quote moves on).
  const [paidFees, setPaidFees] = useState<number | null>(null);
  const quoteSeq = useRef(0);
  // Read and write through a ref: several taps can land before React re-renders.
  const amountRef = useRef(amount);
  amountRef.current = amount;

  // A fresh sheet each time it opens (or flips side).
  useEffect(() => {
    if (!open) return;
    setStep("amount");
    setDir("");
    setUnit(isBuy ? "sol" : "tok");
    setAmount("0");
    amountRef.current = "0";
    setPreset(null);
    setQuote(null);
    setError("");
    setPending(false);
    setResult(null);
    setPaidFees(null);
  }, [open, isBuy]);

  // SOL's USD rate for the $ toggle, the same ticker SwapWidget reads.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    fetch("/api/tickers").then((r) => r.json()).then((t) => {
      const p = Array.isArray(t) ? Number(t.find((x: { symbol: string }) => x.symbol === "SOL")?.price) : 0;
      if (alive && p > 0) setSolUsd(p);
    }).catch(() => {});
    return () => { alive = false; };
  }, [open]);

  const holding = balance?.token ?? 0;
  const tokenDecimals = coin.decimals;
  const n = Number(amount) || 0;

  const solAmt = isBuy ? (unit === "usd" ? (solUsd > 0 ? n / solUsd : 0) : n) : 0;
  const pct = !isBuy && unit === "pct" ? n : 0;
  const tokAmt = isBuy ? 0 : unit === "pct" ? holding * Math.min(pct, 100) / 100 : n;
  // A full exit sells the exact raw balance, so no dust is left behind.
  const sellAll = !isBuy && holding > 0 && (preset === "Max" || (unit === "pct" && pct === 100));
  const tradeAmt = isBuy ? solAmt : sellAll ? holding : tokAmt;
  const over = !!balance && (isBuy
    ? tradeAmt > 0 && tradeAmt + FEE_HEADROOM_SOL > balance.sol + 1e-9
    : pct > 100 || tradeAmt > balance.token + 1e-9);
  const canTrade = tradeAmt > 0 && !over && !!wallet;

  // Live quote, debounced; only the latest request may land.
  useEffect(() => {
    if (!open || step === "done" || !(tradeAmt > 0)) { setQuote(null); return; }
    const seq = ++quoteSeq.current;
    const t = setTimeout(async () => {
      try {
        const q = await quoteTrade(coin, isBuy, tradeAmt);
        if (seq === quoteSeq.current) setQuote({ ...q, for: tradeAmt });
      } catch {
        if (seq === quoteSeq.current) setQuote(null);
      }
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step === "done", tradeAmt, isBuy, coin.mint, coin.isGraduated, coin.launchpad, coin.decimals]);

  // A quote for an amount that has since changed is not used.
  const quote: TradeQuote | null = quoted && Math.abs(quoted.for - tradeAmt) < 1e-12 ? quoted : null;

  // Fees, only from what the quote and fee code actually expose.
  const venue = quote?.venue ?? defaultVenue(coin);
  const priorityFee = venueHasPriorityFee(venue) ? getPriorityFeeSol() : null;
  const rate = feeRate();
  const platformFee = rate > 0 ? (isBuy ? solAmt * rate : quote ? quote.feeSol : null) : null;
  const totalFee = (priorityFee ?? 0) + (platformFee ?? 0);

  // ---- Keypad ------------------------------------------------------------
  const maxDecimals = unit === "usd" ? 2 : unit === "pct" ? 1 : unit === "sol" ? 4 : Math.min(tokenDecimals, 4);
  const setAmt = (s: string) => { amountRef.current = s; setAmount(s); };

  const pressKey = (k: string) => {
    if (pending) return;
    setError("");
    setPreset(null);
    const cur = amountRef.current;
    let next: string;
    if (k === "del") next = cur.length > 1 ? cur.slice(0, -1) : "0";
    else if (k === ".") {
      if (cur.includes(".") || maxDecimals === 0) { setShake((x) => x + 1); return; }
      next = cur + ".";
    } else {
      const [, frac] = cur.split(".");
      if (frac !== undefined && frac.length >= maxDecimals) { setShake((x) => x + 1); return; }
      if (cur.replace(".", "").length >= MAX_DIGITS) { setShake((x) => x + 1); return; }
      next = cur === "0" ? k : cur + k;
      if (unit === "pct" && Number(next) > 100) { setShake((x) => x + 1); return; }
    }
    setAmt(next);
  };

  const applyChip = (label: string, v: number) => {
    if (pending) return;
    setError("");
    if (isBuy) {
      const sol = label === "Max" ? Math.max(0, (balance?.sol ?? 0) - FEE_HEADROOM_SOL) : v;
      setUnit("sol");
      setAmt(floorTo(sol, 4));
    } else if (unit === "pct") {
      setAmt(String(v));
    } else {
      setAmt(floorTo(holding * v / 100, Math.min(tokenDecimals, 4)));
    }
    setPreset(label);
    haptic("select");
  };

  // The small pill under the amount shows it in the other unit; tap to type in that one.
  const alt: { text: string; to: Unit; value: string } | null = isBuy
    ? unit === "sol"
      ? solUsd > 0 ? { text: `$${(solAmt * solUsd).toFixed(2)}`, to: "usd", value: floorTo(solAmt * solUsd, 2) } : null
      : { text: `${fmtSol(solAmt)} SOL`, to: "sol", value: floorTo(solAmt, 4) }
    : holding > 0
      ? unit === "tok"
        ? { text: `${Number(Math.min(100, (tokAmt / holding) * 100).toFixed(1))}%`, to: "pct", value: floorTo(Math.min(100, (tokAmt / holding) * 100), 1) }
        : { text: `${fmtTok(tokAmt)} ${symbol}`, to: "tok", value: floorTo(tokAmt, Math.min(tokenDecimals, 4)) }
      : null;
  const flipUnit = () => {
    if (!alt || pending) return;
    haptic("tap");
    setUnit(alt.to);
    setAmt(alt.value);
  };

  // ---- Steps -------------------------------------------------------------
  const go = (s: Step, d: "fwd" | "back") => { setDir(d); setStep(s); };

  const submit = async () => {
    if (!canTrade || pending) return;
    setPending(true);
    setError("");
    try {
      const res = await executeTrade({
        coin,
        isBuy,
        amount: tradeAmt,
        rawAmount: sellAll && balance?.tokenRaw ? balance.tokenRaw : undefined,
        quote,
        onActual: (real) => setResult((r) => (r && r.signature ? { ...r, sol: real.sol, tokens: real.tokens } : r)),
      });
      setResult(res);
      // Fees the fill actually carried: the platform cut (the demo's paper fill only
      // takes it when it filled at a quote) plus the priority fee on chain.
      const isDemo = useDemoStore.getState().isDemo;
      const cut = rate > 0 && (quote || !isDemo)
        ? isBuy ? res.sol * rate : res.sol > 0 ? (res.sol / (1 - rate)) * rate : 0
        : 0;
      setPaidFees(cut + (!isDemo && priorityFee !== null ? priorityFee : 0));
      confirmed();
      noteTrade();
      go("done", "fwd");
      onTraded?.();
      setTimeout(() => onTraded?.(), 2500);
    } catch (e) {
      failed();
      setFailShake((x) => x + 1);
      setError(e instanceof Error ? e.message : "Trade failed");
    } finally {
      setPending(false);
    }
  };

  const close = () => { if (!pending) onClose(); };

  // ---- Render ------------------------------------------------------------
  const strong = isDark ? "text-white" : "text-gray-900";
  const muted = isDark ? "text-white/45" : "text-black/45";
  const tile = isDark ? "bg-white/[0.06] text-white/85" : "bg-black/[0.05] text-black/75";

  const [intPart, fracPart] = amount.split(".");
  const digits = Number(intPart).toLocaleString("en-US") + (fracPart !== undefined ? `.${fracPart}` : "");
  const prefix = unit === "usd" ? "$" : "";
  const suffix = unit === "sol" ? "SOL" : unit === "tok" ? symbol : unit === "pct" ? "%" : "";
  const len = prefix.length + digits.length;
  const amountSize = len > 10 ? "text-[36px]" : len > 6 ? "text-[48px]" : "text-[60px]";

  const title = step === "fees" ? "Fees" : step === "done" ? "" : (
    <span className="inline-flex items-center gap-2">
      {logo && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logo} alt="" className="h-5 w-5 rounded-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
      )}
      {isBuy ? "Buy" : "Sell"} {symbol}
    </span>
  );

  const feeLines: Array<[string, string]> = [];
  if (priorityFee !== null) feeLines.push(["Priority fee", `${fmtSol(priorityFee)} SOL`]);
  if (platformFee !== null) feeLines.push(["Platform fee", `${fmtSol(platformFee)} SOL`]);
  if (tax && tax.creatorBps > 0) feeLines.push(["Creator fee", bpsPct(tax.creatorBps)]);
  if (tax && tax.lpBps > 0) feeLines.push(["LP fee", bpsPct(tax.lpBps)]);
  feeLines.push(["Slippage", bpsPct(SLIPPAGE_BPS)]);
  if (quote) feeLines.push(["Price impact", `${quote.priceImpactPct.toFixed(2)}%`]);

  const stepClass = dir === "fwd" ? "sheet-step-fwd" : dir === "back" ? "sheet-step-back" : "";

  return (
    <Sheet open={open} onClose={close} title={title} onBack={step === "fees" ? () => go("amount", "back") : undefined}>
      <div key={step} className={stepClass}>
        {step === "amount" && (
          <div className="flex flex-col">
            <div className="pt-4 pb-4 text-center">
              <div
                key={shake}
                className={cn(
                  shake ? "amount-shake" : "",
                  amountSize,
                  "leading-none font-semibold tracking-tight tabular-nums transition-[font-size] duration-200",
                  amount !== "0" ? strong : isDark ? "text-white/25" : "text-black/25"
                )}
              >
                {prefix}
                {digits.split("").map((c, i) => (
                  <span key={`${i}-${c}`} className="digit-in">{c}</span>
                ))}
                {suffix && <span className={cn("ml-2 text-2xl font-semibold", muted)}>{suffix}</span>}
              </div>
              <div className="mt-3 flex h-7 items-center justify-center">
                {alt && (
                  <button
                    onClick={flipUnit}
                    className={cn("press inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium tabular-nums", tile)}
                  >
                    {alt.text}
                    <ArrowUpDown className="h-3.5 w-3.5 opacity-60" />
                  </button>
                )}
              </div>
              <p className={cn("mt-2 h-4 text-sm tabular-nums", over ? "text-down" : muted)}>
                {balance ? (isBuy ? `${fmtSol(balance.sol)} SOL available` : `${fmtTok(holding)} ${symbol} available`) : ""}
              </p>
            </div>

            <div className="grid grid-cols-4 gap-2">
              {(isBuy ? BUY_CHIPS : SELL_CHIPS).map(([label, v]) => (
                <button
                  key={label}
                  onClick={() => applyChip(label, v)}
                  disabled={pending || (isBuy ? label === "Max" && !(balance && balance.sol > FEE_HEADROOM_SOL) : !(holding > 0))}
                  className={cn(
                    "press py-2.5 rounded-full text-sm font-semibold tabular-nums disabled:opacity-40",
                    preset === label ? "bg-[#D4785A] text-white" : tile
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="mt-2 grid grid-cols-3">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "del"].map((k) => (
                <button
                  key={k}
                  // Fire on finger-down, like a real keypad. onClick stays for keyboards.
                  onPointerDown={(e) => { if (e.pointerType !== "mouse" || e.button === 0) { e.preventDefault(); haptic("tap"); pressKey(k); } }}
                  onClick={(e) => { if (e.detail === 0) pressKey(k); }}
                  aria-label={k === "del" ? "Delete" : k}
                  className={cn(
                    "press h-14 flex items-center justify-center rounded-2xl text-[28px] font-medium",
                    strong,
                    isDark ? "active:bg-white/[0.06]" : "active:bg-black/[0.05]"
                  )}
                >
                  {k === "del" ? <Delete className="h-6 w-6" /> : k}
                </button>
              ))}
            </div>

            <button
              onClick={() => go("fees", "fwd")}
              className={cn("press mt-2 mb-3 flex items-center justify-between rounded-2xl px-1 py-2 text-sm", muted)}
            >
              <span>Fees</span>
              <span className="inline-flex items-center gap-1 tabular-nums">
                <span className={strong}>{fmtSol(totalFee)} SOL</span>
                <ChevronRight className="h-4 w-4" />
              </span>
            </button>

            {error && <p className="mb-3 text-center text-sm text-down">{error}</p>}

            <SlideToConfirm
              label={isBuy ? "Slide to buy" : "Slide to sell"}
              onConfirm={submit}
              disabled={!canTrade}
              pending={pending}
              isDark={isDark}
              shake={failShake}
            />
          </div>
        )}

        {step === "fees" && (
          <div className="pt-2">
            <div className="space-y-1">
              {feeLines.map(([k, v]) => (
                <div key={k} className="flex items-center justify-between py-2.5">
                  <span className={cn("text-sm", muted)}>{k}</span>
                  <span className={cn("text-[15px] font-semibold tabular-nums", strong)}>{v}</span>
                </div>
              ))}
            </div>
            <button
              onClick={() => go("amount", "back")}
              className="press mt-6 w-full py-4 rounded-full text-[15px] font-semibold bg-[#D4785A] text-white"
            >
              Done
            </button>
          </div>
        )}

        {step === "done" && result && (() => {
          const sol = `${fmtSol(result.sol)} SOL`;
          const tok = `${fmtTok(result.tokens)} ${symbol}`;
          const priceSol = result.sol > 0 && result.tokens > 0 ? result.sol / result.tokens : 0;
          const rows: ReceiptRow[] = [];
          if (priceSol > 0) rows.push(["Price", solUsd > 0 ? `$${fmtPrice(priceSol * solUsd)}` : `${fmtPrice(priceSol)} SOL`]);
          if (isBuy ? result.sol > 0 : result.tokens > 0) rows.push(["You paid", isBuy ? sol : tok]);
          if (paidFees != null && paidFees > 0) rows.push(["Fees included", `${fmtSol(paidFees)} SOL`]);
          if (isBuy ? result.tokens > 0 : result.sol > 0) rows.push(["You got", isBuy ? tok : sol]);
          return (
            <Receipt
              logo={logo}
              symbol={symbol}
              title={`${isBuy ? "Bought" : "Sold"}${result.tokens > 0 ? ` ${fmtTok(result.tokens)}` : ""} ${symbol}`}
              rows={rows}
              explorerUrl={result.explorerUrl}
              onDone={onClose}
              isDark={isDark}
            />
          );
        })()}
      </div>
    </Sheet>
  );
}

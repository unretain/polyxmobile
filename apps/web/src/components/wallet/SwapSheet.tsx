"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeftRight, Delete, Loader2 } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
import { SlideToConfirm } from "@/components/trade/SlideToConfirm";
import { Receipt, fmtPrice, type ReceiptRow } from "@/components/trade/Receipt";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useDemoStore } from "@/stores/demoStore";
import { useThemeStore } from "@/stores/themeStore";
import { getSwapQuote, executeSwap, getPriorityFeeSol } from "@/lib/mobileSwap";
import { feeRate } from "@/lib/platformFee";
import { confirmed, failed, haptic } from "@/lib/feel";
import { cn } from "@/lib/utils";

/**
 * SOL <-> USDC swap in a sheet, quoted live by Jupiter and signed on this device.
 * The quote and execution are SwapPanel's, unchanged: 1% slippage, the 1% platform
 * fee off the SOL side, the demo account's paper fills.
 */

const SOL = {
  mint: "So11111111111111111111111111111111111111112",
  symbol: "SOL",
  decimals: 9,
  logo: "/solana-logo.png",
};
const USDC = {
  mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  symbol: "USDC",
  decimals: 6,
  logo: "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/logo.png",
};
type Token = typeof SOL;

const SLIPPAGE_BPS = 100;
const MAX_DIGITS = 12;
const PRESETS: Array<[string, number]> = [["25%", 0.25], ["50%", 0.5], ["75%", 0.75], ["Max", 1]];

export interface SwapBalance {
  sol: { uiBalance: number };
  tokens: Array<{ mint: string; uiBalance: number }>;
}

interface SwapSheetProps {
  open: boolean;
  onClose: () => void;
  balance: SwapBalance | null;
  /** Called after a swap lands, so the page can refresh its balance. */
  onSwapped?: () => void;
}

interface Swapped {
  from: Token;
  to: Token;
  paid: number;
  got: number;
  fees: number;
  explorerUrl?: string;
}

const fmt = (v: number, t: Token) =>
  v.toLocaleString("en-US", { maximumFractionDigits: t.decimals === 9 ? (v >= 1 ? 4 : 6) : 2 });

export function SwapSheet({ open, onClose, balance, onSwapped }: SwapSheetProps) {
  const { isDark } = useThemeStore();
  const wallet = useMobileWalletStore((s) => s.wallet);

  const [inputToken, setInputToken] = useState<Token>(SOL);
  const outputToken = inputToken.mint === SOL.mint ? USDC : SOL;

  const [step, setStep] = useState<"form" | "done">("form");
  const [amount, setAmount] = useState("0");
  const [preset, setPreset] = useState<string | null>(null);
  const [quote, setQuote] = useState<{ out: number; impact: number; for: string } | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const [error, setError] = useState("");
  const [shake, setShake] = useState(0);
  const [failShake, setFailShake] = useState(0);
  const [flipTurn, setFlipTurn] = useState(0);
  const [swapped, setSwapped] = useState<Swapped | null>(null);
  const quoteSeq = useRef(0);
  const amountRef = useRef(amount);
  amountRef.current = amount;

  // A fresh sheet each time it opens.
  useEffect(() => {
    if (!open) return;
    setStep("form");
    setAmount("0");
    amountRef.current = "0";
    setPreset(null);
    setQuote(null);
    setError("");
    setSwapped(null);
  }, [open]);

  const inputBalance =
    inputToken.mint === SOL.mint
      ? balance?.sol.uiBalance ?? 0
      : balance?.tokens.find((t) => t.mint === inputToken.mint)?.uiBalance ?? 0;

  // Live quote, debounced (SwapPanel's). Only the latest request may land.
  useEffect(() => {
    const n = Number(amount);
    if (!open || step !== "form" || !Number.isFinite(n) || n <= 0) { setQuote(null); setQuoting(false); return; }
    const seq = ++quoteSeq.current;
    setQuoting(true);
    const t = setTimeout(async () => {
      try {
        const raw = Math.round(n * 10 ** inputToken.decimals).toString();
        const q = await getSwapQuote(inputToken.mint, outputToken.mint, raw, SLIPPAGE_BPS);
        if (seq !== quoteSeq.current) return;
        setQuote({
          // What actually arrives: the 1% fee comes off whichever side is SOL.
          out: (Number(q.outAmount) / 10 ** outputToken.decimals) *
            (inputToken.mint === SOL.mint || outputToken.mint === SOL.mint ? 1 - feeRate() : 1),
          impact: Number(q.priceImpactPct) || 0,
          for: amount,
        });
        setError("");
      } catch {
        if (seq !== quoteSeq.current) return;
        setQuote(null);
        setError("No route for that amount right now.");
      } finally {
        if (seq === quoteSeq.current) setQuoting(false);
      }
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, amount, inputToken]);

  const n = Number(amount) || 0;
  const live = quote && quote.for === amount ? quote : null;
  const over = n > inputBalance + 1e-12;
  const ready = n > 0 && !over && !!live && live.out > 0 && !!wallet && !quoting;

  const maxDecimals = inputToken.decimals === 9 ? 4 : 2;
  const setAmt = (s: string) => { amountRef.current = s; setAmount(s); };

  const pressKey = (k: string) => {
    if (swapping) return;
    setError("");
    setPreset(null);
    const cur = amountRef.current;
    let next: string;
    if (k === "del") next = cur.length > 1 ? cur.slice(0, -1) : "0";
    else if (k === ".") {
      if (cur.includes(".")) { setShake((x) => x + 1); return; }
      next = cur + ".";
    } else {
      const [, frac] = cur.split(".");
      if (frac !== undefined && frac.length >= maxDecimals) { setShake((x) => x + 1); return; }
      if (cur.replace(".", "").length >= MAX_DIGITS) { setShake((x) => x + 1); return; }
      next = cur === "0" ? k : cur + k;
    }
    setAmt(next);
  };

  const applyPreset = (label: string, frac: number) => {
    if (swapping) return;
    setError("");
    // Leave a little SOL behind so the swap can still pay its own fees (SwapPanel's Max).
    const max = inputToken.mint === SOL.mint ? Math.max(0, inputBalance - 0.01) : inputBalance;
    const f = 10 ** maxDecimals;
    const v = Math.floor(max * frac * f) / f;
    setAmt(v > 0 ? v.toFixed(maxDecimals).replace(/\.?0+$/, "") : "0");
    setPreset(label);
    haptic("select");
  };

  const flip = () => {
    if (swapping) return;
    setInputToken(outputToken);
    setAmt("0");
    setPreset(null);
    setQuote(null);
    setError("");
    setFlipTurn((x) => x + 1);
  };

  // SwapPanel's doSwap: paper fill in demo, else sign on this device.
  const doSwap = async () => {
    if (!ready || swapping || !live) return;
    setSwapping(true);
    setError("");
    const from = inputToken;
    const to = outputToken;
    const rate = feeRate();
    // The platform fee in SOL: off the SOL going in, or out of the SOL coming back.
    const cut = from.mint === SOL.mint ? n * rate : rate < 1 ? (live.out / (1 - rate)) * rate : 0;
    try {
      let explorerUrl: string | undefined;
      const demo = useDemoStore.getState();
      if (demo.isDemo) {
        if (!(live.out > 0)) throw new Error("No price yet, try again in a moment.");
        if (from.mint === SOL.mint) demo.paperBuy(to.mint, to.symbol, n, live.out);
        else if (to.mint === SOL.mint) demo.paperSell(from.mint, live.out, n);
        else {
          const p = demo.positions[from.mint];
          const cost = p && p.uiAmount > 0 ? p.costSol * (n / p.uiAmount) : 0;
          if (!demo.paperWithdraw(from.mint, n)) throw new Error(`Not enough ${from.symbol}.`);
          demo.paperDeposit(to.mint, to.symbol, live.out, cost);
        }
      } else {
        const mnemonic = await useMobileWalletStore.getState().getMnemonic();
        if (!mnemonic) throw new Error("Wallet locked. Re-import your recovery phrase to swap.");
        const raw = Math.round(n * 10 ** from.decimals).toString();
        const res = await executeSwap(mnemonic, from.mint, to.mint, raw, SLIPPAGE_BPS);
        explorerUrl = res.explorerUrl;
      }
      setSwapped({
        from,
        to,
        paid: n,
        got: live.out,
        fees: cut + (demo.isDemo ? 0 : getPriorityFeeSol()),
        explorerUrl,
      });
      confirmed();
      setStep("done");
      onSwapped?.();
      setTimeout(() => onSwapped?.(), demo.isDemo ? 300 : 2500);
    } catch (e) {
      failed();
      setFailShake((x) => x + 1);
      setError(e instanceof Error ? e.message : "Swap failed.");
    } finally {
      setSwapping(false);
    }
  };

  const close = () => { if (!swapping) onClose(); };

  const strong = isDark ? "text-white" : "text-gray-900";
  const muted = isDark ? "text-white/45" : "text-black/45";
  const tile = isDark ? "bg-white/[0.06] text-white/85" : "bg-black/[0.05] text-black/75";

  const [intPart, fracPart] = amount.split(".");
  const digits = Number(intPart).toLocaleString("en-US") + (fracPart !== undefined ? `.${fracPart}` : "");
  const amountSize = digits.length > 10 ? "text-[36px]" : digits.length > 6 ? "text-[48px]" : "text-[60px]";
  const rate = live && n > 0 ? live.out / n : null;

  const chip = (t: Token) => (
    <span className={cn("inline-flex items-center gap-2 rounded-full py-1.5 pl-1.5 pr-3.5 text-[15px] font-semibold", isDark ? "bg-white/[0.08]" : "bg-black/[0.05]")}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={t.logo} alt="" className="h-7 w-7 rounded-full object-cover" />
      {t.symbol}
    </span>
  );

  const receiptRows = (s: Swapped): ReceiptRow[] => {
    const rows: ReceiptRow[] = [];
    if (s.paid > 0 && s.got > 0) {
      // Quote the rate per SOL either way round: "1 SOL = 190.12 USDC".
      rows.push(["Rate", s.from.mint === SOL.mint
        ? `1 SOL = ${fmtPrice(s.got / s.paid)} ${s.to.symbol}`
        : `1 SOL = ${fmtPrice(s.paid / s.got)} ${s.from.symbol}`]);
    }
    rows.push(["You paid", `${fmt(s.paid, s.from)} ${s.from.symbol}`]);
    if (s.fees > 0) rows.push(["Fees included", `${fmt(s.fees, SOL)} SOL`]);
    rows.push(["You got", `${fmt(s.got, s.to)} ${s.to.symbol}`]);
    return rows;
  };

  return (
    <Sheet open={open} onClose={close} title={step === "done" ? "" : "Swap"} className="overflow-x-hidden">
      {step === "done" && swapped ? (
        <div className="sheet-step-fwd">
          <Receipt
            logo={swapped.from.logo}
            symbol={swapped.from.symbol}
            title={`Swapped ${fmt(swapped.paid, swapped.from)} ${swapped.from.symbol}`}
            rows={receiptRows(swapped)}
            explorerUrl={swapped.explorerUrl}
            onDone={close}
            isDark={isDark}
          />
        </div>
      ) : (
        <div className="flex flex-col">
          {/* From / To with the flip between them */}
          <div className={cn("flex items-center justify-center gap-3", strong)}>
            {chip(inputToken)}
            <button
              onClick={flip}
              aria-label="Flip direction"
              className={cn("press h-9 w-9 rounded-full flex items-center justify-center", tile)}
            >
              <ArrowLeftRight
                className="h-4 w-4 transition-transform duration-300"
                style={{ transform: `rotate(${flipTurn * 180}deg)` }}
              />
            </button>
            {chip(outputToken)}
          </div>

          <div className="pt-6 pb-4 text-center">
            <div
              key={shake}
              className={cn(
                shake ? "amount-shake" : "",
                amountSize,
                "leading-none font-semibold tracking-tight tabular-nums transition-[font-size] duration-200",
                amount !== "0" ? (over ? "text-down" : strong) : isDark ? "text-white/25" : "text-black/25"
              )}
            >
              {digits.split("").map((c, i) => (
                <span key={`${i}-${c}`} className="digit-in">{c}</span>
              ))}
              <span className={cn("ml-2 text-2xl font-semibold", muted)}>{inputToken.symbol}</span>
            </div>
            <div className={cn("mt-3 flex h-6 items-center justify-center text-base font-semibold tabular-nums", muted)}>
              {quoting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : live ? (
                `${fmt(live.out, outputToken)} ${outputToken.symbol}`
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-4 gap-2">
            {PRESETS.map(([label, frac]) => (
              <button
                key={label}
                onClick={() => applyPreset(label, frac)}
                disabled={swapping || !(inputBalance > 0)}
                className={cn(
                  "press py-2.5 rounded-full text-sm font-semibold disabled:opacity-40",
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
                onPointerDown={(e) => { if (e.pointerType !== "mouse" || e.button === 0) { e.preventDefault(); pressKey(k); } }}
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

          <div className={cn("mt-2 mb-3 flex h-6 items-center justify-between px-1 text-sm tabular-nums", muted)}>
            {rate !== null && (
              <>
                <span>Rate</span>
                <span className={strong}>
                  1 {inputToken.symbol} = {fmtPrice(rate)} {outputToken.symbol}
                  {live && live.impact > 0.5 && (
                    <span className={cn("ml-2", live.impact > 5 ? "text-down" : muted)}>{live.impact.toFixed(2)}%</span>
                  )}
                </span>
              </>
            )}
          </div>

          {error && <p className="mb-3 text-center text-sm text-down">{error}</p>}

          <SlideToConfirm
            label="Slide to swap"
            onConfirm={doSwap}
            disabled={!ready}
            pending={swapping}
            isDark={isDark}
            shake={failShake}
          />
        </div>
      )}
    </Sheet>
  );
}

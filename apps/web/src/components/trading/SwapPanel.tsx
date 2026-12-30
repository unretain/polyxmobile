"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import { ArrowDown, Loader2, RefreshCw } from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useDemoStore } from "@/stores/demoStore";
import { useThemeStore } from "@/stores/themeStore";
import { useToast } from "@/components/ui/Toast";
import { getSwapQuote, executeSwap, getPriorityFeeSol } from "@/lib/mobileSwap";
import { feeRate } from "@/lib/platformFee";

const SOL_FEE_MINT = "So11111111111111111111111111111111111111112";
import { cn } from "@/lib/utils";

/**
 * SOL <-> USDC swap, quoted live by Jupiter.
 *
 * The token page's SwapWidget is built around buying one specific memecoin, so
 * on the wallet it rendered as a row of SOL amount chips with nothing to swap
 * into. This is the plain two-sided swap that belongs there: both tokens shown
 * with their real logos, a live quote, and the rate and price impact spelled
 * out before you sign.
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

interface Balances {
  sol: { uiBalance: number };
  tokens: Array<{ mint: string; uiBalance: number }>;
}

function TokenChip({ token, isDark }: { token: Token; isDark: boolean }) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center gap-2 rounded-full border py-1.5 pl-1.5 pr-3",
        isDark ? "border-white/10 bg-white/5" : "border-black/10 bg-black/5"
      )}
    >
      <Image
        src={token.logo}
        alt={token.symbol}
        width={24}
        height={24}
        className="rounded-full"
        unoptimized
      />
      <span className={cn("text-sm font-semibold", isDark ? "text-white" : "text-gray-900")}>
        {token.symbol}
      </span>
    </div>
  );
}

export function SwapPanel() {
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();
  const { showToast } = useToast();

  const [inputToken, setInputToken] = useState<Token>(SOL);
  const outputToken = inputToken.mint === SOL.mint ? USDC : SOL;

  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<{ out: number; impact: number } | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const [balances, setBalances] = useState<Balances | null>(null);
  const [error, setError] = useState<string | null>(null);
  const quoteSeq = useRef(0);

  const fetchBalances = useCallback(async () => {
    if (!wallet?.publicKey) return;
    try {
      const r = await fetch(`/api/trading/balance?address=${wallet.publicKey}`);
      if (r.ok) setBalances(await r.json());
    } catch { /* balance is informational */ }
  }, [wallet?.publicKey]);

  useEffect(() => { fetchBalances(); }, [fetchBalances]);

  const inputBalance =
    inputToken.mint === SOL.mint
      ? balances?.sol.uiBalance ?? 0
      : balances?.tokens.find((t) => t.mint === inputToken.mint)?.uiBalance ?? 0;

  // Live quote, debounced. A stale response can land after a newer one, so
  // every request carries a sequence number and only the latest may apply.
  useEffect(() => {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) { setQuote(null); setError(null); return; }
    const seq = ++quoteSeq.current;
    setQuoting(true);
    const t = setTimeout(async () => {
      try {
        const raw = Math.round(n * 10 ** inputToken.decimals).toString();
        const q = await getSwapQuote(inputToken.mint, outputToken.mint, raw, 100);
        if (seq !== quoteSeq.current) return;
        setQuote({
          // What actually arrives: the 1% fee comes off whichever side is SOL.
          out: (Number(q.outAmount) / 10 ** outputToken.decimals) *
            (inputToken.mint === SOL_FEE_MINT || outputToken.mint === SOL_FEE_MINT ? 1 - feeRate() : 1),
          impact: Number(q.priceImpactPct) || 0,
        });
        setError(null);
      } catch {
        if (seq !== quoteSeq.current) return;
        setQuote(null);
        setError("No route for that amount right now.");
      } finally {
        if (seq === quoteSeq.current) setQuoting(false);
      }
    }, 350);
    return () => clearTimeout(t);
  }, [amount, inputToken, outputToken]);

  const flip = () => {
    setInputToken(outputToken);
    setAmount("");
    setQuote(null);
    setError(null);
  };

  const setMax = () => {
    // Leave a little SOL behind so the swap can still pay its own fees.
    const max = inputToken.mint === SOL.mint ? Math.max(0, inputBalance - 0.01) : inputBalance;
    setAmount(max > 0 ? String(Number(max.toFixed(inputToken.decimals === 9 ? 4 : 2))) : "");
  };

  const doSwap = async () => {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return;
    if (n > inputBalance) { setError(`Not enough ${inputToken.symbol}.`); return; }
    setSwapping(true);
    setError(null);
    try {
      // Demo (App Review account): fill at the live quote on the paper wallet.
      const demo = useDemoStore.getState();
      if (demo.isDemo) {
        if (!quote || !(quote.out > 0)) throw new Error("No price yet, try again in a moment.");
        if (inputToken.mint === SOL.mint) demo.paperBuy(outputToken.mint, outputToken.symbol, n, quote.out);
        else if (outputToken.mint === SOL.mint) demo.paperSell(inputToken.mint, quote.out, n);
        else {
          const p = demo.positions[inputToken.mint];
          const cost = p && p.uiAmount > 0 ? p.costSol * (n / p.uiAmount) : 0;
          if (!demo.paperWithdraw(inputToken.mint, n)) throw new Error(`Not enough ${inputToken.symbol}.`);
          demo.paperDeposit(outputToken.mint, outputToken.symbol, quote.out, cost);
        }
        showToast(`Swapped ${n} ${inputToken.symbol} for ${outputToken.symbol}`, "success");
        setAmount("");
        setQuote(null);
        setTimeout(fetchBalances, 300);
        return;
      }
      const mnemonic = await useMobileWalletStore.getState().getMnemonic();
      if (!mnemonic) throw new Error("Wallet locked. Re-import your recovery phrase to swap.");
      const raw = Math.round(n * 10 ** inputToken.decimals).toString();
      const res = await executeSwap(mnemonic, inputToken.mint, outputToken.mint, raw, 100);
      showToast(`Swapped ${n} ${inputToken.symbol} for ${outputToken.symbol}`, "success");
      setAmount("");
      setQuote(null);
      setTimeout(fetchBalances, 2500);
      window.open(res.explorerUrl, "_blank", "noopener,noreferrer");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Swap failed.");
    } finally {
      setSwapping(false);
    }
  };

  const card = cn(
    "rounded-2xl border p-4",
    isDark ? "bg-white/[0.04] border-white/10" : "bg-white border-black/10"
  );
  const box = cn(
    "rounded-xl border p-3",
    isDark ? "bg-black/20 border-white/10" : "bg-gray-50 border-black/10"
  );
  const muted = isDark ? "text-white/40" : "text-black/40";

  const rate = quote && Number(amount) > 0 ? quote.out / Number(amount) : null;

  return (
    <div className={cn(card, "space-y-2")}>
      {/* Pay */}
      <div className={box}>
        <div className="flex items-center justify-between mb-2">
          <span className={cn("text-xs", muted)}>Pay</span>
          <button onClick={setMax} className={cn("text-xs transition-colors hover:text-[#D4785A]", muted)}>
            {inputBalance.toFixed(inputToken.decimals === 9 ? 4 : 2)} {inputToken.symbol}
          </button>
        </div>
        <div className="flex items-center gap-3">
          <input
            type="number"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.0"
            className={cn(
              "min-w-0 flex-1 bg-transparent text-2xl font-semibold outline-none",
              isDark ? "text-white placeholder-white/20" : "text-gray-900 placeholder-gray-300"
            )}
          />
          <TokenChip token={inputToken} isDark={isDark} />
        </div>
      </div>

      {/* Flip */}
      <div className="relative h-0">
        <button
          onClick={flip}
          className={cn(
            "absolute left-1/2 -top-4 z-10 -translate-x-1/2 rounded-xl border p-2 transition-colors",
            isDark
              ? "border-white/10 bg-[#161616] hover:bg-white/10 text-white/70"
              : "border-black/10 bg-white hover:bg-black/5 text-black/70"
          )}
          aria-label="Flip direction"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      </div>

      {/* Receive */}
      <div className={cn(box, "pt-5")}>
        <span className={cn("mb-2 block text-xs", muted)}>Receive</span>
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1 text-2xl font-semibold">
            {quoting ? (
              <Loader2 className={cn("h-5 w-5 animate-spin", muted)} />
            ) : (
              <span className={quote ? (isDark ? "text-white" : "text-gray-900") : muted}>
                {quote ? quote.out.toLocaleString(undefined, { maximumFractionDigits: outputToken.decimals === 9 ? 4 : 2 }) : "0.0"}
              </span>
            )}
          </div>
          <TokenChip token={outputToken} isDark={isDark} />
        </div>
      </div>

      {rate !== null && (
        <div className={cn("flex items-center justify-between px-1 pt-1 text-xs", muted)}>
          <span>
            1 {inputToken.symbol} = {rate.toLocaleString(undefined, { maximumFractionDigits: 4 })} {outputToken.symbol}
          </span>
          {quote && quote.impact > 0.5 && (
            <span className={quote.impact > 5 ? "text-down" : "text-[#D4785A]"}>
              {quote.impact.toFixed(2)}% impact
            </span>
          )}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-down/20 bg-down/10 px-3 py-2 text-sm text-down">{error}</div>
      )}

      <button
        onClick={doSwap}
        disabled={swapping || quoting || !quote || !wallet}
        className={cn(
          "mt-1 flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold transition-colors",
          "bg-[#D4785A] text-white hover:bg-[#DE8A6E]",
          "disabled:cursor-not-allowed disabled:opacity-50"
        )}
      >
        {swapping ? (<><Loader2 className="h-4 w-4 animate-spin" />Swapping</>) : `Swap ${inputToken.symbol} for ${outputToken.symbol}`}
      </button>

      <p className={cn("flex items-center justify-center gap-1.5 pt-1 text-[11px]", muted)}>
        <RefreshCw className="h-3 w-3" />
        Routed by Jupiter. Tip {getPriorityFeeSol()} SOL, change it in Settings.
      </p>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, Droplets, ExternalLink, Loader2, Repeat } from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useThemeStore } from "@/stores/themeStore";
import {
  MAX_CREATOR_FEE_BPS,
  LP_FEE_BPS,
  SWAP_CLUSTER,
  addLiquidity,
  getLpBalance,
  getSolPool,
  poolPrice,
  quoteSwap,
  removeLiquidity,
  swapWithSol,
  type PoolState,
} from "@/lib/polyxSwap";
import { isLaunchpadMainnet } from "@/lib/polyxLaunchpad";

type Tab = "swap" | "liquidity";
type Phase = "idle" | "working";

const fmt = (n: number, dp = 6) =>
  n === 0 ? "0" : n < 0.000001 ? n.toExponential(2) : n.toLocaleString(undefined, { maximumFractionDigits: dp });

export default function SwapPage() {
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();

  const [tab, setTab] = useState<Tab>("swap");
  const [mint, setMint] = useState("");
  const [pool, setPool] = useState<PoolState | null>(null);
  const [poolMissing, setPoolMissing] = useState(false);
  const [loadingPool, setLoadingPool] = useState(false);

  const [solToToken, setSolToToken] = useState(true);
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState("1");

  const [addSol, setAddSol] = useState("");
  const [addToken, setAddToken] = useState("");
  const [removeLp, setRemoveLp] = useState("");
  const [lpBalance, setLpBalance] = useState(0);

  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ text: string; url: string } | null>(null);

  const seq = useRef(0);

  const loadPool = useCallback(async (value: string) => {
    const trimmed = value.trim();
    if (trimmed.length < 32) {
      setPool(null);
      setPoolMissing(false);
      return;
    }
    const mine = ++seq.current;
    setLoadingPool(true);
    setPoolMissing(false);
    try {
      const p = await getSolPool(trimmed);
      if (mine !== seq.current) return;
      setPool(p);
      setPoolMissing(!p);
    } finally {
      if (mine === seq.current) setLoadingPool(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => loadPool(mint), 350);
    return () => clearTimeout(t);
  }, [mint, loadPool]);

  useEffect(() => {
    if (!pool || !wallet?.publicKey) {
      setLpBalance(0);
      return;
    }
    getLpBalance(wallet.publicKey, mint.trim()).then(setLpBalance).catch(() => setLpBalance(0));
  }, [pool, wallet?.publicKey, mint, done]);

  const coinIsA = pool ? pool.mintA === mint.trim() : false;
  const coinDecimals = pool ? (coinIsA ? pool.decimalsA : pool.decimalsB) : 6;
  const coinReserve = pool ? (coinIsA ? pool.reserveA : pool.reserveB) : BigInt(0);
  const solReserve = pool ? (coinIsA ? pool.reserveB : pool.reserveA) : BigInt(0);

  const amountNum = Number(amount) || 0;
  const quote = (() => {
    if (!pool || amountNum <= 0) return null;
    const raw = solToToken
      ? BigInt(Math.round(amountNum * 1e9))
      : BigInt(Math.round(amountNum * 10 ** coinDecimals));
    const inputIsA = solToToken ? !coinIsA : coinIsA;
    return quoteSwap(raw, pool, inputIsA);
  })();

  const outDecimals = solToToken ? coinDecimals : 9;
  const outAmount = quote ? Number(quote.amountOut) / 10 ** outDecimals : 0;
  const feeUnit = 10 ** (solToToken ? 9 : coinDecimals);
  const feeAmount = quote ? Number(quote.creatorFee) / feeUnit : 0;
  const lpFeeAmount = quote ? Number(quote.lpFee) / feeUnit : 0;

  const run = async (fn: (mnemonic: string) => Promise<{ explorerUrl: string }>, text: string) => {
    setError("");
    setDone(null);
    if (!wallet?.publicKey) {
      setError("Connect a wallet first.");
      return;
    }
    setPhase("working");
    try {
      const mnemonic = await useMobileWalletStore.getState().getMnemonic();
      if (!mnemonic) throw new Error("Wallet locked, re-import your recovery phrase.");
      const res = await fn(mnemonic);
      setDone({ text, url: res.explorerUrl });
      await loadPool(mint);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Transaction failed");
    } finally {
      setPhase("idle");
    }
  };

  const doSwap = () =>
    run(
      (m) =>
        swapWithSol(
          m,
          mint.trim(),
          amountNum,
          solToToken ? "solToToken" : "tokenToSol",
          Math.round((Number(slippage) || 1) * 100)
        ),
      "Swap confirmed"
    );

  const doAdd = () =>
    run((m) => addLiquidity(m, mint.trim(), Number(addSol) || 0, Number(addToken) || 0), "Liquidity added");

  const doRemove = () =>
    run((m) => removeLiquidity(m, mint.trim(), Number(removeLp) || 0), "Liquidity withdrawn");

  const card = `rounded-2xl border ${isDark ? "bg-white/[0.04] border-white/10" : "bg-white border-black/10"}`;
  const label = `text-[11px] font-semibold uppercase tracking-[0.14em] ${isDark ? "text-white/50" : "text-black/50"}`;
  const input = `mt-1.5 w-full px-3.5 py-2.5 text-sm rounded-xl border outline-none transition-colors focus:border-[#FF6B4A]/50 ${
    isDark ? "bg-white/5 border-white/10 text-white placeholder-white/25" : "bg-white border-gray-200 text-gray-900 placeholder-gray-400"
  }`;
  const muted = isDark ? "text-white/50" : "text-gray-500";
  const busy = phase === "working";

  return (
    <div className={`mx-auto max-w-md space-y-4 ${isDark ? "text-white" : "text-gray-900"}`}>
      <div className="px-1 pt-1">
        <h1 className="text-lg md:text-2xl font-bold">PolyxSwap</h1>
        <p className={`text-xs md:text-sm ${muted}`}>
          Our own AMM. No protocol fee, anyone can add liquidity and earn on it
        </p>
      </div>

      {!isLaunchpadMainnet() && (
        <div
          className={`rounded-xl border px-3.5 py-2.5 text-xs ${
            isDark ? "border-white/15 bg-white/[0.04] text-white/60" : "border-black/10 bg-gray-50 text-gray-600"
          }`}
        >
          PolyxSwap is deployed on <span className="font-semibold">{SWAP_CLUSTER}</span> only right now,
          so anything you trade here has no real value.
        </div>
      )}

      {}
      <div className={`${card} p-5 space-y-4`}>
        <div>
          <label className={label}>Token mint</label>
          <input
            value={mint}
            onChange={(e) => setMint(e.target.value)}
            placeholder="Paste a mint address"
            spellCheck={false}
            className={`${input} font-mono text-xs`}
          />
          {loadingPool && (
            <p className={`mt-1.5 text-[11px] flex items-center gap-1.5 ${muted}`}>
              <Loader2 className="h-3 w-3 animate-spin" /> Looking for a pool…
            </p>
          )}
          {poolMissing && !loadingPool && (
            <p className="mt-1.5 text-[11px] text-[#FF6B4A]">
              No PolyxSwap pool for this token. Coins get one when they graduate off the curve.
            </p>
          )}
        </div>

        {pool && (
          <div
            className={`rounded-xl px-3.5 py-3 text-xs space-y-1.5 ${
              isDark ? "bg-white/[0.03]" : "bg-gray-50"
            }`}
          >
            <div className="flex justify-between">
              <span className={muted}>Depth</span>
              <span className="font-mono">
                {fmt(Number(solReserve) / 1e9, 3)} SOL / {fmt(Number(coinReserve) / 10 ** coinDecimals, 0)} tokens
              </span>
            </div>
            <div className="flex justify-between">
              <span className={muted}>Price</span>
              <span className="font-mono">
                {fmt(coinIsA ? poolPrice(pool) : 1 / (poolPrice(pool) || 1), 9)} SOL
              </span>
            </div>
            <div className="flex justify-between">
              <span className={muted}>Creator fee</span>
              <span className="font-mono">
                {pool.creatorFeeBps / 100}%{pool.creatorFeeBps === 0 ? " (none)" : ""}
              </span>
            </div>
            <div className="flex justify-between">
              <span className={muted}>Liquidity provider fee</span>
              <span className="font-mono">{LP_FEE_BPS / 100}%</span>
            </div>
            <div className="flex justify-between">
              <span className={muted}>Protocol fee</span>
              <span className="font-mono">0%</span>
            </div>
          </div>
        )}
      </div>

      {}
      <div className={`flex gap-1 p-1 rounded-xl ${isDark ? "bg-white/5" : "bg-gray-100"}`}>
        {(
          [
            ["swap", "Swap", Repeat],
            ["liquidity", "Liquidity", Droplets],
          ] as const
        ).map(([key, text, Icon]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm font-semibold transition-colors ${
              tab === key
                ? isDark
                  ? "bg-white/10 text-white"
                  : "bg-white text-gray-900 shadow-sm"
                : muted
            }`}
          >
            <Icon className="h-3.5 w-3.5" /> {text}
          </button>
        ))}
      </div>

      {tab === "swap" ? (
        <div className={`${card} p-5 space-y-4`}>
          <div>
            <div className="flex items-baseline justify-between">
              <label className={label}>You pay ({solToToken ? "SOL" : "tokens"})</label>
              <button
                onClick={() => {
                  setSolToToken((v) => !v);
                  setAmount("");
                }}
                className={`flex items-center gap-1 text-[11px] ${muted} hover:text-[#FF6B4A] transition-colors`}
              >
                <ArrowDown className="h-3 w-3" /> flip
              </button>
            </div>
            <input
              type="number"
              min={0}
              step="any"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0"
              className={`${input} font-mono`}
            />
          </div>

          <div>
            <label className={label}>You receive ({solToToken ? "tokens" : "SOL"})</label>
            <div
              className={`mt-1.5 px-3.5 py-2.5 text-sm rounded-xl border font-mono ${
                isDark ? "bg-white/[0.02] border-white/10" : "bg-gray-50 border-gray-200"
              }`}
            >
              {quote ? fmt(outAmount, solToToken ? 2 : 6) : "0"}
            </div>
          </div>

          {quote && (
            <div className="text-[11px] space-y-1">
              <div className="flex justify-between">
                <span className={muted}>Price impact</span>
                <span className={quote.priceImpact > 0.05 ? "text-[#FF6B4A] font-mono" : "font-mono"}>
                  {(quote.priceImpact * 100).toFixed(2)}%
                </span>
              </div>
              <div className="flex justify-between">
                <span className={muted}>Creator fee</span>
                <span className="font-mono">
                  {feeAmount === 0 ? "none" : `${fmt(feeAmount, 6)} ${solToToken ? "SOL" : "tokens"}`}
                </span>
              </div>
              <div className="flex justify-between">
                <span className={muted}>Liquidity provider fee</span>
                <span className="font-mono">
                  {lpFeeAmount === 0 ? "none" : `${fmt(lpFeeAmount, 6)} ${solToToken ? "SOL" : "tokens"}`}
                </span>
              </div>
            </div>
          )}

          <div>
            <label className={label}>Max slippage (%)</label>
            <input
              type="number"
              min={0.1}
              max={50}
              step={0.1}
              value={slippage}
              onChange={(e) => setSlippage(e.target.value)}
              className={`${input} font-mono`}
            />
          </div>

          <ActionButton
            onClick={doSwap}
            disabled={busy || !pool || !quote}
            busy={busy}
            idle={
              <>
                <Repeat className="h-4 w-4" /> Swap
              </>
            }
          />
        </div>
      ) : (
        <div className={`${card} p-5 space-y-5`}>
          <div className="space-y-3">
            <div>
              <div className="flex items-baseline justify-between">
                <label className={label}>Add liquidity</label>
                <span className={`text-[10px] ${muted}`}>taken in the pool&apos;s own ratio</span>
              </div>
              <p className={`mt-1 text-[11px] leading-relaxed ${muted}`}>
                Enter a ceiling for each side. The program scales the deposit down to the ratio the pool
                already holds, so adding liquidity cannot move the price. The unused remainder comes back.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className={label}>SOL</label>
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={addSol}
                  onChange={(e) => setAddSol(e.target.value)}
                  placeholder="0"
                  className={`${input} font-mono`}
                />
              </div>
              <div>
                <label className={label}>Tokens</label>
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={addToken}
                  onChange={(e) => setAddToken(e.target.value)}
                  placeholder="0"
                  className={`${input} font-mono`}
                />
              </div>
            </div>
            <ActionButton
              onClick={doAdd}
              disabled={busy || !pool || !(Number(addSol) > 0 && Number(addToken) > 0)}
              busy={busy}
              idle={
                <>
                  <Droplets className="h-4 w-4" /> Add liquidity
                </>
              }
            />
          </div>

          <div className={`border-t pt-5 space-y-3 ${isDark ? "border-white/10" : "border-black/10"}`}>
            <div className="flex items-baseline justify-between">
              <label className={label}>Withdraw</label>
              <span className={`text-[10px] font-mono ${muted}`}>you hold {fmt(lpBalance, 6)} LP</span>
            </div>
            <input
              type="number"
              min={0}
              step="any"
              value={removeLp}
              onChange={(e) => setRemoveLp(e.target.value)}
              placeholder="0"
              className={`${input} font-mono`}
            />
            <ActionButton
              onClick={doRemove}
              disabled={busy || !pool || !(Number(removeLp) > 0)}
              busy={busy}
              variant="ghost"
              isDark={isDark}
              idle={<>Withdraw liquidity</>}
            />
            <p className={`text-[11px] leading-relaxed ${muted}`}>
              The LP created when a coin graduated is held by the bonding curve and can never be
              withdrawn. This only ever moves liquidity you added yourself.
            </p>
          </div>
        </div>
      )}

      {error && (
        <div className="text-sm text-down bg-down/10 border border-down/20 rounded-xl px-3 py-2">{error}</div>
      )}
      {done && (
        <a
          href={done.url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-between gap-2 text-sm text-up bg-up/10 border border-up/20 rounded-xl px-3 py-2"
        >
          {done.text} <ExternalLink className="h-3.5 w-3.5 shrink-0" />
        </a>
      )}

      <p className={`px-1 text-[11px] leading-relaxed ${isDark ? "text-white/30" : "text-gray-400"}`}>
        PolyxSwap takes no protocol fee — we earn nothing from your trade. {LP_FEE_BPS / 100}% goes to
        whoever supplied the liquidity you just traded against, and a pool's opener may set a creator fee
        of up to {MAX_CREATOR_FEE_BPS / 100}% on top, which goes to them. Trades are signed on this device.
      </p>
    </div>
  );
}

function ActionButton({
  onClick,
  disabled,
  busy,
  idle,
  variant = "primary",
  isDark = false,
}: {
  onClick: () => void;
  disabled: boolean;
  busy: boolean;
  idle: React.ReactNode;
  variant?: "primary" | "ghost";
  isDark?: boolean;
}) {
  const base =
    "w-full py-3 rounded-xl text-sm font-semibold transition-colors flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed";
  const skin =
    variant === "primary"
      ? "bg-[#FF6B4A] text-white hover:bg-[#FF8F6B]"
      : isDark
        ? "border border-white/10 text-white/70 hover:bg-white/5"
        : "border border-gray-200 text-gray-600 hover:bg-gray-50";
  return (
    <button onClick={onClick} disabled={disabled} className={`${base} ${skin}`}>
      {busy ? (
        <>
          <Loader2 className="h-4 w-4 animate-spin" /> Signing…
        </>
      ) : (
        idle
      )}
    </button>
  );
}

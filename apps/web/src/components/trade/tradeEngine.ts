"use client";

/**
 * Quote, balance and execution for the coin page's Buy / Sell sheet.
 *
 * This is SwapWidget's logic lifted out of the component, not a new path: the same
 * venue choice (Polyx curve / Polyx pool / pump.fun / Jupiter), the same quote
 * routes, the same 30% slippage, the same 1% platform fee display, and the same
 * client-side signers in lib/mobileSwap, lib/polyxLaunchpad and lib/polyxSwap. Keys
 * never leave the device; the demo account paper-trades exactly as it does there.
 */
import { useCallback, useEffect, useState } from "react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useDemoStore } from "@/stores/demoStore";
import { useTradeLogStore } from "@/stores/tradeLogStore";
import { feeRate } from "@/lib/platformFee";
import { executeSwap, executeClientPumpSwap, getPriorityFeeSol } from "@/lib/mobileSwap";
import { getCurve, quoteTokensOut, quoteSolOut, curvePriceSol, buyOnCurve, sellOnCurve } from "@/lib/polyxLaunchpad";
import { getSolPool, quoteSwap, swapWithSol } from "@/lib/polyxSwap";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
/** SwapWidget's memecoin slippage. */
export const SLIPPAGE_BPS = 3000;

export type Venue = "jupiter" | "pumpfun" | "polyx" | "polyxpool";

export interface TradeCoin {
  mint: string;
  symbol: string;
  logo?: string;
  decimals: number;
  /** Live price in SOL, for estimating a fill when no quote is in. */
  priceSol: number;
  /** Live market cap in USD, stamped on the logged fill for the chart's average lines. */
  capUsd: number;
  isGraduated: boolean;
  launchpad?: "polyx";
}

export function defaultVenue(c: Pick<TradeCoin, "isGraduated" | "launchpad">): Venue {
  const polyx = c.launchpad === "polyx";
  return polyx ? (c.isGraduated ? "polyxpool" : "polyx") : c.isGraduated ? "jupiter" : "pumpfun";
}

/** Only the Jupiter and PumpPortal transactions carry the user's priority fee. */
export const venueHasPriorityFee = (v: Venue) => v === "jupiter" || v === "pumpfun";

// ---- Balance ----------------------------------------------------------------

export interface TradeBalance {
  sol: number;
  token: number;
  /** The token's raw base units, so a 100% sell moves the whole balance with no dust. */
  tokenRaw: string | null;
  tokenDecimals: number | null;
}

/**
 * SOL and this coin's balance, the same source SwapWidget reads: the paper wallet in
 * demo, /api/trading/balance otherwise. Refreshed every 30s. `null` until known.
 */
export function useTradeBalance(mint: string) {
  const wallet = useMobileWalletStore((s) => s.wallet);
  const isDemo = useDemoStore((s) => s.isDemo);
  const demoSol = useDemoStore((s) => s.solBalance);
  const demoPos = useDemoStore((s) => s.positions[mint]);
  const [real, setReal] = useState<TradeBalance | null>(null);

  const refresh = useCallback(async () => {
    if (isDemo || !wallet?.publicKey) return;
    try {
      const r = await fetch(`/api/trading/balance?address=${wallet.publicKey}`, { cache: "no-store" });
      if (!r.ok) return;
      const j = await r.json();
      if (j.walletAddress && j.walletAddress !== wallet.publicKey) return;
      const t = (j.tokens || []).find((x: { mint: string }) => x.mint === mint);
      setReal({
        sol: Number(j.sol?.uiBalance) || 0,
        token: Number(t?.uiBalance) || 0,
        tokenRaw: t?.balance != null ? String(t.balance) : null,
        tokenDecimals: typeof t?.decimals === "number" ? t.decimals : null,
      });
    } catch { /* informational: the trade still checks itself */ }
  }, [isDemo, wallet?.publicKey, mint]);

  useEffect(() => {
    setReal(null);
    refresh();
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, [refresh]);

  const balance: TradeBalance | null = isDemo
    ? { sol: demoSol, token: demoPos?.uiAmount ?? 0, tokenRaw: null, tokenDecimals: null }
    : real;
  return { balance, refresh };
}

// ---- Quote ------------------------------------------------------------------

export interface TradeQuote {
  /** What arrives, after the platform fee, in whole units (tokens on a buy, SOL on a sell). */
  out: number;
  /** The SOL side the platform fee is taken from, in SOL. */
  feeSol: number;
  priceImpactPct: number;
  venue: Venue;
}

/** A Polyx coin on its own curve, or on its Polyx pool once graduated (SwapWidget's polyxQuote). */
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

/**
 * Quote `amount` (SOL on a buy, tokens on a sell) the way SwapWidget does:
 * Polyx coins off their own curve or pool, bonding-curve coins via pump-quote, and
 * graduated coins (or a pump coin that just left its curve) via Jupiter.
 */
export async function quoteTrade(coin: TradeCoin, isBuy: boolean, amount: number): Promise<TradeQuote> {
  const k = 1 - feeRate();
  const rate = feeRate();
  const outDec = isBuy ? coin.decimals : 9;
  if (coin.launchpad === "polyx") {
    const q = await polyxQuote(coin.mint, isBuy, amount);
    if (!q) throw new Error("This trade is too large for the curve right now");
    return {
      out: q.out * k,
      feeSol: isBuy ? amount * rate : q.out * rate,
      priceImpactPct: q.impact,
      venue: q.venue,
    };
  }
  const inputMint = isBuy ? SOL_MINT : coin.mint;
  const outputMint = isBuy ? coin.mint : SOL_MINT;
  const raw = Math.floor(amount * 10 ** (isBuy ? 9 : coin.decimals)).toString();
  const qs = `inputMint=${inputMint}&outputMint=${outputMint}&amount=${raw}&slippage=${SLIPPAGE_BPS}`;
  const shape = (j: { outAmount: string; priceImpactPct: number }, venue: Venue): TradeQuote => {
    const out = Number(j.outAmount) / 10 ** outDec;
    return {
      out: out * k,
      feeSol: isBuy ? amount * rate : out * rate,
      priceImpactPct: Number(j.priceImpactPct) || 0,
      venue,
    };
  };
  if (!coin.isGraduated) {
    const r = await fetch(`/api/trading/pump-quote?${qs}`);
    const j = await r.json().catch(() => ({}));
    if (r.ok) return shape(j, "pumpfun");
    // Not on the curve anymore (just graduated): fall through to Jupiter.
  }
  const r = await fetch(`/api/trading/quote?${qs}`);
  const j = await r.json().catch(() => ({}));
  if (r.ok) return shape(j, "jupiter");
  let msg: string = j.error || "Failed to get quote";
  if (msg.includes("Unauthorized") || msg.includes("401")) msg = "RPC connection error. Please try again later.";
  throw new Error(msg);
}

// ---- Execution --------------------------------------------------------------

export interface TradeResult {
  /** SOL spent (buy) or received (sell); 0 when not known yet. */
  sol: number;
  /** Tokens received (buy) or sold (sell); 0 when not known yet. */
  tokens: number;
  signature?: string;
  explorerUrl?: string;
}

/**
 * Run the trade. `amount` is SOL on a buy and tokens on a sell; `rawAmount`, when
 * given, is the exact base-unit count (a 100% sell). Throws with a readable message.
 * `onActual` gets the on-chain fill once it can be read, as SwapWidget's log does.
 */
export async function executeTrade(opts: {
  coin: TradeCoin;
  isBuy: boolean;
  amount: number;
  rawAmount?: string;
  quote: TradeQuote | null;
  onActual?: (r: { sol: number; tokens: number }) => void;
}): Promise<TradeResult> {
  const { coin, isBuy, amount, quote, onActual } = opts;
  if (!(amount > 0)) throw new Error("Enter an amount");
  const venue: Venue = quote?.venue ?? defaultVenue(coin);
  const inputMint = isBuy ? SOL_MINT : coin.mint;
  const outputMint = isBuy ? coin.mint : SOL_MINT;
  const rawAmount = opts.rawAmount ?? Math.floor(amount * 10 ** (isBuy ? 9 : coin.decimals)).toString();
  const cap = coin.capUsd > 0 ? coin.capUsd : undefined;

  // What the other leg comes to: the quote if one landed, else the live price.
  const estimateFill = () => {
    if (quote && quote.out > 0) return quote.out;
    if (!(coin.priceSol > 0)) return 0;
    return isBuy ? amount / coin.priceSol : amount * coin.priceSol;
  };

  // Demo (App Review account): paper trade, never touches the chain.
  const demo = useDemoStore.getState();
  if (demo.isDemo) {
    if (isBuy && amount > demo.solBalance + 1e-9) {
      throw new Error(`Insufficient balance, you have ${demo.solBalance.toFixed(3)} SOL`);
    }
    if (!isBuy && amount > (demo.positions[coin.mint]?.uiAmount || 0) + 1e-6) {
      throw new Error("Insufficient token balance");
    }
    const outUi = estimateFill();
    if (!(outUi > 0)) throw new Error("No price yet, try again in a moment");
    if (isBuy) demo.paperBuy(coin.mint, coin.symbol, amount, outUi, cap);
    else demo.paperSell(coin.mint, outUi, amount, cap);
    return isBuy ? { sol: amount, tokens: outUi } : { sol: outUi, tokens: amount };
  }

  const wallet = useMobileWalletStore.getState().wallet;
  // The other leg, for the trade log, resolved alongside signing (SwapWidget's fillPromise).
  const fillPromise: Promise<number> = (async () => {
    const local = estimateFill();
    if (local > 0) return local;
    try { return (await quoteTrade(coin, isBuy, amount)).out; } catch { return 0; }
  })();

  // No local seed means nothing can sign: wallets are non-custodial.
  const mnemonic = await useMobileWalletStore.getState().getMnemonic();
  if (!mnemonic) {
    throw new Error(
      wallet
        ? "Wallet locked, re-import your recovery phrase in Settings to enable trading on this device."
        : "No wallet on this device, create or import one to trade."
    );
  }

  let result: { signature: string; explorerUrl: string };
  if (venue === "polyx") {
    result = isBuy
      ? await buyOnCurve(mnemonic, coin.mint, amount, undefined, SLIPPAGE_BPS / 10000)
      : await sellOnCurve(mnemonic, coin.mint, amount, 0, SLIPPAGE_BPS / 10000);
    if (!isBuy) import("@/lib/rent").then((r) => r.closeTokenAccountIfEmpty(mnemonic, coin.mint)).catch(() => {});
  } else if (venue === "polyxpool") {
    result = await swapWithSol(mnemonic, coin.mint, amount, isBuy ? "solToToken" : "tokenToSol", SLIPPAGE_BPS);
    if (!isBuy) import("@/lib/rent").then((r) => r.closeTokenAccountIfEmpty(mnemonic, coin.mint)).catch(() => {});
  } else if (venue === "jupiter") {
    result = await executeSwap(mnemonic, inputMint, outputMint, rawAmount, SLIPPAGE_BPS);
  } else {
    result = await executeClientPumpSwap(mnemonic, coin.mint, rawAmount, SLIPPAGE_BPS, isBuy);
  }
  const filled = await fillPromise;
  const solAmount = isBuy ? amount : filled;
  const tokenAmount = isBuy ? filled : amount;

  if (wallet?.publicKey) {
    const entry = {
      mint: coin.mint,
      symbol: coin.symbol,
      side: (isBuy ? "buy" : "sell") as "buy" | "sell",
      solAmount,
      tokenAmount,
      ts: Date.now(),
      wallet: wallet.publicKey,
      signature: result.signature,
      image: coin.logo,
      capUsd: cap,
    };
    useTradeLogStore.getState().addTrade(entry);
    // Then replace the estimate with what the chain says happened, same signature.
    const owner = wallet.publicKey;
    import("@/lib/actualFill")
      .then(({ actualFill }) => actualFill(result.signature, owner, coin.mint))
      .then((real) => {
        if (real && Math.abs(real.tok) > 0 && Math.abs(real.sol) > 0) {
          useTradeLogStore.getState().addTrade({ ...entry, solAmount: Math.abs(real.sol), tokenAmount: Math.abs(real.tok) });
          onActual?.({ sol: Math.abs(real.sol), tokens: Math.abs(real.tok) });
        }
      })
      .catch(() => {});
  }

  return { sol: solAmount, tokens: tokenAmount, signature: result.signature, explorerUrl: result.explorerUrl };
}

export { getPriorityFeeSol };

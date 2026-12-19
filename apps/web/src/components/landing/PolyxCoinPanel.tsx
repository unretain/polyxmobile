"use client";

import { useEffect, useState } from "react";
import { MiniCandlestickChart } from "@/components/charts/MiniCandlestickChart";
import { SwapWidget } from "@/components/trading/SwapWidget";
import { formatMC } from "@/lib/utils";
import type { OHLCV } from "@/stores/pulseStore";

/** The $POLYX mint. Empty until launch, and the panel says so instead of guessing. */
export const POLYX_MINT = process.env.NEXT_PUBLIC_POLYX_MINT || "";

interface CoinInfo {
  symbol?: string;
  logoUri?: string;
  price?: number;
  marketCap?: number;
  marketCapSol?: number;
  priceChange24h?: number;
  complete?: boolean;
  destination?: string;
}

const POLL_MS = 10_000;

async function loadCandles(mint: string): Promise<OHLCV[]> {
  // Our own feed first; the provider only if we have nothing for the coin.
  try {
    const r = await fetch(`/api/pulse/ohlcv/${mint}?timeframe=1m`);
    if (r.ok) {
      const d = await r.json();
      if (Array.isArray(d?.data) && d.data.length) return d.data;
    }
  } catch {}
  try {
    const now = Math.floor(Date.now() / 1000);
    const r = await fetch(`/api/tokens/${mint}/ohlcv?timeframe=15m&from=${now - 86_400}&to=${now}`);
    if (r.ok) {
      const d = await r.json();
      if (Array.isArray(d)) return d;
    }
  } catch {}
  return [];
}

export function PolyxCoinPanel({ isDark }: { isDark: boolean }) {
  const [info, setInfo] = useState<CoinInfo | null>(null);
  const [candles, setCandles] = useState<OHLCV[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!POLYX_MINT) return;
    let alive = true;
    const tick = async () => {
      const [c, t] = await Promise.all([
        loadCandles(POLYX_MINT),
        fetch(`/api/pulse/token/${POLYX_MINT}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (!alive) return;
      // Never swap a drawn chart for an empty one on a bad poll.
      if (c.length) setCandles(c);
      if (t) setInfo((prev) => ({ ...t, logoUri: t.logoUri || prev?.logoUri }));
      setLoaded(true);
    };
    tick();
    const id = setInterval(tick, POLL_MS);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const card = `rounded-2xl border overflow-hidden ${isDark ? "border-white/10 bg-white/[0.04]" : "border-black/10 bg-white"}`;
  const muted = isDark ? "text-white/40" : "text-black/40";

  if (!POLYX_MINT) {
    return (
      <div className={`${card} flex-1 min-h-[16rem] flex flex-col items-center justify-center gap-2 text-center px-6`}>
        <span className="text-2xl font-semibold tracking-tight">
          $POLY<span className="text-[#D4785A]">X</span>
        </span>
        <span className={`text-sm ${muted}`}>Launching soon. The chart and buy box go live here at launch.</span>
      </div>
    );
  }

  const change = info?.priceChange24h;
  const priceSol =
    info?.marketCapSol && info?.marketCap && info?.price ? (info.price * info.marketCapSol) / info.marketCap : 0;

  return (
    <div className="flex flex-col gap-3">
      <div className={card}>
        <div className="px-4 pt-3 pb-1 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            {info?.logoUri && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={info.logoUri} alt="POLYX" width={24} height={24} className="rounded-full shrink-0" />
            )}
            <span className="text-sm font-semibold">$POLYX</span>
          </div>
          <span className="text-sm font-mono">
            {info?.marketCap ? formatMC(info.marketCap) : "…"}
            {typeof change === "number" && (
              <span className={`ml-2 text-xs ${change >= 0 ? "text-up" : "text-down"}`}>
                {change >= 0 ? "+" : ""}{change.toFixed(2)}%
              </span>
            )}
          </span>
        </div>
        <div className="h-[38dvh] min-h-[220px] px-2 pb-2">
          <MiniCandlestickChart data={candles} isLoading={!loaded && candles.length === 0} />
        </div>
      </div>

      <SwapWidget
        defaultOutputMint={POLYX_MINT}
        outputSymbol="POLYX"
        outputDecimals={6}
        outputImage={info?.logoUri}
        currentPriceSol={priceSol}
        currentMarketCapUsd={info?.marketCap || 0}
        isGraduated={info?.complete === true || info?.destination === "pumpswap"}
        compactMobile
      />
    </div>
  );
}

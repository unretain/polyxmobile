"use client";

/** The selected Hyperliquid perp: price, 24h move, funding, OI, volume and candles. */
import { useEffect, useState } from "react";
import { PerpsCandles } from "@/components/landing/PerpsCandles";
import type { OHLCV } from "@/stores/pulseStore";
import {
  fetchPerpCandles,
  fmtPerpPrice,
  fmtUsdShort,
  type PerpInterval,
  type PerpMarket,
} from "@/lib/hyperliquid";

const INTERVALS: PerpInterval[] = ["15m", "1h", "4h", "1d"];

export function PerpsChart({ market, isDark }: { market: PerpMarket | null; isDark: boolean }) {
  const [interval, setIntervalId] = useState<PerpInterval>("1h");
  const [candles, setCandles] = useState<OHLCV[] | null>(null);
  const coin = market?.coin;

  useEffect(() => {
    if (!coin) return;
    let alive = true;
    setCandles(null);
    const load = () =>
      fetchPerpCandles(coin, interval)
        .then((d) => { if (alive) setCandles(d); })
        .catch(() => { if (alive) setCandles((c) => c ?? []); });
    load();
    const t = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(t); };
  }, [coin, interval]);

  // The last candle follows the live mark price between candle refreshes.
  const data = candles && market && candles.length
    ? [...candles.slice(0, -1), {
        ...candles[candles.length - 1],
        close: market.markPx,
        high: Math.max(candles[candles.length - 1].high, market.markPx),
        low: Math.min(candles[candles.length - 1].low, market.markPx),
      }]
    : candles ?? [];

  const up = (market?.changePct ?? 0) >= 0;

  return (
    <div className={`flex-1 min-h-[260px] flex flex-col rounded-2xl border overflow-hidden ${isDark ? "border-white/10 bg-white/[0.04]" : "border-black/10 bg-white"}`}>
      <div className="shrink-0 px-4 pt-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">{coin ? `${coin}-USD` : ""}</span>
            {market && (
              <span className="px-1.5 py-px rounded-full text-[10px] font-semibold text-[#D4785A] bg-[#D4785A]/10">
                {market.maxLeverage}x
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="text-xl font-bold font-mono tabular-nums">{market ? fmtPerpPrice(market.markPx) : ""}</span>
            {market && (
              <span className={`text-xs font-mono tabular-nums ${up ? "text-up" : "text-down"}`}>
                {up ? "+" : ""}{market.changePct.toFixed(2)}%
              </span>
            )}
          </div>
        </div>
        <div className={`shrink-0 flex items-center p-0.5 rounded-lg border ${isDark ? "bg-white/5 border-white/10" : "bg-black/5 border-black/10"}`}>
          {INTERVALS.map((iv) => (
            <button
              key={iv}
              onClick={() => setIntervalId(iv)}
              className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${
                interval === iv ? "bg-[#D4785A]/15 text-[#D4785A]" : isDark ? "text-white/50 hover:text-white/80" : "text-black/50 hover:text-black/80"
              }`}
            >
              {iv}
            </button>
          ))}
        </div>
      </div>

      {market && (
        <div className="shrink-0 px-4 pt-2 grid grid-cols-3 gap-2">
          {[
            ["Funding 1h", `${market.funding >= 0 ? "+" : ""}${(market.funding * 100).toFixed(4)}%`, market.funding >= 0 ? "text-up" : "text-down"],
            ["Open interest", fmtUsdShort(market.openInterestUsd), ""],
            ["24h volume", fmtUsdShort(market.volumeUsd), ""],
          ].map(([k, v, cls]) => (
            <div key={k}>
              <div className={`text-[10px] uppercase ${isDark ? "text-white/30" : "text-black/30"}`}>{k}</div>
              <div className={`text-xs font-mono tabular-nums ${cls || (isDark ? "text-white/80" : "text-black/80")}`}>{v}</div>
            </div>
          ))}
        </div>
      )}

      <div className="flex-1 min-h-0 pl-4 pr-1 pb-3 pt-3">
        <PerpsCandles data={candles ? data : null} isDark={isDark} />
      </div>
    </div>
  );
}

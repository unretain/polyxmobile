"use client";

import type { Ticker } from "./useMarket";
import { fmtPrice } from "./format";

const SHOWN = ["SOL", "BTC", "ETH"];

/** One row: SOL, BTC and ETH with their 24h move. */
export function MarketBar({ tickers, isDark }: { tickers: Ticker[] | null; isDark: boolean }) {
  const rows = SHOWN.map((s) => tickers?.find((t) => t.symbol === s)).filter((t): t is Ticker => !!t && t.price != null);
  const muted = isDark ? "text-white/45" : "text-black/45";
  return (
    <section>
      <h2 className="px-1 text-[15px] font-semibold">Market today</h2>
      <div className="mt-2 flex items-center gap-5 overflow-x-auto no-scrollbar px-1">
        {rows.length === 0
          ? SHOWN.map((s) => <div key={s} className={`h-5 w-28 shrink-0 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />)
          : rows.map((t) => {
              const up = (t.change24h ?? 0) >= 0;
              return (
                <div key={t.symbol} className="shrink-0 flex items-center gap-1.5 text-[13px] tabular-nums">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={t.symbol === "SOL" ? "/solana-logo.png" : t.logo} alt="" className="h-[18px] w-[18px] rounded-full object-cover" />
                  <span className={`font-semibold ${muted}`}>{t.symbol}</span>
                  <span className="font-semibold">{fmtPrice(t.price)}</span>
                  {t.change24h != null && (
                    <span className={`font-bold ${up ? "text-up" : "text-down"}`}>{up ? "+" : "-"}{Math.abs(t.change24h).toFixed(1)}%</span>
                  )}
                </div>
              );
            })}
      </div>
    </section>
  );
}

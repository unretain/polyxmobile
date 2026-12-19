"use client";

import { useEffect, useState } from "react";
import type { Ticker } from "@/app/api/tickers/route";

// SOL always shows; the rest appear as the screen gets wider, never a scroll.
const ORDER = ["SOL", "BTC", "ETH", "HYPE"];
const SHOW_AT = ["flex", "hidden sm:flex", "hidden md:flex", "hidden lg:flex"];

const fmtPrice = (p: number) =>
  `$${p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function PriceTicker({ isDark }: { isDark: boolean }) {
  const [tickers, setTickers] = useState<Ticker[]>([]);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/tickers")
        .then((r) => r.json())
        .then((d) => { if (alive && Array.isArray(d)) setTickers(d); })
        .catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  if (!tickers.length) return null;

  return (
    <div className="flex items-center gap-4 overflow-hidden text-xs font-mono tabular-nums">
      {[...tickers].sort((a, b) => ORDER.indexOf(a.symbol) - ORDER.indexOf(b.symbol)).map((t, i) => {
        const up = (t.change24h ?? 0) >= 0;
        return (
          <div key={t.symbol} className={`${SHOW_AT[i] ?? "hidden xl:flex"} items-center gap-1.5 shrink-0`} title={t.symbol}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={t.logo} alt={t.symbol} width={14} height={14} className="rounded-full" />
            <span className={isDark ? "text-white/80" : "text-black/80"}>
              {t.price != null ? fmtPrice(t.price) : "…"}
            </span>
            {t.change24h != null && (
              <span className={up ? "text-up" : "text-down"}>
                {up ? "▲" : "▼"} {Math.abs(t.change24h).toFixed(2)}%
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

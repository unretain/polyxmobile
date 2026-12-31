"use client";

import { useEffect, useState } from "react";
import type { MajorQuote } from "@/lib/majors";
import type { PulseToken } from "@/stores/pulseStore";

export interface Ticker { symbol: string; logo: string; price: number | null; change24h: number | null }

/** GET a JSON array now and every `ms`; the last good answer stays on a failed refresh. */
function usePolled<T>(url: string, ms: number): T[] | null {
  const [data, setData] = useState<T[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(url)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (alive && Array.isArray(d)) setData(d as T[]); })
        .catch(() => {});
    load();
    const t = setInterval(load, ms);
    return () => { alive = false; clearInterval(t); };
  }, [url, ms]);
  return data;
}

/** BTC / ETH / SOL / HYPE with their 24h move (CoinGecko, cached server-side). */
export const useTickers = () => usePolled<Ticker>("/api/tickers", 60_000);
/** The majors list's quotes, by symbol. */
export const useMajorQuotes = () => usePolled<MajorQuote>("/api/majors", 60_000);
/** Established Solana memecoins from DexScreener. */
export const useDexTop = () => usePolled<PulseToken>("/api/dex-top", 60_000);

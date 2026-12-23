"use client";

/**
 * Hyperliquid perps market data, straight from their public info API (no key,
 * CORS open). Read-only: prices, funding, open interest, volume and candles.
 */
import { useEffect, useState } from "react";
import type { OHLCV } from "@/stores/pulseStore";

const INFO_URL = "https://api.hyperliquid.xyz/info";

export interface PerpMarket {
  coin: string;
  markPx: number;
  changePct: number;
  /** Hourly funding rate as a fraction (0.0000125 = 0.00125%). */
  funding: number;
  openInterestUsd: number;
  volumeUsd: number;
  maxLeverage: number;
}

async function info<T>(body: unknown): Promise<T> {
  const r = await fetch(INFO_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`hyperliquid ${r.status}`);
  return r.json();
}

export async function fetchPerpMarkets(): Promise<PerpMarket[]> {
  const [meta, ctxs] = await info<[
    { universe: { name: string; maxLeverage: number; isDelisted?: boolean }[] },
    { markPx: string; prevDayPx: string; funding: string; openInterest: string; dayNtlVlm: string }[],
  ]>({ type: "metaAndAssetCtxs" });

  const out: PerpMarket[] = [];
  meta.universe.forEach((u, i) => {
    const c = ctxs[i];
    if (!c || u.isDelisted) return;
    const mark = Number(c.markPx);
    const prev = Number(c.prevDayPx);
    if (!(mark > 0)) return;
    out.push({
      coin: u.name,
      markPx: mark,
      changePct: prev > 0 ? (mark / prev - 1) * 100 : 0,
      funding: Number(c.funding) || 0,
      openInterestUsd: (Number(c.openInterest) || 0) * mark,
      volumeUsd: Number(c.dayNtlVlm) || 0,
      maxLeverage: u.maxLeverage,
    });
  });
  return out.sort((a, b) => b.volumeUsd - a.volumeUsd);
}

export type PerpInterval = "15m" | "1h" | "4h" | "1d";
const SPAN_MS: Record<PerpInterval, number> = {
  "15m": 24 * 3600e3,
  "1h": 4 * 24 * 3600e3,
  "4h": 16 * 24 * 3600e3,
  "1d": 120 * 24 * 3600e3,
};

export async function fetchPerpCandles(coin: string, interval: PerpInterval): Promise<OHLCV[]> {
  const end = Date.now();
  const rows = await info<{ t: number; o: string; h: string; l: string; c: string; v: string }[]>({
    type: "candleSnapshot",
    req: { coin, interval, startTime: end - SPAN_MS[interval], endTime: end },
  });
  return rows.map((r) => ({
    timestamp: r.t,
    open: Number(r.o),
    high: Number(r.h),
    low: Number(r.l),
    close: Number(r.c),
    volume: Number(r.v),
  }));
}

/** All live markets, refreshed every few seconds. */
export function usePerpMarkets(enabled = true, everyMs = 5000): PerpMarket[] | null {
  const [markets, setMarkets] = useState<PerpMarket[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = () =>
      fetchPerpMarkets()
        .then((m) => { if (alive) setMarkets(m); })
        .catch(() => {});
    load();
    const t = setInterval(load, everyMs);
    return () => { alive = false; clearInterval(t); };
  }, [enabled, everyMs]);
  return markets;
}

export const fmtPerpPrice = (p: number) =>
  p >= 1000 ? `$${p.toLocaleString("en-US", { maximumFractionDigits: 1 })}`
  : p >= 1 ? `$${p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
  : `$${p.toPrecision(4)}`;

export const fmtUsdShort = (n: number) =>
  n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B`
  : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M`
  : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K`
  : `$${n.toFixed(0)}`;

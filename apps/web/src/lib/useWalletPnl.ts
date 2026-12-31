"use client";

/**
 * A wallet's PnL over a chosen window (1D / 7D / 30D / All), from
 * /api/pulse/wallet-pnl. The server builds history newest-first, so while it says
 * `partial` this re-asks every few seconds and the line extends back as it arrives.
 * The chosen window is remembered across sheets and visits.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export type PnlRange = "1d" | "7d" | "30d" | "all";
export const PNL_RANGES: { id: PnlRange; label: string; days: number }[] = [
  { id: "1d", label: "1D", days: 1 },
  { id: "7d", label: "7D", days: 7 },
  { id: "30d", label: "30D", days: 30 },
  { id: "all", label: "All", days: 365 },
];

export interface PnlPointT { t: number; pnl: number }
export interface PnlDayT { day: string; pnlSol: number; buys: number; sells: number; volumeSol: number }
type Result = { points: PnlPointT[]; days: PnlDayT[]; partial: boolean };

const KEY = "polyx.pnlRange";

function savedRange(): PnlRange {
  try {
    const v = localStorage.getItem(KEY);
    if (v && PNL_RANGES.some((r) => r.id === v)) return v as PnlRange;
  } catch { /* storage blocked */ }
  return "7d";
}

export function useWalletPnl(wallet: string) {
  // Sheets mount on a tap, never server-rendered, so storage can be read up front
  // (no second fetch for the remembered window).
  const [range, setRangeState] = useState<PnlRange>(() => (typeof window === "undefined" ? "7d" : savedRange()));
  const setRange = useCallback((r: PnlRange) => {
    setRangeState(r);
    try { localStorage.setItem(KEY, r); } catch { /* storage blocked */ }
  }, []);

  // Per wallet+window, so flipping back to a window already loaded is instant.
  const cache = useRef(new Map<string, Result>());
  const [data, setData] = useState<Result | null>(null);

  useEffect(() => {
    const days = PNL_RANGES.find((r) => r.id === range)!.days;
    const key = `${wallet}:${days}`;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setData(cache.current.get(key) ?? null);
    const load = (n: number) =>
      fetch(`/api/pulse/wallet-pnl/${wallet}?days=${days}`, { cache: "no-store" })
        .then((r) => r.json())
        .then((j) => {
          if (!alive) return;
          const res: Result = {
            points: Array.isArray(j?.points) ? j.points : [],
            days: Array.isArray(j?.days) ? j.days : [],
            partial: !!j?.partial,
          };
          // Nothing yet but still building: keep the skeleton rather than "No trades".
          if (res.points.length || !res.partial) {
            cache.current.set(key, res);
            setData(res);
          }
          if (res.partial && n < 240) timer = setTimeout(() => load(n + 1), n < 3 ? 1500 : n < 40 ? 3000 : 6000);
        })
        .catch(() => { if (alive) setData((d) => d ?? { points: [], days: [], partial: false }); });
    load(0);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [wallet, range]);

  return { range, setRange, data };
}

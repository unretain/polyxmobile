"use client";

/** KOL buys per coin over the last 24h, polled while `enabled` and the tab is visible. */
import { useEffect, useState } from "react";

export interface KolBuy { wallet: string; name: string; avatar: string | null; at: number; sol: number }

const POLL_MS = 15_000;

export function useKolBuys(enabled: boolean): Record<string, KolBuy[]> {
  const [buys, setBuys] = useState<Record<string, KolBuy[]>>({});

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = () => {
      if (document.visibilityState === "hidden") return;
      fetch("/api/kols/buys", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => { if (alive && j?.buys && typeof j.buys === "object") setBuys(j.buys); })
        .catch(() => {});
    };
    load();
    const t = setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => { alive = false; clearInterval(t); document.removeEventListener("visibilitychange", load); };
  }, [enabled]);

  return enabled ? buys : {};
}

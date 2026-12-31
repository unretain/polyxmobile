"use client";

import { useEffect, useState } from "react";

export interface KolInfo { name: string; twitter: string | null; avatar: string | null }

// One fetch of the KOL board per page load, shared by every sheet that asks.
let cache: Map<string, KolInfo> | null = null;
let inflight: Promise<Map<string, KolInfo>> | null = null;

function load(): Promise<Map<string, KolInfo>> {
  if (cache) return Promise.resolve(cache);
  if (!inflight) {
    inflight = fetch("/api/kols")
      .then((r) => r.json())
      .then((j) => {
        const m = new Map<string, KolInfo>();
        for (const span of ["day", "week", "month"] as const) {
          for (const k of Array.isArray(j?.[span]) ? j[span] : []) {
            if (k?.wallet && !m.has(k.wallet)) m.set(k.wallet, { name: k.name, twitter: k.twitter ?? null, avatar: k.avatar ?? null });
          }
        }
        cache = m;
        return m;
      })
      .catch(() => { inflight = null; return new Map<string, KolInfo>(); });
  }
  return inflight;
}

/** Name, X and photo when this wallet is a known KOL; null otherwise (or until loaded). */
export function useKolInfo(wallet: string): KolInfo | null {
  const [info, setInfo] = useState<KolInfo | null>(() => cache?.get(wallet) ?? null);
  useEffect(() => {
    let alive = true;
    load().then((m) => { if (alive) setInfo(m.get(wallet) ?? null); });
    return () => { alive = false; };
  }, [wallet]);
  return info;
}

/** "@handle" from an X profile URL. */
export function xHandle(url: string | null): string | null {
  if (!url) return null;
  const h = url.replace(/\/+$/, "").split("/").pop();
  return h ? `@${h.replace(/^@/, "")}` : null;
}

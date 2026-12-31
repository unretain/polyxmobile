"use client";

import { useEffect, useState } from "react";

/** One tracked-wallet trade, kept on this device for the bell. */
export interface Notif {
  id: string;
  at: number;
  trader: string;
  type: "buy" | "sell";
  solAmount: number;
  symbol: string;
  mint: string;
}

const KEY = "polyx-notifs";
const SEEN_KEY = "polyx-notifs-seen";
const MAX = 50;
const EVENT = "polyx:notifs";

export function getNotifs(): Notif[] {
  if (typeof window === "undefined") return [];
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

export function pushNotif(n: Omit<Notif, "id" | "at">): void {
  if (typeof window === "undefined") return;
  const at = Date.now();
  const list = [{ ...n, at, id: `${at}-${Math.random().toString(36).slice(2, 8)}` }, ...getNotifs()].slice(0, MAX);
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch {}
  window.dispatchEvent(new Event(EVENT));
}

export function clearNotifs(): void {
  try { localStorage.removeItem(KEY); } catch {}
  window.dispatchEvent(new Event(EVENT));
}

function seenAt(): number {
  if (typeof window === "undefined") return 0;
  return Number(localStorage.getItem(SEEN_KEY) || 0);
}

export function markNotifsRead(): void {
  try { localStorage.setItem(SEEN_KEY, String(Date.now())); } catch {}
  window.dispatchEvent(new Event(EVENT));
}

/** The stored alerts plus how many arrived since the bell was last opened. */
export function useNotifs(): { list: Notif[]; unread: number } {
  const [state, setState] = useState<{ list: Notif[]; unread: number }>({ list: [], unread: 0 });
  useEffect(() => {
    const read = () => {
      const list = getNotifs();
      const seen = seenAt();
      setState({ list, unread: list.filter((n) => n.at > seen).length });
    };
    read();
    const onStorage = (e: StorageEvent) => { if (e.key === KEY || e.key === SEEN_KEY) read(); };
    window.addEventListener(EVENT, read);
    window.addEventListener("storage", onStorage);
    return () => { window.removeEventListener(EVENT, read); window.removeEventListener("storage", onStorage); };
  }, []);
  return state;
}

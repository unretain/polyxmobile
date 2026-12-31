"use client";

/**
 * The home balance, handed to the top bar once it scrolls up under it, so the
 * figure stays in view while the list scrolls.
 */
import { useSyncExternalStore } from "react";

let text: string | null = null;
const subs = new Set<() => void>();

export function setHeaderBalance(next: string | null) {
  if (next === text) return;
  text = next;
  subs.forEach((f) => f());
}

export function useHeaderBalance(): string | null {
  return useSyncExternalStore(
    (f) => { subs.add(f); return () => { subs.delete(f); }; },
    () => text,
    () => null
  );
}

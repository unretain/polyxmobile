import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface WatchMeta {
  symbol?: string;
  name?: string;
  logo?: string | null;
}

/**
 * Coins the user starred, newest first. Kept on this device only. The symbol, name
 * and logo are saved at star time: an older coin drops out of the live feed, and
 * the row should still say what it is.
 */
interface WatchlistState {
  mints: string[];
  meta: Record<string, WatchMeta>;
  toggle: (mint: string, meta?: WatchMeta) => void;
}

export const useWatchlistStore = create<WatchlistState>()(
  persist(
    (set) => ({
      mints: [],
      meta: {},
      toggle: (mint, meta) =>
        set((s) => {
          if (s.mints.includes(mint)) {
            const { [mint]: _gone, ...rest } = s.meta;
            return { mints: s.mints.filter((m) => m !== mint), meta: rest };
          }
          return {
            mints: [mint, ...s.mints].slice(0, 100),
            meta: meta ? { ...s.meta, [mint]: meta } : s.meta,
          };
        }),
    }),
    { name: "polyx-watchlist" }
  )
);

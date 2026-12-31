// Coins the user opened lately, newest first, on this device only. The Search page
// lists them under Recent; the token page records a visit once it knows the coin.

export type RecentSource = "pulse" | "major" | "dex";

export interface RecentCoin {
  mint: string;
  symbol: string;
  name: string;
  logo: string | null;
  source: RecentSource;
}

const KEY = "polyx-recent-coins";
const MAX = 10;

export function getRecentCoins(): RecentCoin[] {
  if (typeof window === "undefined") return [];
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(list) ? list.filter((c) => c && typeof c.mint === "string") : [];
  } catch {
    return [];
  }
}

export function recordRecentCoin(coin: RecentCoin): void {
  if (typeof window === "undefined" || !coin.mint || !coin.symbol) return;
  try {
    const next = [coin, ...getRecentCoins().filter((c) => c.mint !== coin.mint)].slice(0, MAX);
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {}
}

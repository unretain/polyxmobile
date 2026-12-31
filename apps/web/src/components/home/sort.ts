import type { PulseToken } from "@/stores/pulseStore";

/** Home list sort. `null` keeps each list's own order. */
export type SortKey = "mcap" | "volume" | "change" | "price" | "newest";

export const SORT_OPTIONS: { id: SortKey; label: string }[] = [
  { id: "mcap", label: "Market cap" },
  { id: "volume", label: "Volume" },
  { id: "change", label: "24h change" },
  { id: "price", label: "Price" },
  { id: "newest", label: "Newest" },
];

const tokenPrice = (t: PulseToken) => t.price || (t.marketCap || 0) / 1e9;

export function tokenSortValue(t: PulseToken, key: SortKey): number {
  switch (key) {
    case "mcap": return t.marketCap || 0;
    case "volume": return t.volume24h || 0;
    case "change": return t.priceChange24h ?? 0;
    case "price": return tokenPrice(t);
    case "newest": return t.createdAt || 0;
  }
}

/** Highest first; a copy, the input is left alone. */
export function sortTokens<T extends PulseToken>(list: T[], key: SortKey | null | undefined): T[] {
  if (!key) return list;
  return list.slice().sort((a, b) => tokenSortValue(b, key) - tokenSortValue(a, key));
}

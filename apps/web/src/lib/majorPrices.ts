// CoinGecko prices for the majors, one call per minute per server, the last good
// answer when CoinGecko has a bad minute. Server-only.
import { MAJORS } from "./majors";
import { cachedUpstream } from "./upstreamCache";

export type MajorPriceRow = { usd?: number; usd_24h_change?: number; usd_market_cap?: number; usd_24h_vol?: number };

export function majorPrices() {
  return cachedUpstream<Record<string, MajorPriceRow>>("majors", 60_000, async () => {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${MAJORS.map((m) => m.cg).join(",")}&vs_currencies=usd&include_24hr_change=true&include_market_cap=true&include_24hr_vol=true`,
      { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === "object" && Object.keys(json).length ? json : null;
  });
}

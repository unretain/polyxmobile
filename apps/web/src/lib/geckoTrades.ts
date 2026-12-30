/**
 * Trade history and token metadata for coins our pump.fun feed doesn't index
 * (Meteora, Raydium, Orca pools...). GeckoTerminal has the last ~300 trades of a
 * pool; Jupiter's token list has the icon and real decimals. Both are keyless, so
 * results are cached in memory to stay inside their rate limits.
 */

const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL = "So11111111111111111111111111111111111111112";

const cache = new Map<string, { at: number; value: unknown }>();
async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 2000) cache.delete(cache.keys().next().value as string);
  return value;
}

async function getJson(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

const DEX_NAMES: Record<string, string> = {
  "meteora-damm-v2": "Meteora",
  "meteora-damm": "Meteora",
  meteora: "Meteora",
  "meteora-dbc": "Meteora",
  raydium: "Raydium",
  "raydium-clmm": "Raydium",
  "raydium-cpmm": "Raydium",
  orca: "Orca",
  "pump-fun": "Pump.fun",
  pumpswap: "PumpSwap",
};

/** The coin's deepest pool on GeckoTerminal. */
async function topPool(mint: string): Promise<{ address: string; dex: string } | null> {
  return cached(`pool:${mint}`, 10 * 60_000, async () => {
    const j = await getJson(`${GT}/tokens/${mint}/pools?page=1`);
    const pools: any[] = j?.data || [];
    const best = pools.sort(
      (a, b) => Number(b?.attributes?.reserve_in_usd || 0) - Number(a?.attributes?.reserve_in_usd || 0)
    )[0];
    if (!best?.attributes?.address) return null;
    const dexId: string = best?.relationships?.dex?.data?.id || "";
    return { address: best.attributes.address, dex: DEX_NAMES[dexId] || dexId.split("-")[0] || "AMM" };
  });
}

export interface GeckoTrade {
  txHash: string;
  timestamp: number;
  type: "buy" | "sell";
  wallet: string;
  tokenAmount: string;
  tokenAmountUsd: number;
  otherAmount: string;
  otherSymbol: string;
  otherAmountUsd: number;
  priceUsd: number;
  totalValueUsd: number;
  exchangeName: string;
}

export async function geckoTrades(mint: string, limit: number): Promise<GeckoTrade[]> {
  const pool = await topPool(mint);
  if (!pool) return [];
  const rows: any[] = await cached(`trades:${pool.address}`, 15_000, async () => {
    const j = await getJson(`${GT}/pools/${pool.address}/trades`);
    return j?.data || [];
  });
  const sym = (addr: string) => (addr === USDC ? "USDC" : addr === WSOL ? "SOL" : "");
  return rows.slice(0, Math.max(1, Math.min(limit, 300))).map((row) => {
    const a = row.attributes || {};
    const isBuy = a.to_token_address === mint;
    const usd = Number(a.volume_in_usd) || 0;
    return {
      txHash: a.tx_hash,
      timestamp: Date.parse(a.block_timestamp),
      type: isBuy ? "buy" : "sell",
      wallet: a.tx_from_address || "",
      tokenAmount: String(isBuy ? a.to_token_amount : a.from_token_amount),
      tokenAmountUsd: usd,
      otherAmount: String(isBuy ? a.from_token_amount : a.to_token_amount),
      otherSymbol: sym(isBuy ? a.from_token_address : a.to_token_address),
      otherAmountUsd: usd,
      priceUsd: Number(isBuy ? a.price_to_in_usd : a.price_from_in_usd) || 0,
      totalValueUsd: usd,
      exchangeName: pool.dex,
    };
  });
}

export interface JupToken {
  name: string;
  symbol: string;
  icon: string | null;
  decimals: number;
}

/** Name, symbol, icon and decimals from Jupiter's token list. */
export async function jupToken(mint: string): Promise<JupToken | null> {
  return cached(`jup:${mint}`, 30 * 60_000, async () => {
    const j = await getJson(`https://lite-api.jup.ag/tokens/v2/search?query=${mint}`);
    const t = Array.isArray(j) ? j.find((x: any) => x?.id === mint) : null;
    if (!t) return null;
    return { name: t.name, symbol: t.symbol, icon: t.icon || null, decimals: Number(t.decimals) };
  });
}

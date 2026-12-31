/**
 * A coin no data source knows, read straight from the chain: the mint's supply and
 * decimals, its name/symbol/uri (Token-2022 metadata extension or the Metaplex
 * account), the uri's JSON for the image and socials, and a price from our feed's
 * candles or Jupiter. Server only.
 */

import { PublicKey } from "@solana/web3.js";
import { rpcCall } from "@/lib/rpcPool";
import { getMetadataPDA, parseMetaplexMetadata } from "@/lib/solana-data";
import { publicHost } from "@/lib/coinAbout";
import { feedFetch } from "@/lib/feed";

export interface OnchainToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  supply: number;
  logoUri?: string;
  description?: string;
  twitter?: string;
  telegram?: string;
  website?: string;
  price: number;
  priceChange24h: number;
  marketCap: number;
  volume24h: number;
  liquidity: number;
  onchain: true;
}

type Meta = Omit<OnchainToken, "price" | "priceChange24h" | "marketCap" | "volume24h" | "liquidity" | "onchain">;

const metaCache = new Map<string, { at: number; meta: Meta | null }>();
const priceCache = new Map<string, { at: number; price: number; change: number }>();
const META_TTL = 10 * 60_000;
const MISS_TTL = 30_000;
const PRICE_TTL = 10_000;

const clip = (s: unknown, n: number) => (typeof s === "string" ? s.replace(/\0/g, "").trim().slice(0, n) : "");

/** ipfs:// and ar:// links as https gateway URLs; anything else must be https. */
function httpsUrl(u: unknown): string | undefined {
  if (typeof u !== "string" || !u.trim()) return undefined;
  const s = u.trim();
  if (s.startsWith("ipfs://")) return `https://ipfs.io/ipfs/${s.slice(7).replace(/^ipfs\//, "")}`;
  if (s.startsWith("ar://")) return `https://arweave.net/${s.slice(5)}`;
  return /^https:\/\//i.test(s) ? s : undefined;
}

/** The metadata JSON at a coin's uri: public https hosts only, redirects checked, 64 KB cap. */
async function uriJson(uri: string): Promise<any | null> {
  const first = httpsUrl(uri);
  if (!first) return null;
  let url: URL;
  try { url = new URL(first); } catch { return null; }
  try {
    for (let hop = 0; hop < 3; hop++) {
      if (!publicHost(url)) return null;
      const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
      if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { url = new URL(r.headers.get("location")!, url); continue; }
      if (!r.ok) return null;
      const reader = r.body?.getReader();
      if (!reader) return null;
      let text = "";
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += dec.decode(value, { stream: true });
        if (text.length > 64_000) { reader.cancel().catch(() => {}); return null; }
      }
      return JSON.parse(text);
    }
  } catch {}
  return null;
}

async function readMeta(mint: string): Promise<Meta | null> {
  const acct: any = await rpcCall("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }], 8000);
  const info = acct?.value?.data?.parsed?.info;
  if (!info || acct?.value?.data?.parsed?.type !== "mint") return null;
  const decimals = Number(info.decimals) || 0;
  const supply = Number(info.supply) / 10 ** decimals;

  let name = "", symbol = "", uri = "";
  const ext = Array.isArray(info.extensions) ? info.extensions.find((e: any) => e?.extension === "tokenMetadata") : null;
  if (ext?.state) {
    name = clip(ext.state.name, 64); symbol = clip(ext.state.symbol, 16); uri = clip(ext.state.uri, 300);
  }
  if (!name && !symbol) {
    const pda = getMetadataPDA(new PublicKey(mint)).toBase58();
    const m: any = await rpcCall("getAccountInfo", [pda, { encoding: "base64", commitment: "confirmed" }], 8000).catch(() => null);
    const b64 = m?.value?.data?.[0];
    const parsed = b64 ? parseMetaplexMetadata(Buffer.from(b64, "base64")) : null;
    if (parsed) { name = clip(parsed.name, 64); symbol = clip(parsed.symbol, 16); uri = clip(parsed.uri, 300); }
  }

  const j = uri ? await uriJson(uri) : null;
  const ex = j?.extensions || {};
  return {
    address: mint,
    name: name || clip(j?.name, 64) || "Unknown",
    symbol: symbol || clip(j?.symbol, 16) || mint.slice(0, 4).toUpperCase(),
    decimals,
    supply: isFinite(supply) ? supply : 0,
    logoUri: httpsUrl(j?.image),
    description: clip(j?.description, 1000) || undefined,
    twitter: httpsUrl(j?.twitter || ex.twitter),
    telegram: httpsUrl(j?.telegram || ex.telegram),
    website: httpsUrl(j?.website || ex.website),
  };
}

async function readPrice(mint: string): Promise<{ price: number; change: number }> {
  const feed = await feedFetch(`/api/feed/ohlcv/${mint}?timeframe=1m&limit=1500`).catch(() => null);
  const bars: { timestamp: number; open?: number; close: number }[] = Array.isArray(feed?.data) ? feed.data : [];
  const last = bars[bars.length - 1];
  if (last && last.close > 0) {
    const dayAgo = Date.now() - 86_400_000;
    const base = bars.find((b) => b.timestamp >= dayAgo) ?? bars[0];
    const open = base.open || base.close;
    return { price: last.close, change: open > 0 ? (last.close / open - 1) * 100 : 0 };
  }
  try {
    const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${mint}`, { signal: AbortSignal.timeout(4000) });
    const row = r.ok ? (await r.json())?.[mint] : null;
    if (row?.usdPrice > 0) return { price: Number(row.usdPrice), change: Number(row.priceChange24h) || 0 };
  } catch {}
  return { price: 0, change: 0 };
}

/** The coin as read on chain, null if the address isn't a token mint. */
export async function onchainToken(mint: string): Promise<OnchainToken | null> {
  const now = Date.now();
  let hit = metaCache.get(mint);
  if (!hit || now - hit.at > (hit.meta ? META_TTL : MISS_TTL)) {
    const meta = await readMeta(mint).catch((e) => { console.warn(`[onchainToken] ${mint}:`, e?.message || e); return undefined; });
    if (meta === undefined) return null; // RPC failed: don't cache a miss
    hit = { at: now, meta };
    metaCache.set(mint, hit);
    if (metaCache.size > 2000) metaCache.delete(metaCache.keys().next().value as string);
  }
  if (!hit.meta) return null;

  let px = priceCache.get(mint);
  if (!px || now - px.at > PRICE_TTL) {
    const p = await readPrice(mint);
    px = { at: now, ...p };
    priceCache.set(mint, px);
    if (priceCache.size > 2000) priceCache.delete(priceCache.keys().next().value as string);
  }
  return {
    ...hit.meta,
    price: px.price,
    priceChange24h: px.change,
    marketCap: px.price * hit.meta.supply,
    volume24h: 0,
    liquidity: 0,
    onchain: true,
  };
}

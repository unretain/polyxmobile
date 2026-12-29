import type { DemoLaunch, DemoTrade } from "@/stores/demoStore";

/**
 * Demo-mode coins (App Review only). A coin launched in demo never touches the
 * chain or our feed: it lives in the demo store on this one device, and its price
 * comes from a pump-style constant-product curve driven by the demo trades on it.
 */
export const DEMO_SUPPLY = 1_000_000_000;
const V_SOL0 = 30;
const V_TOK0 = 1_073_000_000;
const GRAD_SOL = 85; // real SOL on the curve at graduation

export interface Curve {
  vSol: number;
  vTok: number;
}

export function curveFor(mint: string, trades: DemoTrade[], uptoTs = Infinity): Curve {
  let vSol = V_SOL0;
  let vTok = V_TOK0;
  for (const t of trades) {
    if (t.mint !== mint || t.ts > uptoTs) continue;
    if (t.side === "buy") { vSol += t.solAmount; vTok -= t.tokenAmount; }
    else { vSol -= t.solAmount; vTok += t.tokenAmount; }
  }
  return { vSol: Math.max(1e-9, vSol), vTok: Math.max(1, vTok) };
}

export const priceSol = (c: Curve) => c.vSol / c.vTok;
export const buyOut = (c: Curve, sol: number) => c.vTok - (c.vSol * c.vTok) / (c.vSol + sol);
export const sellOut = (c: Curve, tok: number) => c.vSol - (c.vSol * c.vTok) / (c.vTok + tok);
export const freshCurve = (): Curve => ({ vSol: V_SOL0, vTok: V_TOK0 });

/** The coin in the shape /api/pulse/token and /api/tokens answer with. */
export function demoTokenJson(l: DemoLaunch, trades: DemoTrade[]) {
  const c = curveFor(l.mint, trades);
  const p = priceSol(c);
  const mine = trades.filter((t) => t.mint === l.mint);
  const daySol = mine.filter((t) => t.ts > Date.now() - 86_400_000).reduce((a, t) => a + t.solAmount, 0);
  const first = curveFor(l.mint, trades, l.createdAt + 5_000);
  return {
    address: l.mint,
    symbol: l.symbol,
    name: l.name,
    logoUri: l.image || null,
    description: l.description || "",
    price: p * l.solUsd,
    priceSol: p,
    priceChange24h: ((p - priceSol(first)) / priceSol(first)) * 100,
    marketCap: p * DEMO_SUPPLY * l.solUsd,
    marketCapSol: p * DEMO_SUPPLY,
    migrationMc: (priceSol({ vSol: V_SOL0 + GRAD_SOL, vTok: (V_SOL0 * V_TOK0) / (V_SOL0 + GRAD_SOL) }) * DEMO_SUPPLY) * l.solUsd,
    liquidity: (c.vSol - V_SOL0) * l.solUsd,
    volume24h: daySol * l.solUsd,
    txCount: mine.length,
    buys: mine.filter((t) => t.side === "buy").length,
    sells: mine.filter((t) => t.side === "sell").length,
    feesPaidSol: 0,
    feesPrioritySol: 0,
    feesBribeSol: 0,
    feesPlatformSol: 0,
    createdAt: l.createdAt,
    source: "pump.fun",
    complete: false,
    progress: Math.min(100, Math.max(0, ((c.vSol - V_SOL0) / GRAD_SOL) * 100)),
    dev: l.dev,
    decimals: 6,
    twitter: l.twitter || undefined,
    telegram: l.telegram || undefined,
    website: l.website || undefined,
  };
}

const TF_SECONDS: Record<string, number> = {
  "1s": 1, "5s": 5, "15s": 15, "30s": 30,
  "1min": 60, "5min": 300, "15min": 900, "30min": 1800,
  "1m": 60, "5m": 300, "15m": 900,
  "1h": 3600, "4h": 14400, "12h": 43200, "1d": 86400, "1w": 604800, "1M": 2592000,
};

/** Candles (USD per token, unix seconds) from launch to now. */
export function demoCandles(l: DemoLaunch, trades: DemoTrade[], timeframe: string) {
  const step = TF_SECONDS[timeframe] || 60;
  const nowS = Math.floor(Date.now() / 1000);
  const startS = Math.max(Math.floor(l.createdAt / 1000 / step) * step, Math.floor(nowS / step) * step - 1500 * step);
  const mine = trades.filter((t) => t.mint === l.mint).sort((a, b) => a.ts - b.ts);
  const out: { timestamp: number; open: number; high: number; low: number; close: number; volume: number }[] = [];
  let last = priceSol(curveFor(l.mint, trades, startS * 1000 - 1)) * l.solUsd;
  if (startS * 1000 <= l.createdAt) last = priceSol(freshCurve()) * l.solUsd;
  let i = 0;
  while (i < mine.length && mine[i].ts < startS * 1000) i++;
  for (let b = startS; b <= nowS; b += step) {
    const open = last;
    let high = open, low = open, volume = 0;
    while (i < mine.length && mine[i].ts < (b + step) * 1000) {
      const px = priceSol(curveFor(l.mint, trades, mine[i].ts)) * l.solUsd;
      high = Math.max(high, px); low = Math.min(low, px);
      volume += mine[i].solAmount * l.solUsd;
      last = px;
      i++;
    }
    out.push({ timestamp: b, open, high, low, close: last, volume });
  }
  return out;
}

/** Recent trades in the /api/pulse/trades shape, newest first. */
export function demoTradeRows(l: DemoLaunch, trades: DemoTrade[]) {
  return trades
    .filter((t) => t.mint === l.mint)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 50)
    .map((t, n) => {
      const usd = t.solAmount * l.solUsd;
      return {
        txHash: `demo-${l.mint.slice(0, 8)}-${t.ts}-${n}`,
        timestamp: t.ts,
        type: t.side,
        wallet: l.dev,
        tokenAmount: String(t.tokenAmount),
        tokenAmountUsd: usd,
        tokenSymbol: l.symbol,
        otherAmount: String(t.solAmount),
        otherSymbol: "SOL",
        otherAmountUsd: usd,
        priceUsd: t.tokenAmount > 0 ? usd / t.tokenAmount : 0,
        totalValueUsd: usd,
        exchangeName: "pump.fun",
      };
    });
}

/** SOL in USD from our own majors endpoint (0 if it can't be had). */
export async function demoSolUsd(): Promise<number> {
  try {
    const r = await fetch("/api/majors");
    const rows: { symbol: string; price: number }[] = await r.json();
    return rows.find((x) => x.symbol === "SOL")?.price || 0;
  } catch {
    return 0;
  }
}

/** Shrink the picked image to a small data URL so it fits in localStorage. */
export async function shrinkImage(file: File, size = 160): Promise<string | undefined> {
  try {
    const url = URL.createObjectURL(file);
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    const s = Math.min(img.naturalWidth, img.naturalHeight);
    ctx.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, size, size);
    URL.revokeObjectURL(url);
    return canvas.toDataURL("image/jpeg", 0.85);
  } catch {
    return undefined;
  }
}

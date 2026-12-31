"use client";

/**
 * The wallet's USD value, its 24h move, and each holding, refreshed every 30s.
 *
 * The 24h change is the market move on what the wallet holds now (each holding at
 * today's price against its price 24h ago), the way wallet apps show it, so a
 * deposit or withdrawal doesn't read as profit or loss.
 */
import { useEffect, useState } from "react";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TOKENS = 20;
export const SOL_MINT = "So11111111111111111111111111111111111111112";
const SOL_LOGO = "/solana-logo.png";

interface Bal { sol: { uiBalance: number }; tokens: { mint: string; uiBalance: number }[] }
interface Bar { timestamp: number; open: number; close: number }

export interface Holding {
  mint: string;
  symbol: string;
  name: string;
  logo: string | null;
  amount: number;
  valueUsd: number;
  /** 24h price change in %, null when unknown. */
  changePct: number | null;
}

export interface WalletValue {
  usd: number;
  change: number;
  holdings: Holding[];
}

/** USD price 24h ago from hourly candles; the first open for a coin younger than that. */
async function price24hAgo(mint: string): Promise<number | null> {
  try {
    const r = await fetch(`/api/pulse/ohlcv/${mint}?timeframe=1h`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const bars: Bar[] = (await r.json())?.data || [];
    if (!bars.length) return null;
    const cutoff = Date.now() - DAY_MS;
    let at: Bar | null = null;
    for (const b of bars) if (b.timestamp <= cutoff) at = b;
    return at ? at.close : bars[0].open;
  } catch {
    return null;
  }
}

interface TokenInfo { symbol?: string; name?: string; logoUri?: string; price?: number; priceChange24h?: number | null; major?: boolean }

/** Coins nothing knows yet are asked about again on the next 30s refresh. */
const MISS_TTL_MS = 30 * 1000;
/** Lookups are shared across wallets and refreshes for a minute, in-flight ones included. */
const HIT_TTL_MS = 60 * 1000;
const misses = new Map<string, number>();
const hits = new Map<string, { at: number; info: Promise<TokenInfo> }>();

function tokenInfo(mint: string): Promise<TokenInfo> {
  const now = Date.now();
  const miss = misses.get(mint);
  if (miss !== undefined) {
    if (miss > now) return Promise.resolve({});
    misses.delete(mint);
  }
  const hit = hits.get(mint);
  if (hit && now - hit.at < HIT_TTL_MS) return hit.info;

  const info = (async (): Promise<TokenInfo> => {
    try {
      const r = await fetch(`/api/pulse/token/${mint}`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (r.ok) return await r.json();
      if (r.status !== 404) { hits.delete(mint); return {}; }
      // Older coins fall out of the 24h feed; the token api still knows them.
      const t = await fetch(`/api/tokens/${mint}`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
      const j = t?.ok ? await t.json().catch(() => null) : null;
      if (j?.symbol && Number(j.price) > 0) {
        return { symbol: j.symbol, name: j.name, logoUri: j.logoUri, price: Number(j.price), priceChange24h: j.priceChange24h ?? null };
      }
      misses.set(mint, Date.now() + MISS_TTL_MS);
      hits.delete(mint);
      return {};
    } catch {
      // Timeouts and network errors are retried on the next refresh.
      hits.delete(mint);
      return {};
    }
  })();
  hits.set(mint, { at: now, info });
  return info;
}

export function useWalletValue(address: string | null | undefined): WalletValue | null {
  const [view, setView] = useState<WalletValue | null>(null);

  useEffect(() => {
    if (!address) { setView(null); return; }
    let alive = true;
    let shown = false;
    const load = async () => {
      try {
        const [balRes, tickRes] = await Promise.all([
          fetch(`/api/trading/balance?address=${address}`, { cache: "no-store" }),
          fetch("/api/tickers"),
        ]);
        if (!balRes.ok) return;
        const bal: Bal = await balRes.json();
        const ticks: { symbol: string; price: number | null; change24h: number | null }[] = tickRes.ok ? await tickRes.json() : [];
        const sol = Array.isArray(ticks) ? ticks.find((t) => t.symbol === "SOL") : undefined;
        const solPrice = sol?.price || 0;
        const solPct = sol?.change24h || 0;

        const solAmt = bal.sol?.uiBalance || 0;
        const solUsd = solAmt * solPrice;
        // Value now vs 24h ago: now / (1 + pct) is what the same SOL was worth then.
        let usd = solUsd;
        let change = solPct > -100 ? solUsd - solUsd / (1 + solPct / 100) : 0;
        const holdings: Holding[] = [{
          mint: SOL_MINT, symbol: "SOL", name: "Solana", logo: SOL_LOGO,
          amount: solAmt, valueUsd: solUsd, changePct: sol?.change24h ?? null,
        }];

        // First load: show the SOL balance now; pricing every coin a KOL holds can
        // take a while, and the sheet sat on grey boxes until the slowest finished.
        if (!shown && alive) { shown = true; setView({ usd, change, holdings: [...holdings] }); }

        // The candles price every bar at TODAY's SOL rate, so a coin's USD price 24h
        // ago also has to come back through SOL's own move since then.
        const solThen = solPct > -100 ? 1 / (1 + solPct / 100) : 1;
        const held = (bal.tokens || []).filter((t) => t.uiBalance > 0).slice(0, MAX_TOKENS);
        const rows = await Promise.all(
          held.map(async (t) => {
            const info = await tokenInfo(t.mint);
            const now = Number(info.price) || 0;
            // Majors carry CoinGecko's own USD 24h change; pump coins need the candles.
            if (info.major) {
              const pct = typeof info.priceChange24h === "number" ? info.priceChange24h : null;
              return { t, info, now, thenUsd: pct != null && pct > -100 ? now / (1 + pct / 100) : null };
            }
            const then = await price24hAgo(t.mint);
            if (then && then > 0) return { t, info, now, thenUsd: then * solThen };
            // No candles (coins past the feed's window): the token api's own 24h move.
            const pct = typeof info.priceChange24h === "number" ? info.priceChange24h : null;
            return { t, info, now, thenUsd: pct != null && pct > -100 ? now / (1 + pct / 100) : null };
          })
        );
        for (const { t, info, now, thenUsd } of rows) {
          // No name and no price from anywhere: airdropped spam or a dead mint.
          if (!info.symbol && !(now > 0)) continue;
          const value = now > 0 ? t.uiBalance * now : 0;
          let pct: number | null = null;
          if (now > 0) {
            usd += value;
            if (thenUsd && thenUsd > 0) {
              change += t.uiBalance * (now - thenUsd);
              pct = (now / thenUsd - 1) * 100;
            }
          }
          holdings.push({
            mint: t.mint,
            symbol: info.symbol || t.mint.slice(0, 4),
            name: info.name || "",
            logo: info.logoUri || null,
            amount: t.uiBalance,
            valueUsd: value,
            changePct: pct,
          });
        }
        holdings.sort((a, b) => b.valueUsd - a.valueUsd);
        if (alive) setView({ usd, change, holdings });
      } catch {
        /* keep the last good figure */
      }
    };
    load();
    const id = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, [address]);

  return view;
}

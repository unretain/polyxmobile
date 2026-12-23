"use client";

/**
 * The wallet's USD balance and how much it moved in the last 24h, for the landing
 * header. The change is the market move on what the wallet holds now (each holding
 * valued at today's price against its price 24h ago), the way wallet apps show it,
 * so a deposit or withdrawal doesn't read as profit or loss.
 */
import { useEffect, useState } from "react";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TOKENS = 20;

interface Bal { sol: { uiBalance: number }; tokens: { mint: string; uiBalance: number }[] }
interface Bar { timestamp: number; open: number; close: number }

/** USD price 24h ago from hourly candles; the first open for a coin younger than that. */
async function price24hAgo(mint: string): Promise<number | null> {
  try {
    const r = await fetch(`/api/pulse/ohlcv/${mint}?timeframe=1h`, { cache: "no-store" });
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

async function tokenPriceUsd(mint: string): Promise<number> {
  try {
    const r = await fetch(`/api/pulse/token/${mint}`, { cache: "no-store" });
    if (!r.ok) return 0;
    const j = await r.json();
    return Number(j?.price) || 0;
  } catch {
    return 0;
  }
}

export function WalletBalance({ address, isDark }: { address: string; isDark: boolean }) {
  const [view, setView] = useState<{ usd: number; change: number } | null>(null);

  useEffect(() => {
    let alive = true;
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

        const solUsd = (bal.sol?.uiBalance || 0) * solPrice;
        // Value now vs 24h ago: now / (1 + pct) is what the same SOL was worth then.
        let usd = solUsd;
        let change = solPct > -100 ? solUsd - solUsd / (1 + solPct / 100) : 0;

        const held = (bal.tokens || []).filter((t) => t.uiBalance > 0).slice(0, MAX_TOKENS);
        const rows = await Promise.all(
          held.map(async (t) => {
            const [now, then] = await Promise.all([tokenPriceUsd(t.mint), price24hAgo(t.mint)]);
            return { amt: t.uiBalance, now, then };
          })
        );
        // The candles price every bar at TODAY's SOL rate, so a coin's USD price 24h
        // ago also has to come back through SOL's own move since then.
        const solThen = solPct > -100 ? 1 / (1 + solPct / 100) : 1;
        for (const r of rows) {
          if (!(r.now > 0)) continue;
          usd += r.amt * r.now;
          if (r.then && r.then > 0) change += r.amt * (r.now - r.then * solThen);
        }
        if (alive) setView({ usd, change });
      } catch {
        /* keep the last good figure */
      }
    };
    load();
    const id = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, [address]);

  if (!view) {
    return (
      <div>
        <div className={`h-7 w-28 rounded-md ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
        <div className={`mt-1.5 h-3.5 w-20 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
      </div>
    );
  }

  const base = view.usd - view.change;
  const pct = base > 0 ? (view.change / base) * 100 : 0;
  const up = view.change >= 0;
  const money = (n: number) =>
    `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return (
    <div className="min-w-0">
      <div className="text-2xl md:text-3xl font-bold tracking-tight tabular-nums truncate">{money(view.usd)}</div>
      <div className={`text-xs font-medium tabular-nums ${up ? "text-up" : "text-down"}`}>
        {up ? "+" : "-"}{money(view.change)} ({up ? "+" : "-"}{Math.abs(pct).toFixed(2)}%)
        <span className={`ml-1.5 ${isDark ? "text-white/40" : "text-black/40"}`}>24h</span>
      </div>
    </div>
  );
}

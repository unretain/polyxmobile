"use client";

/** Top wallets by realized profit on the coins our feed tracks. */
import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";

interface Trader {
  wallet: string;
  pnlSol: number;
  pnlUsd: number;
  trades: number;
  coins: number;
  wins: number;
}

type Window = "1h" | "24h";

const usd = (n: number) =>
  Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M`
  : Math.abs(n) >= 1e3 ? `$${(n / 1e3).toFixed(1)}K`
  : `$${n.toFixed(0)}`;

// A stable color per wallet, so the same trader is recognisable across refreshes.
const HUES = [18, 32, 160, 200, 260, 300, 340];
const hueOf = (w: string) => HUES[(w.charCodeAt(0) + w.charCodeAt(w.length - 1)) % HUES.length];

export function Leaderboard({ isDark, count = 10 }: { isDark: boolean; count?: number }) {
  const [win, setWin] = useState<Window>("24h");
  const [data, setData] = useState<Record<Window, Trader[] | undefined>>({ "1h": undefined, "24h": undefined });

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`/api/pulse/leaderboard?window=${win}`)
        .then((r) => r.json())
        .then((j) => { if (alive && Array.isArray(j?.traders)) setData((d) => ({ ...d, [win]: j.traders })); })
        .catch(() => { if (alive) setData((d) => ({ ...d, [win]: d[win] ?? [] })); });
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [win]);

  const rows = data[win];
  const muted = isDark ? "text-white/40" : "text-black/40";

  return (
    <div>
      <div className="px-1 mb-2 flex items-center justify-between">
        <span className={`text-[10px] font-semibold uppercase tracking-wider ${muted}`}>Leaderboard</span>
        <div className={`flex items-center p-0.5 rounded-lg border ${isDark ? "bg-white/5 border-white/10" : "bg-black/5 border-black/10"}`}>
          {(["1h", "24h"] as const).map((w) => (
            <button
              key={w}
              onClick={() => setWin(w)}
              className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors ${
                win === w ? "bg-[#D4785A]/15 text-[#D4785A]" : isDark ? "text-white/50 hover:text-white/80" : "text-black/50 hover:text-black/80"
              }`}
            >
              {w}
            </button>
          ))}
        </div>
      </div>

      <div className={`rounded-2xl border p-1.5 ${isDark ? "border-white/10 bg-white/[0.04]" : "border-black/10 bg-white"}`}>
        {!rows ? (
          Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 px-2.5 py-2.5">
              <div className={`h-7 w-7 rounded-full ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
              <div className={`h-3 flex-1 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
            </div>
          ))
        ) : rows.length === 0 ? (
          <div className={`py-6 text-center text-sm ${muted}`}>No trades yet</div>
        ) : (
          rows.slice(0, count).map((t) => (
            <a
              key={t.wallet}
              href={`https://solscan.io/account/${t.wallet}`}
              target="_blank"
              rel="noopener noreferrer"
              className={`group flex items-center gap-3 px-2.5 py-2 rounded-xl transition-colors ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}
            >
              <div
                className="h-7 w-7 shrink-0 rounded-full flex items-center justify-center text-[11px] font-bold text-white/90"
                style={{ backgroundColor: `hsl(${hueOf(t.wallet)} 35% 38%)` }}
              >
                {t.wallet.charAt(0)}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1 text-sm font-mono">
                  {t.wallet.slice(0, 4)}…{t.wallet.slice(-4)}
                  <ExternalLink className={`h-3 w-3 opacity-0 group-hover:opacity-100 transition-opacity ${muted}`} />
                </div>
                <div className={`text-[11px] tabular-nums ${muted}`}>
                  {t.coins} {t.coins === 1 ? "coin" : "coins"} · {Math.round((t.wins / Math.max(1, t.coins)) * 100)}% won
                </div>
              </div>
              <div className="text-right shrink-0">
                <div className={`text-sm font-mono font-medium tabular-nums ${t.pnlUsd >= 0 ? "text-up" : "text-down"}`}>
                  {t.pnlUsd >= 0 ? "+" : "-"}{usd(Math.abs(t.pnlUsd))}
                </div>
                <div className={`text-[11px] font-mono tabular-nums ${muted}`}>
                  {t.pnlSol >= 0 ? "+" : ""}{t.pnlSol.toFixed(1)} ◎
                </div>
              </div>
            </a>
          ))
        )}
      </div>
    </div>
  );
}

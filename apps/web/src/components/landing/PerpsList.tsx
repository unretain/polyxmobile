"use client";

/** Top Hyperliquid perps by volume; tapping one puts it on the perps chart. */
import { fmtPerpPrice, type PerpMarket } from "@/lib/hyperliquid";
import { feel } from "@/lib/feel";

export function PerpsList({ markets, selected, onSelect, isDark, count = 12 }: {
  markets: PerpMarket[] | null;
  selected: string;
  onSelect: (coin: string) => void;
  isDark: boolean;
  count?: number;
}) {
  const card = `rounded-2xl border p-1.5 ${isDark ? "border-white/10 bg-white/[0.04]" : "border-black/10 bg-white"}`;
  if (!markets) {
    return (
      <div className={card}>
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="px-2.5 py-2.5">
            <div className={`h-3.5 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className={card}>
      {markets.slice(0, count).map((m) => {
        const up = m.changePct >= 0;
        const active = m.coin === selected;
        return (
          <button
            key={m.coin}
            onClick={() => { feel("select"); onSelect(m.coin); }}
            className={`press w-full flex items-center gap-2 px-2.5 py-2 rounded-xl text-left transition-colors ${
              active ? (isDark ? "bg-white/[0.07]" : "bg-black/[0.05]") : isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"
            }`}
          >
            <span className={`flex-1 min-w-0 text-sm font-semibold ${active ? "text-[#D4785A]" : ""}`}>{m.coin}</span>
            <span className="text-sm font-mono tabular-nums">{fmtPerpPrice(m.markPx)}</span>
            <span className={`w-16 text-right text-xs font-mono tabular-nums ${up ? "text-up" : "text-down"}`}>
              {up ? "+" : ""}{m.changePct.toFixed(2)}%
            </span>
          </button>
        );
      })}
    </div>
  );
}

"use client";

import { PNL_RANGES, type PnlRange } from "@/lib/useWalletPnl";
import { feel } from "@/lib/feel";

/** 1D / 7D / 30D / All. The active one is solid orange; the rest are plain muted text. */
export function PnlRangeChips({ range, onChange, isDark, className = "" }: {
  range: PnlRange;
  onChange: (r: PnlRange) => void;
  isDark: boolean;
  className?: string;
}) {
  return (
    <div className={`flex items-center gap-0.5 ${className}`}>
      {PNL_RANGES.map((r) => {
        const on = r.id === range;
        return (
          <button
            key={r.id}
            onClick={() => { if (!on) { onChange(r.id); feel("tap"); } }}
            className={`rounded-full px-2.5 py-1 text-[11px] font-semibold tabular-nums transition-colors ${
              on ? "bg-[#D4785A] text-white" : isDark ? "text-white/40 hover:text-white/70" : "text-black/40 hover:text-black/70"
            }`}
          >
            {r.label}
          </button>
        );
      })}
    </div>
  );
}

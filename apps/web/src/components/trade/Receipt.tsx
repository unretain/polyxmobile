"use client";

import { Check, ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";

export type ReceiptRow = [label: string, value: string];

interface ReceiptProps {
  /** The coin's logo; the symbol's first letter shows while it loads or if it fails. */
  logo?: string;
  symbol: string;
  /** "Sent 250 SOL", "Swapped 1 SOL", "Bought 4.14M BONK"... */
  title: string;
  /** Only rows with real numbers. */
  rows: ReceiptRow[];
  explorerUrl?: string;
  onDone: () => void;
  isDark: boolean;
}

/** Shared success screen for Send, Swap, Buy and Sell. */
export function Receipt({ logo, symbol, title, rows, explorerUrl, onDone, isDark }: ReceiptProps) {
  const strong = isDark ? "text-white" : "text-gray-900";
  const muted = isDark ? "text-white/45" : "text-black/45";

  return (
    <div className="pt-4 pb-2 text-center">
      <style>{`
        @keyframes receipt-pop {
          0% { transform: scale(0.55); opacity: 0; }
          38% { transform: scale(1.1); opacity: 1; }
          52% { transform: scale(0.97) rotate(-7deg); }
          66% { transform: scale(1.02) rotate(6deg); }
          80% { transform: rotate(-3deg); }
          100% { transform: none; }
        }
        .receipt-pop { animation: receipt-pop 620ms cubic-bezier(0.3, 0.8, 0.4, 1) both; }
      `}</style>

      <div className="receipt-pop relative mx-auto h-[72px] w-[72px]">
        <span
          className={cn(
            "absolute inset-0 overflow-hidden rounded-full flex items-center justify-center text-2xl font-bold",
            isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"
          )}
        >
          {symbol.charAt(0)}
          {logo && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={logo} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
          )}
        </span>
        <span
          className={cn(
            "absolute -bottom-0.5 -right-0.5 h-6 w-6 rounded-full bg-[#D4785A] text-white flex items-center justify-center ring-[3px]",
            isDark ? "ring-[#111]" : "ring-white"
          )}
        >
          <Check className="h-3.5 w-3.5" strokeWidth={3.2} />
        </span>
      </div>

      <p className={cn("mt-5 text-[26px] leading-tight font-bold tracking-tight tabular-nums break-words", strong)}>{title}</p>

      {rows.length > 0 && (
        <div className={cn("mt-6 rounded-2xl px-4 py-1.5 text-left", isDark ? "bg-white/[0.05]" : "bg-black/[0.04]")}>
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-center justify-between gap-4 py-3">
              <span className={cn("shrink-0 text-[15px]", muted)}>{k}</span>
              <span className={cn("min-w-0 truncate text-[15px] font-semibold tabular-nums", strong)}>{v}</span>
            </div>
          ))}
        </div>
      )}

      {explorerUrl && (
        <a
          href={explorerUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={cn("press mt-5 inline-flex items-center gap-1.5 text-sm font-semibold", muted)}
        >
          View transaction
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      )}

      <button
        onClick={onDone}
        className={cn(
          "press mt-6 w-full py-4 rounded-full text-[15px] font-semibold",
          isDark ? "bg-white/[0.1] text-white" : "bg-black/[0.06] text-gray-900"
        )}
      >
        Done
      </button>
    </div>
  );
}

/** Token amounts: 4.14M, 12.5K, 0.0042. */
export const fmtTokens = (v: number) =>
  v >= 1e9 ? `${(v / 1e9).toFixed(2)}B`
  : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M`
  : v >= 1e3 ? `${(v / 1e3).toFixed(2)}K`
  : v.toFixed(v < 1 ? 4 : 2).replace(/\.?0+$/, "") || "0";

/** SOL amounts, more places the smaller they get. */
export const fmtSolAmt = (v: number) => {
  if (!(v > 0)) return "0";
  const dp = v >= 100 ? 2 : v >= 1 ? 4 : v >= 0.0001 ? 6 : 9;
  return v.toFixed(dp).replace(/\.?0+$/, "");
};

/** A per-coin price: cents above $1, three significant digits below. */
export const fmtPrice = (v: number) =>
  v >= 1
    ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : v.toLocaleString("en-US", { maximumSignificantDigits: 3 });

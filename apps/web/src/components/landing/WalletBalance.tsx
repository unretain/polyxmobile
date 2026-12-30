"use client";

/** The wallet's USD balance and how much it moved in the last 24h. */
import { useWalletValue, type WalletValue } from "@/lib/useWalletValue";

export const money = (n: number) =>
  `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function BalanceFigures({ view, isDark, size = "md" }: { view: WalletValue | null; isDark: boolean; size?: "md" | "lg" }) {
  const big = size === "lg" ? "text-3xl md:text-4xl" : "text-2xl md:text-3xl";
  if (!view) {
    return (
      <div>
        <div className={`${size === "lg" ? "h-9 w-36" : "h-7 w-28"} rounded-md ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
        <div className={`mt-1.5 h-3.5 w-20 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
      </div>
    );
  }

  const base = view.usd - view.change;
  const pct = base > 0 ? (view.change / base) * 100 : 0;
  const up = view.change >= 0;

  return (
    <div className="min-w-0">
      <div className={`${big} font-bold tracking-tight tabular-nums truncate`}>{view.usd >= 10_000 ? `$${Math.round(view.usd).toLocaleString("en-US")}` : money(view.usd)}</div>
      <div className={`text-xs font-medium tabular-nums truncate ${up ? "text-up" : "text-down"}`}>
        {up ? "+" : "-"}{money(view.change)} ({up ? "+" : "-"}{Math.abs(pct).toFixed(2)}%)
        <span className={`ml-1.5 ${isDark ? "text-white/40" : "text-black/40"}`}>24h</span>
      </div>
    </div>
  );
}

export function WalletBalance({ address, isDark }: { address: string; isDark: boolean }) {
  const view = useWalletValue(address);
  return <BalanceFigures view={view} isDark={isDark} />;
}

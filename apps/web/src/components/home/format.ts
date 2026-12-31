/** $1,234.56; whole dollars from $10K up. */
export function fmtUsd(n: number): string {
  const a = Math.abs(n);
  return a >= 10_000
    ? `$${Math.round(a).toLocaleString("en-US")}`
    : `$${a.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** USD price, ~4 significant digits for small ones: $0.0001165, $0.01671, $1.23. */
export function fmtPrice(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v <= 0) return "–";
  if (v >= 1000) return `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  const decimals = Math.min(12, Math.max(2, 3 - Math.floor(Math.log10(v))));
  return `$${v.toFixed(decimals).replace(/(\.\d*?[1-9])0+$/, "$1")}`;
}

/** +12.3%, compact once it runs into the thousands. */
export function fmtPct(v: number): string {
  const sign = v >= 0 ? "+" : "-";
  const a = Math.abs(v);
  if (a >= 100_000) return `${sign}${Math.round(a / 1000)}K%`;
  if (a >= 1000) return `${sign}${Math.round(a).toLocaleString("en-US")}%`;
  return `${sign}${a.toFixed(a >= 100 ? 0 : 1)}%`;
}

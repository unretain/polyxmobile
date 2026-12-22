/**
 * The total fee a trade on a Polyx coin pays. On the bonding curve that is only the
 * creator's cut; once the coin graduates to the Polyx pool, liquidity providers take
 * a fixed 30 bps on top (LP_FEE_BPS in the program's amm.rs). There is no protocol fee.
 */
export const POLYX_LP_FEE_BPS = 30;

export interface PolyxTax { creatorBps: number; lpBps: number; totalBps: number }

export function polyxTax(t: {
  launchpad?: string; creatorFeeBps?: number; complete?: boolean; destination?: string;
} | null | undefined): PolyxTax | null {
  if (!t || t.launchpad !== "polyx" || typeof t.creatorFeeBps !== "number") return null;
  const lpBps = t.complete || t.destination === "polyx" ? POLYX_LP_FEE_BPS : 0;
  return { creatorBps: t.creatorFeeBps, lpBps, totalBps: t.creatorFeeBps + lpBps };
}

/** 50 -> "0.5%", 80 -> "0.8%", 125 -> "1.25%". */
export function bpsPct(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

export function polyxTaxTitle(x: PolyxTax): string {
  return x.lpBps
    ? `Creator ${bpsPct(x.creatorBps)} + LP ${bpsPct(x.lpBps)}`
    : `Creator ${bpsPct(x.creatorBps)}`;
}

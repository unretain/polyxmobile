"use client";

/**
 * Avatars of the KOLs who bought a coin, newest first, and how long ago the latest bought.
 * Tapping one opens that KOL's wallet sheet (balance, PnL), same as the KOLs tab.
 */
import { useState } from "react";
import type { KolBuy } from "@/lib/useKolBuys";
import { KolSheet, type Kol, type KolSpans } from "@/components/landing/KolSheet";

const ago = (ts: number) => {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
};

type KolsData = { day: Kol[]; week: Kol[]; month: Kol[]; solPrice: number | null };
let kolsCache: Promise<KolsData | null> | null = null;
const loadKols = () =>
  (kolsCache ??= fetch("/api/kols")
    .then((r) => r.json())
    .then((j) => (Array.isArray(j?.day) ? (j as KolsData) : null))
    .catch(() => { kolsCache = null; return null; }));

export function KolBubbles({ buys, isDark, max = 3 }: { buys?: KolBuy[]; isDark: boolean; max?: number }) {
  const [open, setOpen] = useState<{ kol: Kol; spans: KolSpans; solPrice: number | null } | null>(null);
  if (!buys?.length) return null;
  const shown = buys.slice(0, max);

  const openKol = async (b: KolBuy) => {
    const base: Kol = { wallet: b.wallet, name: b.name, twitter: null, avatar: b.avatar, profitSol: 0, wins: 0, losses: 0 };
    setOpen({ kol: base, spans: {}, solPrice: null });
    const data = await loadKols();
    if (!data) return;
    const find = (l: Kol[]) => l.find((k) => k.wallet === b.wallet);
    const spans = { day: find(data.day), week: find(data.week), month: find(data.month) };
    const kol = spans.day || spans.week || spans.month;
    setOpen((o) => (o && o.kol.wallet === b.wallet ? { kol: kol ? { ...kol, avatar: kol.avatar || b.avatar } : base, spans, solPrice: data.solPrice } : o));
  };

  return (
    <span
      className="flex items-center gap-1.5 shrink-0"
      title={buys.map((b) => `${b.name} · ${b.sol.toFixed(2)} SOL · ${ago(b.at)}`).join("\n")}
    >
      <span className="flex -space-x-1.5 pl-[1.5px]">
        {shown.map((b) => (
          <button
            type="button"
            key={b.wallet}
            aria-label={b.name}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); openKol(b); }}
            className={`kol-pop relative h-5 w-5 shrink-0 overflow-hidden rounded-full ring-[1.5px] flex items-center justify-center text-[9px] font-bold touch-manipulation ${
              isDark ? "ring-[#141414] bg-white/15 text-white/60" : "ring-white bg-black/10 text-black/60"
            }`}
          >
            {b.name.charAt(0).toUpperCase()}
            {b.avatar && (
              <img
                src={b.avatar}
                alt=""
                className="absolute inset-0 h-full w-full object-cover"
                onError={(e) => { e.currentTarget.style.display = "none"; }}
              />
            )}
          </button>
        ))}
      </span>
      {buys.length > max && <span className="tabular-nums">+{buys.length - max}</span>}
      <span className="tabular-nums text-[#D4785A]">{ago(buys[0].at)}</span>
      {open && (
        // The sheet is portalled, but React still bubbles its clicks to the coin row.
        <span onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <KolSheet kol={open.kol} spans={open.spans} solPrice={open.solPrice} isDark={isDark} onClose={() => setOpen(null)} />
        </span>
      )}
    </span>
  );
}

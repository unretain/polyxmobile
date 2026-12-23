"use client";

/** Avatars of the KOLs who bought a coin, newest first, and how long ago the latest bought. */
import type { KolBuy } from "@/lib/useKolBuys";

const ago = (ts: number) => {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
};

export function KolBubbles({ buys, isDark, max = 3 }: { buys?: KolBuy[]; isDark: boolean; max?: number }) {
  if (!buys?.length) return null;
  const shown = buys.slice(0, max);
  return (
    <span
      className="flex items-center gap-1.5 shrink-0"
      title={buys.map((b) => `${b.name} · ${b.sol.toFixed(2)} SOL · ${ago(b.at)}`).join("\n")}
    >
      <span className="flex -space-x-1.5 pl-[1.5px]">
        {shown.map((b) => (
          <span
            key={b.wallet}
            className={`kol-pop relative h-5 w-5 shrink-0 overflow-hidden rounded-full ring-[1.5px] flex items-center justify-center text-[9px] font-bold ${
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
          </span>
        ))}
      </span>
      {buys.length > max && <span className="tabular-nums">+{buys.length - max}</span>}
      <span className="tabular-nums text-[#D4785A]">{ago(buys[0].at)}</span>
    </span>
  );
}

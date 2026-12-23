"use client";

/** KOL wallets ranked by realized profit (kolscan data), day / week / month. */
import { useEffect, useState } from "react";
import Image from "next/image";
import { KolSheet, Sol, fmtSol, type Kol } from "./KolSheet";

type Span = "day" | "week" | "month";
const SPANS: { id: Span; label: string }[] = [
  { id: "day", label: "1D" },
  { id: "week", label: "7D" },
  { id: "month", label: "30D" },
];

const usd = (n: number) =>
  n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`;

function XLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

export function KolList({ isDark, count = 15 }: { isDark: boolean; count?: number }) {
  const [span, setSpan] = useState<Span>("day");
  const [data, setData] = useState<{ day: Kol[]; week: Kol[]; month: Kol[]; solPrice: number | null } | null>(null);
  const [open, setOpen] = useState<Kol | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/kols")
        .then((r) => r.json())
        .then((j) => { if (alive && Array.isArray(j?.day)) setData(j); })
        .catch(() => {});
    load();
    const t = setInterval(load, 5 * 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const rows = data?.[span];
  const muted = isDark ? "text-white/40" : "text-black/40";

  return (
    <div>
      <div className="px-1 mb-2 flex items-center justify-between">
        <span className={`text-[10px] font-semibold uppercase tracking-wider ${muted}`}>KOLs</span>
        <div className={`flex items-center p-0.5 rounded-lg border ${isDark ? "bg-white/5 border-white/10" : "bg-black/5 border-black/10"}`}>
          {SPANS.map((s) => (
            <button
              key={s.id}
              onClick={() => setSpan(s.id)}
              className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors ${
                span === s.id ? "bg-[#D4785A]/15 text-[#D4785A]" : isDark ? "text-white/50 hover:text-white/80" : "text-black/50 hover:text-black/80"
              }`}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      <div className={`rounded-2xl border p-1.5 ${isDark ? "border-white/10 bg-white/[0.04]" : "border-black/10 bg-white"}`}>
        {!rows ? (
          Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 px-2.5 py-2.5">
              <div className={`h-8 w-8 rounded-full ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
              <div className={`h-3 flex-1 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
            </div>
          ))
        ) : (
          rows.slice(0, count).map((k) => {
            const up = k.profitSol >= 0;
            return (
              <div key={k.wallet} className={`flex items-center gap-3 px-2.5 py-2 rounded-xl transition-colors ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}>
                <button onClick={() => setOpen(k)} className="flex items-center gap-3 flex-1 min-w-0 text-left">
                  <div className={`relative h-8 w-8 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-xs font-bold ${isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"}`}>
                    {k.name.charAt(0).toUpperCase()}
                    {k.avatar && (
                      <Image src={k.avatar} alt="" fill className="object-cover" unoptimized onError={(e) => { e.currentTarget.style.display = "none"; }} />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold leading-tight break-words">{k.name}</div>
                    <div className="text-[11px] tabular-nums">
                      <span className="text-up">{k.wins}</span>
                      <span className={muted}>/</span>
                      <span className="text-down">{k.losses}</span>
                    </div>
                  </div>
                </button>
                {k.twitter && (
                  <a href={k.twitter} target="_blank" rel="noopener noreferrer" aria-label={`${k.name} on X`} className={`shrink-0 p-1 ${muted} hover:text-[#D4785A]`}>
                    <XLogo className="h-3.5 w-3.5" />
                  </a>
                )}
                <div className="text-right shrink-0 min-w-[84px]">
                  <div className={`flex items-center justify-end gap-1 text-sm font-mono font-medium tabular-nums ${up ? "text-up" : "text-down"}`}>
                    {up ? "+" : "-"}{fmtSol(k.profitSol)}
                    <Sol />
                  </div>
                  {data?.solPrice ? (
                    <div className={`text-[11px] font-mono tabular-nums ${muted}`}>{usd(Math.abs(k.profitSol) * data.solPrice)}</div>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>

      {open && data && (
        <KolSheet
          kol={open}
          spans={{
            day: data.day.find((x) => x.wallet === open.wallet),
            week: data.week.find((x) => x.wallet === open.wallet),
            month: data.month.find((x) => x.wallet === open.wallet),
          }}
          solPrice={data.solPrice}
          isDark={isDark}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

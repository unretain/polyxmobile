"use client";

/** A KOL's wallet: balance, holdings, kolscan profit, and PnL as a line or a calendar. */
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import Link from "next/link";
import { CalendarDays, ChartSpline, Check, ChevronLeft, ChevronRight, Copy, X } from "lucide-react";
import { useWalletValue } from "@/lib/useWalletValue";
import { BalanceFigures, money } from "./WalletBalance";
import { feel, haptic } from "@/lib/feel";
import { Sol } from "@/components/ui/Sol";
import { PnlLine, type PnlPoint } from "@/components/charts/PnlLine";

export { Sol };

export interface Kol {
  wallet: string;
  name: string;
  twitter: string | null;
  avatar: string | null;
  profitSol: number;
  wins: number;
  losses: number;
}

export interface KolSpans { day?: Kol; week?: Kol; month?: Kol }

interface PnlDay { day: string; pnlSol: number; buys: number; sells: number; volumeSol: number }

const WEEK = ["S", "M", "T", "W", "T", "F", "S"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const fmtSol = (n: number) => {
  const a = Math.abs(n);
  return a >= 1000 ? a.toLocaleString("en-US", { maximumFractionDigits: 0 }) : a >= 10 ? a.toFixed(1) : a.toFixed(2);
};

/** Signed SOL with the logo, e.g. +12.4 [sol]. */
export function SolDelta({ n, className = "", icon = "h-3 w-3" }: { n: number; className?: string; icon?: string }) {
  return (
    <span className={`inline-flex items-center gap-1 tabular-nums ${n >= 0 ? "text-up" : "text-down"} ${className}`}>
      {n >= 0 ? "+" : "-"}{fmtSol(n)}
      <Sol className={icon} />
    </span>
  );
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const label = (iso: string) => {
  const [, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}`;
};

function XLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

function PnlCalendar({ byDay, month, setMonth, selected, onSelect, isDark }: {
  byDay: Map<string, number>;
  month: Date;
  setMonth: (d: Date) => void;
  selected: string;
  onSelect: (d: string) => void;
  isDark: boolean;
}) {
  const y = month.getUTCFullYear();
  const m = month.getUTCMonth();
  const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
  const count = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const today = isoDay(new Date());
  const now = new Date();
  const atLatest = y === now.getUTCFullYear() && m === now.getUTCMonth();
  const muted = isDark ? "text-white/40" : "text-black/40";
  const nav = `p-1 rounded-md ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} disabled:opacity-30`;

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <button className={nav} onClick={() => setMonth(new Date(Date.UTC(y, m - 1, 1)))} aria-label="Previous month">
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span className="text-sm font-semibold">{MONTHS[m]} {y}</span>
        <button className={nav} disabled={atLatest} onClick={() => setMonth(new Date(Date.UTC(y, m + 1, 1)))} aria-label="Next month">
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
      <div className="grid grid-cols-7 gap-1">
        {WEEK.map((w, i) => (
          <div key={i} className={`text-center text-[10px] font-medium ${muted}`}>{w}</div>
        ))}
        {Array.from({ length: first }).map((_, i) => <div key={`e${i}`} />)}
        {Array.from({ length: count }).map((_, i) => {
          const iso = `${y}-${String(m + 1).padStart(2, "0")}-${String(i + 1).padStart(2, "0")}`;
          const pnl = byDay.get(iso);
          const future = iso > today;
          const on = iso === selected;
          const tone = pnl == null || pnl === 0
            ? isDark ? "bg-white/[0.03]" : "bg-black/[0.03]"
            : pnl > 0 ? "bg-up/15" : "bg-down/15";
          return (
            <button
              key={iso}
              disabled={future}
              onClick={() => onSelect(iso)}
              className={`aspect-square rounded-lg flex flex-col items-center justify-center gap-0.5 ${tone} ${on ? "ring-1 ring-[#D4785A]" : ""} ${future ? "opacity-30" : ""}`}
            >
              <span className={`text-[10px] leading-none ${muted}`}>{i + 1}</span>
              {pnl != null && pnl !== 0 && (
                <span className={`text-[9px] sm:text-[10px] font-mono font-semibold leading-none ${pnl > 0 ? "text-up" : "text-down"}`}>
                  {pnl > 0 ? "+" : "-"}{Math.abs(pnl) >= 100 ? Math.abs(pnl).toFixed(0) : Math.abs(pnl).toFixed(1)}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function KolSheet({ kol, spans, solPrice, isDark, onClose }: {
  kol: Kol;
  spans: KolSpans;
  solPrice: number | null;
  isDark: boolean;
  onClose: () => void;
}) {
  const view = useWalletValue(kol.wallet);
  const [pnl, setPnl] = useState<PnlDay[] | null>(null);
  const [points, setPoints] = useState<PnlPoint[]>([]);
  const [mode, setMode] = useState<"line" | "calendar">("line");
  const [scrub, setScrub] = useState<number | null>(null);
  const [selected, setSelected] = useState(() => isoDay(new Date()));
  const [month, setMonth] = useState(() => {
    const n = new Date();
    return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1));
  });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    setPnl(null);
    setPoints([]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The on-chain history builds newest-first on the server; while it's partial,
    // re-ask every few seconds and the chart extends back as days arrive.
    const load = (n: number) =>
      fetch(`/api/pulse/wallet-pnl/${kol.wallet}?days=90`, { cache: "no-store" })
        .then((r) => r.json())
        .then((j) => {
          if (!alive) return;
          const days = Array.isArray(j?.days) ? j.days : [];
          if (days.length || !j?.partial) setPnl(days);
          setPoints(Array.isArray(j?.points) ? j.points : []);
          if (j?.partial && n < 120) timer = setTimeout(() => load(n + 1), n < 3 ? 1500 : 3000);
        })
        .catch(() => { if (alive) setPnl((p) => p ?? []); });
    load(0);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [kol.wallet]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  const byDay = useMemo(() => new Map((pnl || []).map((d) => [d.day, d.pnlSol])), [pnl]);
  const hasLine = points.length >= 2;
  const at = hasLine ? points[scrub ?? points.length - 1] : null;
  // What the header reads: the scrubbed (else latest) point on the line, or the tapped calendar day.
  const sel = (pnl || []).find((d) => d.day === selected);
  const header = mode === "line"
    ? at ? `${label(isoDay(new Date(at.t)))} ${new Date(at.t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}` : label(isoDay(new Date()))
    : label(selected);
  const headline = mode === "line" ? at?.pnl ?? 0 : sel?.pnlSol || 0;

  const muted = isDark ? "text-white/40" : "text-black/40";
  const card = `rounded-2xl border ${isDark ? "border-white/10 bg-white/[0.03]" : "border-black/10 bg-black/[0.02]"}`;
  const toggle = (on: boolean) =>
    `p-1.5 rounded-md transition-colors ${on ? "bg-[#D4785A] text-white" : isDark ? "text-white/50 hover:text-white/80" : "text-black/50 hover:text-black/80"}`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(kol.wallet);
      setCopied(true);
      feel("success");
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard blocked */ }
  };

  const stats: { id: string; label: string; k?: Kol }[] = [
    { id: "day", label: "1D", k: spans.day },
    { id: "week", label: "7D", k: spans.week },
    { id: "month", label: "30D", k: spans.month },
  ];

  // Portaled to <body>: inside the page it sat under the footer's stacking layer.
  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-end sm:items-center justify-center sm:p-4">
      <div className={`absolute inset-0 backdrop-blur-sm ${isDark ? "bg-black/60" : "bg-black/40"}`} onClick={onClose} />
      <div className={`relative w-full sm:max-w-lg max-h-[92dvh] overflow-y-auto rounded-t-3xl sm:rounded-2xl border p-5 ${isDark ? "bg-[#111] border-white/10 text-white" : "bg-white border-black/10 text-black"}`}>
        <div className="flex items-start gap-3">
          <div className={`relative h-12 w-12 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-base font-bold ${isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"}`}>
            {kol.name.charAt(0).toUpperCase()}
            {kol.avatar && (
              <Image src={kol.avatar} alt="" fill className="object-cover" unoptimized onError={(e) => { e.currentTarget.style.display = "none"; }} />
            )}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold leading-tight break-words">{kol.name}</h2>
              {kol.twitter && (
                <a href={kol.twitter} target="_blank" rel="noopener noreferrer" aria-label={`${kol.name} on X`} className={`p-1 ${muted} hover:text-[#D4785A]`}>
                  <XLogo className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
            <button onClick={copy} className={`mt-0.5 inline-flex items-center gap-1 text-xs font-mono ${muted} hover:text-[#D4785A]`}>
              {kol.wallet.slice(0, 4)}…{kol.wallet.slice(-4)}
              {copied ? <Check className="h-3 w-3 text-up" /> : <Copy className="h-3 w-3" />}
            </button>
          </div>
          <button onClick={onClose} className={`p-1.5 -m-1.5 rounded-full ${isDark ? "hover:bg-white/10 text-white/60" : "hover:bg-black/10 text-black/50"}`}>
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-4">
          <BalanceFigures view={view} isDark={isDark} size="lg" />
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2">
          {stats.map((s) => (
            <div key={s.id} className={`${card} px-3 py-2.5`}>
              <div className={`text-[10px] font-semibold uppercase tracking-wider ${muted}`}>{s.label}</div>
              {s.k ? (
                <>
                  <SolDelta n={s.k.profitSol} className="mt-1 text-sm font-mono font-semibold" />
                  <div className="text-[11px] tabular-nums">
                    <span className="text-up">{s.k.wins}</span>
                    <span className={muted}>/</span>
                    <span className="text-down">{s.k.losses}</span>
                    {solPrice ? <span className={`ml-1.5 font-mono ${muted}`}>{money(Math.abs(s.k.profitSol) * solPrice)}</span> : null}
                  </div>
                </>
              ) : (
                <div className={`mt-1 text-sm font-mono ${muted}`}>—</div>
              )}
            </div>
          ))}
        </div>

        <div className={`mt-3 ${card} p-3`}>
          <div className="flex items-center justify-between mb-3">
            <div className="min-w-0">
              <div className={`text-[10px] font-semibold uppercase tracking-wider ${muted}`}>{header}</div>
              {pnl == null ? (
                <div className={`mt-1 h-4 w-20 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
              ) : (
                <div className="flex items-baseline gap-2">
                  <SolDelta n={headline} className="text-base font-mono font-semibold" icon="h-3.5 w-3.5" />
                  {mode === "calendar" && sel && <span className={`text-[11px] tabular-nums ${muted}`}>{sel.buys + sel.sells} txns</span>}
                </div>
              )}
            </div>
            <div className={`flex items-center p-0.5 rounded-lg border ${isDark ? "bg-white/5 border-white/10" : "bg-black/5 border-black/10"}`}>
              <button className={toggle(mode === "line")} onClick={() => { setMode("line"); feel("tap"); }} aria-label="Chart">
                <ChartSpline className="h-4 w-4" />
              </button>
              <button className={toggle(mode === "calendar")} onClick={() => { setMode("calendar"); setScrub(null); feel("tap"); }} aria-label="Calendar">
                <CalendarDays className="h-4 w-4" />
              </button>
            </div>
          </div>
          {mode === "line" ? (
            <>
              {hasLine ? (
                <>
                  <PnlLine points={points} onScrub={setScrub} isDark={isDark} />
                  <div className={`mt-1.5 flex justify-between text-[10px] tabular-nums ${muted}`}>
                    <span>{label(isoDay(new Date(points[0].t)))}</span>
                    <span>{label(isoDay(new Date(points[points.length - 1].t)))}</span>
                  </div>
                </>
              ) : (
                <div className={`h-36 flex items-center justify-center text-xs ${muted}`}>
                  {pnl == null ? "" : "No trades"}
                </div>
              )}
            </>
          ) : (
            <PnlCalendar byDay={byDay} month={month} setMonth={setMonth} selected={selected} onSelect={(d) => { setSelected(d); haptic("select"); }} isDark={isDark} />
          )}
        </div>

        {view && view.holdings.length > 0 && (
          <div className="mt-3">
            {view.holdings.filter((h) => h.valueUsd >= 1).slice(0, 8).map((h) => (
              <Link
                key={h.mint}
                href={`/token/${h.mint}`}
                onClick={onClose}
                className={`flex items-center gap-3 px-2 py-2 rounded-xl ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}
              >
                <div className={`relative h-8 w-8 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-xs font-bold ${isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"}`}>
                  {h.symbol.charAt(0)}
                  {h.logo && <img src={h.logo} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold break-words">{h.symbol}</div>
                  <div className={`text-[11px] font-mono tabular-nums ${muted}`}>
                    {h.amount >= 1e6 ? `${(h.amount / 1e6).toFixed(2)}M` : h.amount >= 1e3 ? `${(h.amount / 1e3).toFixed(1)}K` : h.amount.toFixed(2)}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-sm font-mono tabular-nums">{money(h.valueUsd)}</div>
                  {h.changePct != null && (
                    <div className={`text-[11px] font-mono tabular-nums ${h.changePct >= 0 ? "text-up" : "text-down"}`}>
                      {h.changePct >= 0 ? "+" : ""}{h.changePct.toFixed(1)}%
                    </div>
                  )}
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

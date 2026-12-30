"use client";

/**
 * Filters panel for the pulse lists. One tab per column, each with its own saved set,
 * so "New Pairs" can stay wide open while "Migrated" is narrowed to coins still doing
 * volume. Values persist in localStorage. Same design as polyx.trade's panel.
 */
import { useState } from "react";
import { X } from "lucide-react";
import {
  PulseFilter, PulseFilters, TabKey, Range,
  EMPTY_FILTER, DEFAULT_FILTERS, activeCount,
} from "@/lib/pulseFilters";

const ORANGE = "#D4785A";

const TABS: { key: TabKey; label: string }[] = [
  { key: "new", label: "New Pairs" },
  { key: "final", label: "Final Stretch" },
  { key: "migrated", label: "Migrated" },
];

const FIELDS: { key: keyof PulseFilter; label: string }[] = [
  { key: "marketCap", label: "Market cap ($)" },
  { key: "volume", label: "Volume ($)" },
  { key: "liquidity", label: "Liquidity ($)" },
  { key: "fees", label: "Fees paid (SOL)" },
  { key: "age", label: "Age (minutes)" },
  { key: "curve", label: "Bonding curve %" },
  { key: "txns", label: "Transactions" },
  { key: "buys", label: "Buys" },
  { key: "sells", label: "Sells" },
];

interface Props {
  filters: PulseFilters;
  onChange: (f: PulseFilters) => void;
  onClose: () => void;
  isDark: boolean;
}

export function FiltersPanel({ filters, onChange, onClose, isDark }: Props) {
  const [tab, setTab] = useState<TabKey>("new");
  // Edited locally and committed on Apply, so half-typed bounds don't thrash the lists.
  const [draft, setDraft] = useState<PulseFilters>(filters);
  const cur = draft[tab];

  const setField = (key: keyof PulseFilter, value: any) =>
    setDraft({ ...draft, [tab]: { ...cur, [key]: value } });

  const setBound = (key: keyof PulseFilter, bound: keyof Range, raw: string) => {
    const r = { ...(cur[key] as Range) };
    const n = raw === "" ? undefined : Number(raw);
    if (n === undefined || Number.isNaN(n)) delete r[bound];
    else r[bound] = n;
    setField(key, r);
  };

  const input = `w-full rounded-lg border px-3 py-2 text-sm outline-none ${
    isDark
      ? "border-white/10 bg-white/[0.04] text-white placeholder:text-white/30 focus:border-white/30"
      : "border-black/10 bg-black/[0.03] text-gray-900 placeholder:text-gray-400 focus:border-black/30"
  }`;
  const label = `mb-1.5 block text-xs ${isDark ? "text-white/45" : "text-gray-500"}`;
  const muted = isDark ? "text-white/45 hover:text-white" : "text-gray-500 hover:text-gray-900";

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[7vh]">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div
        className={`relative mx-4 flex max-h-[84vh] w-full max-w-2xl flex-col rounded-2xl border shadow-2xl ${
          isDark ? "border-white/10 bg-[#111] text-white" : "border-black/10 bg-white text-gray-900"
        }`}
      >
        <div className="flex items-center justify-between px-5 pb-3 pt-4">
          <h2 className="text-lg font-semibold">Filters</h2>
          <button onClick={onClose} aria-label="Close" className={`rounded-lg p-1.5 ${muted} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}>
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className={`mx-5 flex rounded-xl border p-1 ${isDark ? "border-white/10 bg-white/[0.03]" : "border-black/10 bg-black/[0.02]"}`}>
          {TABS.map((t) => {
            const n = activeCount(draft[t.key]);
            const on = tab === t.key;
            return (
              <button
                key={t.key}
                onClick={() => setTab(t.key)}
                className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-sm font-medium transition-colors ${
                  on ? "text-white" : isDark ? "text-white/50 hover:text-white" : "text-gray-500 hover:text-gray-900"
                }`}
                style={on ? { backgroundColor: ORANGE } : undefined}
              >
                {t.label}
                {n > 0 && <span className={`rounded-full px-1.5 text-[10px] tabular-nums ${on ? "bg-white/20" : isDark ? "bg-white/10" : "bg-black/10"}`}>{n}</span>}
              </button>
            );
          })}
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className={label}>Search keywords</span>
              <input value={cur.search} onChange={(e) => setField("search", e.target.value)} placeholder="cat, dog" className={input} />
            </label>
            <label className="block">
              <span className={label}>Exclude keywords</span>
              <input value={cur.exclude} onChange={(e) => setField("exclude", e.target.value)} placeholder="rug, test" className={input} />
            </label>
          </div>

          {/* Mayhem launches are a different kind of coin (2B supply), so they are
              opt-in rather than mixed into every list. KOL bubbles are on unless
              switched off. */}
          <div className="grid gap-2 sm:grid-cols-2">
            {([["socials", "Has a social"], ["mayhem", "Mayhem coins"], ["kols", "KOL bubbles"]] as const).map(([key, text]) => (
              <button
                key={key}
                type="button"
                onClick={() => setField(key, !cur[key])}
                className={`flex items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                  isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"
                }`}
              >
                <span className={`flex-1 text-sm font-medium ${isDark ? "text-white/80" : "text-black/80"}`}>{text}</span>
                <span
                  className="relative h-6 w-11 shrink-0 rounded-full transition-colors"
                  style={{ backgroundColor: cur[key] ? ORANGE : isDark ? "rgba(255,255,255,0.15)" : "rgba(0,0,0,0.15)" }}
                >
                  <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${cur[key] ? "left-[1.375rem]" : "left-0.5"}`} />
                </span>
              </button>
            ))}
          </div>

          <div className="grid gap-x-3 gap-y-3.5 sm:grid-cols-2">
            {FIELDS.map((f) => {
              const r = cur[f.key] as Range;
              return (
                <div key={String(f.key)}>
                  <span className={label}>{f.label}</span>
                  <div className="grid grid-cols-2 gap-2">
                    <input type="number" inputMode="decimal" value={r.min ?? ""} onChange={(e) => setBound(f.key, "min", e.target.value)} placeholder="Min" className={input} />
                    <input type="number" inputMode="decimal" value={r.max ?? ""} onChange={(e) => setBound(f.key, "max", e.target.value)} placeholder="Max" className={input} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className={`flex items-center justify-between border-t px-5 py-3.5 ${isDark ? "border-white/10" : "border-black/10"}`}>
          <div className={`flex gap-4 text-sm ${isDark ? "text-white/45" : "text-gray-500"}`}>
            <button onClick={() => setDraft({ ...draft, [tab]: { ...DEFAULT_FILTERS[tab] } })} className={muted}>Reset tab</button>
            <button onClick={() => setDraft({ new: { ...EMPTY_FILTER }, final: { ...EMPTY_FILTER }, migrated: { ...EMPTY_FILTER } })} className={muted}>Clear all</button>
          </div>
          <button
            onClick={() => { onChange(draft); onClose(); }}
            className={`h-10 rounded-xl px-5 text-sm font-semibold ${isDark ? "bg-white text-black hover:bg-white/90" : "bg-gray-900 text-white hover:bg-gray-800"}`}
          >
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}

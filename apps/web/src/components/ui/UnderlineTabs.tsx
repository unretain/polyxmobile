"use client";

import { useRef, type ReactNode } from "react";

/** Text tabs: the old 2px orange underline shrinks away, the tapped tab dips, and the line grows in under it. */
export function UnderlineTabs<T extends string>({ items, value, onChange, isDark, className = "" }: {
  items: { id: T; label: ReactNode; aria?: string }[];
  value: T;
  onChange: (id: T) => void;
  isDark: boolean;
  className?: string;
}) {
  // Only a tap plays the dip, not the first render.
  const tapped = useRef(false);

  return (
    <div className={`relative flex items-center gap-6 overflow-x-auto no-scrollbar px-1 ${className}`}>
      {items.map((t) => {
        const active = t.id === value;
        return (
          <button
            key={t.id}
            onClick={() => { if (!active) { tapped.current = true; onChange(t.id); } }}
            aria-label={t.aria}
            className={`relative shrink-0 h-10 flex items-center text-[15px] font-semibold transition-colors duration-300 ${
              active ? (isDark ? "text-white" : "text-black") : isDark ? "text-white/40 hover:text-white/70" : "text-black/40 hover:text-black/70"
            }`}
          >
            <span className={`flex items-center ${active && tapped.current ? "tab-dip" : ""}`}>{t.label}</span>
            <span aria-hidden className={`tab-line ${active ? "tab-line-on" : ""}`} />
          </button>
        );
      })}
    </div>
  );
}

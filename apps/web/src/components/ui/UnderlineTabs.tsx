"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

const EASE = "cubic-bezier(0.32,0.72,0,1)";

/** Text tabs with a 2px orange underline that slides to the active one. */
export function UnderlineTabs<T extends string>({ items, value, onChange, isDark, className = "" }: {
  items: { id: T; label: ReactNode; aria?: string }[];
  value: T;
  onChange: (id: T) => void;
  isDark: boolean;
  className?: string;
}) {
  const refs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({});
  const rowRef = useRef<HTMLDivElement>(null);
  const [bar, setBar] = useState<{ x: number; w: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const el = refs.current[value];
      if (el) setBar({ x: el.offsetLeft, w: el.offsetWidth });
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (rowRef.current) ro.observe(rowRef.current);
    return () => ro.disconnect();
  }, [value, items.length]);

  return (
    <div ref={rowRef} className={`relative flex items-center gap-6 overflow-x-auto no-scrollbar px-1 ${className}`}>
      {items.map((t) => {
        const active = t.id === value;
        return (
          <button
            key={t.id}
            ref={(el) => { refs.current[t.id] = el; }}
            onClick={() => { if (!active) onChange(t.id); }}
            aria-label={t.aria}
            className={`shrink-0 h-10 flex items-center text-[15px] font-semibold transition-colors duration-300 ${
              active ? (isDark ? "text-white" : "text-black") : isDark ? "text-white/40 hover:text-white/70" : "text-black/40 hover:text-black/70"
            }`}
          >
            {t.label}
          </button>
        );
      })}
      {bar && (
        <span
          aria-hidden
          className="absolute bottom-0 left-0 h-[2px] w-px rounded-full bg-[#D4785A] origin-left"
          style={{ transform: `translateX(${bar.x}px) scaleX(${bar.w})`, transition: `transform 320ms ${EASE}` }}
        />
      )}
    </div>
  );
}

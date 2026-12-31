"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Equal-width tabs over a hairline track, with a bar that slides to the active one.
 */
export function SlidingTabs<K extends string>({ tabs, active, onChange, isDark, className }: {
  tabs: { key: K; label: ReactNode }[];
  active: K;
  onChange: (k: K) => void;
  isDark: boolean;
  className?: string;
}) {
  const i = Math.max(0, tabs.findIndex((t) => t.key === active));
  return (
    <div className={cn("relative flex border-b", isDark ? "border-white/10" : "border-black/10", className)}>
      {tabs.map((t) => (
        <button
          key={t.key}
          onClick={() => onChange(t.key)}
          className={cn(
            "flex-1 py-3 text-sm font-semibold transition-colors duration-300",
            t.key === active ? (isDark ? "text-white" : "text-black") : isDark ? "text-white/40" : "text-black/40"
          )}
        >
          {t.label}
        </button>
      ))}
      <span
        aria-hidden
        className={cn("absolute -bottom-px left-0 h-[2px] rounded-full", isDark ? "bg-white" : "bg-black")}
        style={{
          width: `${100 / tabs.length}%`,
          transform: `translateX(${i * 100}%)`,
          transition: "transform 320ms cubic-bezier(0.32, 0.72, 0, 1)",
        }}
      />
    </div>
  );
}

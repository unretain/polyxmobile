"use client";

/** Candles drawn at the card's real pixel size, so they fill any shape of box. */
import { useEffect, useRef, useState } from "react";
import type { OHLCV } from "@/stores/pulseStore";

const UP = "#7FD39B";
const DOWN = "#EF8A80";

const label = (p: number) =>
  p >= 1000 ? p.toLocaleString("en-US", { maximumFractionDigits: 0 })
  : p >= 1 ? p.toLocaleString("en-US", { maximumFractionDigits: 3 })
  : p.toPrecision(4);

export function PerpsCandles({ data, isDark }: { data: OHLCV[] | null; isDark: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const grid = isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)";
  const text = isDark ? "rgba(255,255,255,0.35)" : "rgba(0,0,0,0.4)";

  let body: React.ReactNode = null;
  if (!data) {
    body = (
      <div className="h-full w-full flex items-center justify-center">
        <div className="h-4 w-4 animate-spin rounded-full border-2 border-[#D4785A]/30 border-t-[#D4785A]" />
      </div>
    );
  } else if (data.length && size.w > 0 && size.h > 0) {
    const right = 64; // price axis
    const top = 8, bottom = 8;
    const W = size.w - right, H = size.h - top - bottom;
    let lo = Infinity, hi = -Infinity;
    for (const c of data) { lo = Math.min(lo, c.low); hi = Math.max(hi, c.high); }
    const pad = (hi - lo) * 0.06 || hi * 0.01 || 1;
    lo -= pad; hi += pad;
    const y = (p: number) => top + (1 - (p - lo) / (hi - lo)) * H;
    const step = W / data.length;
    const cw = Math.max(1, Math.min(10, step * 0.7));
    const last = data[data.length - 1];
    const lastUp = last.close >= last.open;
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => lo + f * (hi - lo));

    body = (
      <svg width={size.w} height={size.h} className="block">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={0} x2={W} y1={y(t)} y2={y(t)} stroke={grid} strokeWidth={1} />
            {/* An axis label under the live price tag would be unreadable. */}
            {Math.abs(y(t) - y(last.close)) > 14 && (
              <text x={W + 8} y={y(t)} fill={text} fontSize={10} dominantBaseline="middle" className="font-mono">
                {label(t)}
              </text>
            )}
          </g>
        ))}
        {data.map((c, i) => {
          const x = i * step + step / 2;
          const up = c.close >= c.open;
          const color = up ? UP : DOWN;
          const yo = y(c.open), yc = y(c.close);
          return (
            <g key={c.timestamp}>
              <line x1={x} x2={x} y1={y(c.high)} y2={y(c.low)} stroke={color} strokeWidth={1} />
              <rect x={x - cw / 2} y={Math.min(yo, yc)} width={cw} height={Math.max(1, Math.abs(yc - yo))} fill={color} rx={1} />
            </g>
          );
        })}
        {/* Live price line and tag */}
        <line x1={0} x2={W} y1={y(last.close)} y2={y(last.close)} stroke={lastUp ? UP : DOWN} strokeWidth={1} strokeDasharray="3 3" opacity={0.6} />
        <rect x={W + 2} y={y(last.close) - 9} width={right - 4} height={18} rx={4} fill={lastUp ? UP : DOWN} />
        <text x={W + right / 2} y={y(last.close)} fill="#0a0a0a" fontSize={10} fontWeight={600} textAnchor="middle" dominantBaseline="middle" className="font-mono">
          {label(last.close)}
        </text>
      </svg>
    );
  }

  return <div ref={box} className="h-full w-full">{body}</div>;
}

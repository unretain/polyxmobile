"use client";

import { useEffect, useRef, useState } from "react";
import { haptic } from "@/lib/feel";
import type { PnlPoint } from "@/components/charts/PnlLine";

/**
 * The portfolio's cumulative PnL: a bare, full-width line (no card, axis or grid), with a
 * dashed zero line and a dot at the end. Press and hold, then drag to scrub (haptic on every
 * point passed); hover scrubs on desktop. With fewer than two points it draws the flat baseline.
 */
export function PnlChart({ points, onScrub, isDark, height = 180 }: {
  points: PnlPoint[];
  onScrub: (i: number | null) => void;
  isDark: boolean;
  height?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const [idx, setIdx] = useState<number | null>(null);
  const H = height;
  const PAD = 12;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const hasLine = points.length >= 2;
  const vals = points.map((p) => p.pnl);
  const t0 = points[0]?.t ?? 0;
  const tSpan = (points[points.length - 1]?.t ?? 0) - t0 || 1;
  const lo = Math.min(0, ...vals);
  const hi = Math.max(0, ...vals);
  const span = hi - lo || 1;
  const x = (i: number) => ((points[i].t - t0) / tSpan) * w;
  const y = (v: number) => PAD + (1 - (v - lo) / span) * (H - PAD * 2);
  const d = hasLine ? points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.pnl).toFixed(1)}`).join(" ") : "";
  const end = vals[vals.length - 1] ?? 0;
  const color = end >= 0 ? "#7FD39B" : "#EF8A80";
  const baseY = hasLine ? y(0) : H / 2;

  // Kept in refs so the listeners below are attached once.
  const live = useRef({ points, w, onScrub });
  live.current = { points, w, onScrub };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const HOLD_MS = 160;
    const SLOP_PX = 8;
    let engaged = false;
    let hold: ReturnType<typeof setTimeout> | null = null;
    let sx = 0, sy = 0, last = -1;

    const place = (clientX: number) => {
      const { points: pts, w: width, onScrub: cb } = live.current;
      if (pts.length < 2 || !width) return;
      const r = el.getBoundingClientRect();
      const first = pts[0].t;
      const target = first + Math.max(0, Math.min(1, (clientX - r.left) / width)) * ((pts[pts.length - 1].t - first) || 1);
      let a = 0, b = pts.length - 1;
      while (a < b) { const mid = (a + b) >> 1; if (pts[mid].t < target) a = mid + 1; else b = mid; }
      const i = a > 0 && target - pts[a - 1].t < pts[a].t - target ? a - 1 : a;
      if (i !== last) { last = i; haptic("select"); setIdx(i); cb(i); }
    };
    const clearHold = () => { if (hold) { clearTimeout(hold); hold = null; } };
    const release = () => {
      clearHold();
      if (engaged) { engaged = false; last = -1; setIdx(null); live.current.onScrub(null); }
    };
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) { release(); return; }
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      clearHold();
      hold = setTimeout(() => { hold = null; engaged = true; haptic("tap"); place(sx); }, HOLD_MS);
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      if (engaged) { e.preventDefault(); place(t.clientX); return; }
      if (hold && (Math.abs(t.clientX - sx) > SLOP_PX || Math.abs(t.clientY - sy) > SLOP_PX)) clearHold();
    };
    const hover = window.matchMedia?.("(hover: hover)").matches;
    const onMouse = (e: MouseEvent) => { engaged = true; place(e.clientX); };

    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", release);
    el.addEventListener("touchcancel", release);
    if (hover) { el.addEventListener("mousemove", onMouse); el.addEventListener("mouseleave", release); }
    return () => {
      clearHold();
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", release);
      el.removeEventListener("touchcancel", release);
      el.removeEventListener("mousemove", onMouse);
      el.removeEventListener("mouseleave", release);
    };
  }, []);

  const at = hasLine && idx != null ? points[idx] : null;
  const faint = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)";
  return (
    <div
      ref={ref}
      className="relative select-none"
      style={{ height: H, WebkitTouchCallout: "none" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {w > 0 && (
        <svg width={w} height={H} className="absolute inset-0 overflow-visible">
          <line x1={0} x2={w} y1={baseY} y2={baseY} stroke={faint} strokeDasharray="3 4" />
          {hasLine && <path d={d} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />}
          {at && idx != null && (
            <>
              <line x1={x(idx)} x2={x(idx)} y1={0} y2={H} stroke={isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)"} />
              <circle cx={x(idx)} cy={y(at.pnl)} r={5} fill={color} stroke={isDark ? "#000" : "#fff"} strokeWidth={2} />
            </>
          )}
          {hasLine && !at && <circle cx={x(points.length - 1)} cy={y(end)} r={3.5} fill={color} />}
        </svg>
      )}
    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import { haptic } from "@/lib/feel";

export interface PnlPoint { t: number; pnl: number }

/**
 * Running realized PnL as one clean line, a point after every sell, placed by time.
 * Press and hold, then drag: a dot rides the line with a light haptic on every point
 * it passes, the same feel as the token chart's line mode. Hovering scrubs on desktop.
 */
export function PnlLine({ points, onScrub, isDark }: {
  points: PnlPoint[];
  onScrub: (i: number | null) => void;
  isDark: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const [idx, setIdx] = useState<number | null>(null);
  const H = 144;
  const PAD = 10;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const vals = points.map((p) => p.pnl);
  const t0 = points[0]?.t ?? 0;
  const tSpan = (points[points.length - 1]?.t ?? 0) - t0 || 1;
  const lo = Math.min(0, ...vals);
  const hi = Math.max(0, ...vals);
  const span = hi - lo || 1;
  const x = (i: number) => (points.length < 2 ? w / 2 : ((points[i].t - t0) / tSpan) * w);
  const y = (v: number) => PAD + (1 - (v - lo) / span) * (H - PAD * 2);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.pnl).toFixed(1)}`).join(" ");
  const end = vals[vals.length - 1] ?? 0;
  const color = end >= 0 ? "#7FD39B" : "#EF8A80";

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
      if (!pts.length || !width) return;
      const r = el.getBoundingClientRect();
      // Nearest point in time to the finger.
      const first = pts[0].t;
      const target = first + Math.max(0, Math.min(1, (clientX - r.left) / width)) * ((pts[pts.length - 1].t - first) || 1);
      let lo = 0, hi = pts.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid].t < target) lo = mid + 1; else hi = mid; }
      const i = lo > 0 && target - pts[lo - 1].t < pts[lo].t - target ? lo - 1 : lo;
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

  const at = idx != null ? points[idx] : null;
  return (
    <div
      ref={ref}
      className="relative select-none"
      style={{ height: H, WebkitTouchCallout: "none" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {w > 0 && (
        <svg width={w} height={H} className="absolute inset-0 overflow-visible">
          <line x1={0} x2={w} y1={y(0)} y2={y(0)} stroke={isDark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.10)"} strokeDasharray="3 4" />
          <path d={d} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {at && idx != null && (
            <>
              <line x1={x(idx)} x2={x(idx)} y1={0} y2={H} stroke={isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)"} />
              <circle cx={x(idx)} cy={y(at.pnl)} r={6} fill="#D4785A" stroke={isDark ? "#111" : "#fff"} strokeWidth={2} />
            </>
          )}
          {!at && points.length > 0 && (
            <circle cx={x(points.length - 1)} cy={y(end)} r={3.5} fill={color} />
          )}
        </svg>
      )}
    </div>
  );
}

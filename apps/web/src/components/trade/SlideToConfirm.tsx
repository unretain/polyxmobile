"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, Loader2 } from "lucide-react";
import { haptic } from "@/lib/feel";
import { cn } from "@/lib/utils";

const THRESHOLD = 0.85;
// Light ticks as the thumb passes a third and two thirds of the way.
const DETENTS = [1 / 3, 2 / 3];
const PAD = 4; // track padding around the thumb, px
const THUMB = 56; // px

interface SlideToConfirmProps {
  label: string;
  onConfirm: () => void;
  disabled?: boolean;
  /** Pins the thumb at the end with a spinner while the trade is in flight. */
  pending?: boolean;
  isDark: boolean;
  /** Bump it after a failure: the track shakes side to side. */
  shake?: number;
}

/** Full-width track with a round thumb; drag it past ~85% to confirm, let go early and it springs back. */
export function SlideToConfirm({ label, onConfirm, disabled, pending, isDark, shake = 0 }: SlideToConfirmProps) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ startX: number; startPos: number; on: boolean; armed: boolean; detent: number }>({ startX: 0, startPos: 0, on: false, armed: false, detent: 0 });
  const [shaking, setShaking] = useState(false);

  // A failure shakes the track (restarted cleanly if two land in a row).
  useEffect(() => {
    if (!shake) return;
    // A failure caught before anything was sent (a missing field) never sets pending:
    // spring the thumb back here too, or it sits at the end.
    setPos(0);
    setShaking(false);
    const r = requestAnimationFrame(() => setShaking(true));
    const t = setTimeout(() => setShaking(false), 380);
    return () => { cancelAnimationFrame(r); clearTimeout(t); };
  }, [shake]);
  const [pos, setPosState] = useState(0);
  const posRef = useRef(0);
  const setPos = (x: number) => { posRef.current = x; setPosState(x); };
  const [dragging, setDragging] = useState(false);

  const maxX = () => Math.max(0, (track.current?.clientWidth ?? 0) - THUMB - PAD * 2);

  // Pending pins the thumb at the end; when it clears (error, or a new trade), spring back.
  useEffect(() => {
    if (pending) setPos(maxX());
    else if (!dragging) setPos(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  const locked = disabled || pending;

  const onPointerDown = (e: React.PointerEvent) => {
    if (locked) return;
    e.preventDefault();
    drag.current = { startX: e.clientX, startPos: posRef.current, on: true, armed: false, detent: 0 };
    setDragging(true);
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    haptic("tap");
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current.on) return;
    const m = maxX();
    const x = Math.min(m, Math.max(0, drag.current.startPos + e.clientX - drag.current.startX));
    setPos(x);
    const p = m > 0 ? x / m : 0;
    // Bump, bump: a light tick per detent passed going forward; sliding back re-arms them.
    const detent = DETENTS.filter((d) => p >= d).length;
    if (detent > drag.current.detent) haptic("tap");
    drag.current.detent = detent;
    // Then a firmer one where letting go confirms.
    const armed = p >= THRESHOLD;
    if (armed !== drag.current.armed) {
      drag.current.armed = armed;
      if (armed) haptic("press");
    }
  };
  const release = (commit: boolean) => {
    if (!drag.current.on) return;
    drag.current.on = false;
    setDragging(false);
    const m = maxX();
    if (commit && m > 0 && posRef.current / m >= THRESHOLD) {
      setPos(m);
      onConfirm();
    } else {
      setPos(0);
    }
  };

  const m = maxX();
  const progress = m > 0 ? pos / m : 0;

  return (
    <div
      ref={track}
      className={cn(
        "relative h-16 w-full select-none rounded-full",
        isDark ? "bg-white/[0.07]" : "bg-black/[0.06]",
        disabled && !pending && "opacity-50",
        shaking && "amount-shake"
      )}
      style={{ padding: PAD }}
    >
      <span
        className={cn(
          "pointer-events-none absolute inset-0 flex items-center justify-center pl-12 text-[15px] font-semibold",
          isDark ? "text-white/60" : "text-black/55"
        )}
        style={{ opacity: pending ? 0 : Math.max(0, 1 - progress * 1.6) }}
      >
        {label}
      </span>
      <button
        type="button"
        aria-label={label}
        disabled={locked}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => release(true)}
        onPointerCancel={() => release(false)}
        // Keyboards and switch control: Enter / Space confirms without the drag.
        onKeyDown={(e) => {
          if (locked || (e.key !== "Enter" && e.key !== " ")) return;
          e.preventDefault();
          setPos(maxX());
          haptic("press");
          onConfirm();
        }}
        className={cn(
          "relative z-10 flex items-center justify-center rounded-full touch-none",
          disabled && !pending
            ? isDark ? "bg-white/15 text-white/50" : "bg-black/15 text-black/40"
            : "bg-[#D4785A] text-white"
        )}
        style={{
          width: THUMB,
          height: THUMB,
          transform: `translateX(${pos}px)`,
          transition: dragging ? "none" : "transform 420ms cubic-bezier(0.32, 1.25, 0.5, 1)",
        }}
      >
        {pending ? <Loader2 className="h-6 w-6 animate-spin" /> : <ArrowRight className="h-6 w-6" strokeWidth={2.4} />}
      </button>
    </div>
  );
}

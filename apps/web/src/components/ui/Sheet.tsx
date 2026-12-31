"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { useThemeStore } from "@/stores/themeStore";
import { cn } from "@/lib/utils";

const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const DURATION = 420;
const DRAG_CLOSE = 110;

interface SheetProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children: ReactNode;
  headerRight?: ReactNode;
  /** Shows a back chevron in place of the close chevron. */
  onBack?: () => void;
  /** Classes for the scrolling body. */
  className?: string;
  /** Stacking order, for a sheet opened over another sheet. */
  zIndex?: number;
}

/**
 * Bottom sheet with the buy widget's motion: slides up, slides back down on close
 * (stays mounted until it's off screen), backdrop fades, drag the header down to close.
 */
export function Sheet({ open, onClose, title, children, headerRight, onBack, className, zIndex = 130 }: SheetProps) {
  const { isDark } = useThemeStore();
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ y: number; on: boolean }>({ y: 0, on: false });

  useEffect(() => {
    if (open) {
      setMounted(true);
      // Two frames: the off-screen position has to paint before the slide starts.
      let r2 = 0;
      const r1 = requestAnimationFrame(() => { r2 = requestAnimationFrame(() => setShown(true)); });
      return () => { cancelAnimationFrame(r1); cancelAnimationFrame(r2); };
    }
    setShown(false);
    const t = setTimeout(() => { setMounted(false); setDragY(0); }, DURATION);
    return () => clearTimeout(t);
  }, [open]);

  if (!mounted || typeof document === "undefined") return null;

  const dragHandlers = {
    onPointerDown: (e: React.PointerEvent) => {
      if ((e.target as HTMLElement).closest("button, a, input")) return;
      drag.current = { y: e.clientY, on: true };
      setDragging(true);
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (drag.current.on) setDragY(Math.max(0, e.clientY - drag.current.y));
    },
    onPointerUp: () => {
      if (!drag.current.on) return;
      drag.current.on = false;
      setDragging(false);
      if (dragY > DRAG_CLOSE) onClose();
      else setDragY(0);
    },
    onPointerCancel: () => { drag.current.on = false; setDragging(false); setDragY(0); },
  };

  const bg = isDark ? "bg-[#111]" : "bg-white";
  const iconBtn = `p-1.5 -ml-1.5 rounded-full transition-colors ${isDark ? "hover:bg-white/10 text-white/70" : "hover:bg-black/10 text-gray-600"}`;

  return createPortal(
    <div className="fixed inset-0 flex items-end justify-center" style={{ zIndex }}>
      <div
        className={`absolute inset-0 backdrop-blur-sm transition-opacity duration-300 ${isDark ? "bg-black/60" : "bg-black/40"} ${shown ? "opacity-100" : "opacity-0"}`}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          "relative w-full sm:max-w-md max-h-[94dvh] flex flex-col rounded-t-[28px] border-t shadow-2xl",
          isDark ? "bg-[#111] border-white/10 text-white" : "bg-white border-gray-200 text-gray-900"
        )}
        style={{
          transform: shown ? `translateY(${dragY}px)` : "translateY(100%)",
          transition: dragging ? "none" : `transform ${DURATION}ms ${EASE}`,
          paddingBottom: "var(--sab)",
        }}
      >
        <div {...dragHandlers} className={cn("shrink-0 relative flex items-center justify-between px-4 pt-5 pb-3 touch-none rounded-t-[28px]", bg)}>
          <span aria-hidden className={`absolute left-1/2 top-2 -translate-x-1/2 h-1 w-10 rounded-full ${isDark ? "bg-white/20" : "bg-black/15"}`} />
          <div className="w-16 flex">
            <button onClick={onBack || onClose} aria-label={onBack ? "Back" : "Close"} className={iconBtn}>
              <ChevronDown className={`h-5 w-5 transition-transform ${onBack ? "rotate-90" : ""}`} />
            </button>
          </div>
          <h2 className="flex-1 min-w-0 truncate text-center text-sm font-semibold">{title}</h2>
          <div className="w-16 flex justify-end">{headerRight}</div>
        </div>
        <div className={cn("flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pb-4", className)}>{children}</div>
      </div>
    </div>,
    document.body
  );
}

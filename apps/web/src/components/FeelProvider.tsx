"use client";

import { useEffect } from "react";
import { feel, maybeAskForReview, noteAppOpen, unlockAudio } from "@/lib/feel";

// Every button and link answers a touch with a light tick and a soft click.
// One delegated listener instead of touching every component; opt a control
// out with data-feel="none", or give it a stronger one with data-feel="press".
const INTERACTIVE = 'button, a[href], [role="button"], [role="tab"], select, input[type="checkbox"], input[type="radio"]';

export function FeelProvider() {
  useEffect(() => {
    noteAppOpen();
    const ask = setTimeout(() => maybeAskForReview(), 20_000);

    const onDown = (e: PointerEvent) => {
      unlockAudio();
      const el = (e.target as Element | null)?.closest?.(INTERACTIVE) as HTMLElement | null;
      if (!el || el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") return;
      const kind = el.dataset.feel;
      if (kind === "none") return;
      feel(kind === "press" ? "press" : "tap");
    };
    document.addEventListener("pointerdown", onDown, { capture: true, passive: true });
    return () => {
      clearTimeout(ask);
      document.removeEventListener("pointerdown", onDown, { capture: true });
    };
  }, []);

  return null;
}

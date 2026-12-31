"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { House, Search, Activity, Rocket, ChartPie, Wallet } from "lucide-react";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { haptic } from "@/lib/feel";

const TABS = [
  { href: "/", label: "Home", Icon: House },
  { href: "/search", label: "Search", Icon: Search },
  { href: "/pulse", label: "Pulse", Icon: Activity },
  { href: "/launch", label: "Launch", Icon: Rocket },
  { href: "/portfolio", label: "Portfolio", Icon: ChartPie },
  { href: "/wallet", label: "Wallet", Icon: Wallet },
];

/**
 * Where the capsule last sat. Pages mount their own bar, so a fresh bar starts at the
 * old tab and slides to the new one instead of appearing there.
 */
let lastIndex = -1;

/** Space a scrolling page leaves at the bottom so its last row clears the bar. */
export const TAB_BAR_SPACE = "calc(var(--sab) + 6.5rem)";

/** Floating glass tab bar, the app's navigation once a wallet exists. */
export function TabBar() {
  const pathname = usePathname();
  const { isDark } = useThemeStore();
  const wallet = useMobileWalletStore((s) => s.wallet);
  // Coin pages are full screen: their Sell / Buy bar takes the bottom instead.
  const hidden = !wallet || pathname.startsWith("/token/");
  // Lists that run under the bar pad their end by this, so the last row can scroll clear of it.
  useEffect(() => {
    if (hidden) return;
    document.documentElement.style.setProperty("--tabbar", "calc(var(--sab) + 84px)");
    return () => { document.documentElement.style.removeProperty("--tabbar"); };
  }, [hidden]);
  const active = TABS.findIndex((t) =>
    t.href === "/" ? pathname === "/" : pathname === t.href || pathname.startsWith(t.href + "/")
  );
  const [shown, setShown] = useState(() => (lastIndex >= 0 ? lastIndex : active));
  useEffect(() => {
    if (active < 0) { setShown(-1); return; }
    lastIndex = active;
    // Two frames: the old position paints first, so the move is a transition.
    let id = requestAnimationFrame(() => { id = requestAnimationFrame(() => setShown(active)); });
    return () => cancelAnimationFrame(id);
  }, [active]);
  if (hidden) return null;

  return (
    <nav
      className="fixed inset-x-0 z-50 flex justify-center px-4 sm:px-5 pointer-events-none"
      style={{ bottom: "calc(var(--sab) + 16px)" }}
    >
      <div
        className={`pointer-events-auto relative w-full max-w-md flex items-center p-1.5 rounded-full border ${
          isDark
            ? "bg-[#1a1a1a]/60 border-white/[0.12] shadow-[inset_0_1px_0_rgba(255,255,255,0.22),inset_0_-1px_0_rgba(255,255,255,0.06),inset_0_0_24px_rgba(255,255,255,0.05),0_12px_40px_rgba(0,0,0,0.5)]"
            : "bg-white/45 border-white/70 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),inset_0_0_24px_rgba(255,255,255,0.4),0_12px_40px_rgba(0,0,0,0.14)]"
        }`}
        // Frosted, not neon: blur what's behind and mute its colour, so bright logos and
        // red/green rows under the bar don't glow through it.
        style={{ backdropFilter: "blur(24px) saturate(70%) brightness(0.85)", WebkitBackdropFilter: "blur(24px) saturate(70%) brightness(0.85)" }}
      >
        {/* The selected capsule slides between tabs. */}
        {shown >= 0 && (
          <span
            aria-hidden
            className={`absolute top-1.5 bottom-1.5 left-1.5 rounded-full transition-transform duration-500 ease-[cubic-bezier(0.32,1.25,0.5,1)] ${
              isDark
                ? "bg-white/[0.13] shadow-[inset_0_1px_0_rgba(255,255,255,0.25),inset_0_-1px_0_rgba(0,0,0,0.25)]"
                : "bg-black/[0.07] shadow-[inset_0_1px_0_rgba(255,255,255,0.9)]"
            }`}
            style={{ width: `calc((100% - 12px) / ${TABS.length})`, transform: `translateX(${shown * 100}%)` }}
          />
        )}
        {TABS.map(({ href, label, Icon }, i) => {
          const on = i === shown;
          return (
            <Link
              key={href}
              href={href}
              aria-label={label}
              // The capsule leaves on the tap, not when the next page arrives.
              onClick={() => { if (!on) { haptic("select"); lastIndex = i; setShown(i); } }}
              className={`relative z-10 flex-1 h-12 flex items-center justify-center rounded-full transition-colors active:scale-95 ${
                on ? (isDark ? "text-white" : "text-black") : isDark ? "text-white/50" : "text-black/45"
              }`}
            >
              <Icon className="h-[22px] w-[22px]" strokeWidth={on ? 2.3 : 1.9} />
            </Link>
          );
        })}
      </div>
    </nav>
  );
}

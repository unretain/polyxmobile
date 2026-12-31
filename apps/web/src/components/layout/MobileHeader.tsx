"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Settings as SettingsIcon, Nfc } from "lucide-react";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useState, useEffect } from "react";
import { isNfcAvailable } from "@/lib/nfcService";
import { useTabBarSlot } from "@/components/layout/TabBar";
import { NotificationsBell } from "@/components/layout/NotificationsSheet";
import { useHeaderBalance } from "@/lib/headerBalance";

export function MobileHeader() {
  const pathname = usePathname();
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();
  useTabBarSlot();
  // 3x Wallet lives on an NFC sticker: no NFC (iPad, desktop), no button.
  const [hasNfc, setHasNfc] = useState(false);
  useEffect(() => { isNfcAvailable().then(setHasNfc).catch(() => setHasNfc(false)); }, []);
  // The home balance, once it has scrolled up under the bar; kept while it animates out.
  const live = useHeaderBalance();
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => { if (live) setShown(live); }, [live]);

  const round = (on: boolean) =>
    `p-2 rounded-full border backdrop-blur-md transition-colors ${
      on
        ? "text-[#D4785A] " + (isDark ? "bg-white/10 border-white/15" : "bg-black/10 border-black/15")
        : isDark
          ? "bg-white/5 border-white/10 hover:bg-white/10 text-white"
          : "bg-black/5 border-black/10 hover:bg-black/10 text-black"
    }`;

  return (
    <>
      <header className="fixed top-0 left-0 right-0 z-50 px-4 py-3" style={{ paddingTop: "calc(var(--sat) + 0.75rem)" }}>
        <div className="relative flex items-center justify-between">
          {pathname === "/" && (
            <button
              type="button"
              aria-hidden={!live}
              tabIndex={live ? 0 : -1}
              onClick={() => { window.scrollTo({ top: 0, behavior: "smooth" }); document.querySelectorAll("main").forEach((m) => m.scrollTo({ top: 0, behavior: "smooth" })); }}
              className={`absolute left-1/2 top-1/2 text-[17px] font-bold tabular-nums tracking-tight transition-[opacity,transform,filter] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                live ? "opacity-100 -translate-x-1/2 -translate-y-1/2 scale-100 blur-0" : "pointer-events-none opacity-0 -translate-x-1/2 translate-y-1 scale-90 blur-[2px]"
              } ${isDark ? "text-white" : "text-black"}`}
            >
              {shown}
            </button>
          )}
          {/* Coin pages have their own header; the wordmark only crowds it. */}
          {pathname.startsWith("/token/") ? <span /> : (
            <Link href="/" className={`flex items-center px-3 py-1.5 rounded-full border backdrop-blur-sm ${
              isDark ? 'bg-white/5 border-white/10' : 'bg-black/5 border-black/10'
            }`}>
              <span className={`font-medium text-sm ${isDark ? 'text-white' : 'text-black'}`}>[poly<span className="text-[#D4785A]">x</span>]</span>
            </Link>
          )}

          {wallet && (
            <div className="flex items-center gap-2">
              {hasNfc && (
                <Link href="/coldstick" aria-label="3x Wallet" className={round(pathname.startsWith("/coldstick"))}>
                  <Nfc className="h-5 w-5" />
                </Link>
              )}
              <NotificationsBell className={round(false)} />
              <Link href="/settings" aria-label="Settings" className={round(pathname.startsWith("/settings"))}>
                <SettingsIcon className="h-5 w-5" />
              </Link>
            </div>
          )}
        </div>
      </header>

    </>
  );
}

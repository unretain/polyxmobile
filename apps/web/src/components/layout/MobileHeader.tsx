"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Settings as SettingsIcon, Nfc } from "lucide-react";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useState, useEffect } from "react";
import { isNfcAvailable } from "@/lib/nfcService";
import { TabBar } from "@/components/layout/TabBar";
import { NotificationsBell } from "@/components/layout/NotificationsSheet";

export function MobileHeader() {
  const pathname = usePathname();
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();
  // 3x Wallet lives on an NFC sticker: no NFC (iPad, desktop), no button.
  const [hasNfc, setHasNfc] = useState(false);
  useEffect(() => { isNfcAvailable().then(setHasNfc).catch(() => setHasNfc(false)); }, []);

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
        <div className="flex items-center justify-between">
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

      <TabBar />
    </>
  );
}

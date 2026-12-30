"use client";

import { MobileHeader } from "@/components/layout/MobileHeader";
import { WalletTradeToasts } from "@/components/layout/WalletTradeToasts";
import { AuthGuard } from "@/components/auth/AuthGuard";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { TAB_BAR_SPACE } from "@/components/layout/TabBar";

interface AppShellProps {
  children: React.ReactNode;
  /** Redirect to onboarding when there's no wallet (default true). */
  guard?: boolean;
}

/**
 * The one app frame: background, floating header, scrollable content.
 * Navigation lives in MobileHeader's menu. Every section layout renders this
 * instead of hand-rolling the same boilerplate (which is how the six copies
 * drifted apart).
 */
export function AppShell({ children, guard = true }: AppShellProps) {
  const { isDark } = useThemeStore();
  const wallet = useMobileWalletStore((s) => s.wallet);

  const frame = (
    <div className={`flex h-dvh flex-col ${isDark ? "bg-[#0a0a0a]" : "bg-gray-50"}`}>
      {isDark && <div className="fixed inset-0 star-grid opacity-20 pointer-events-none" />}
      <MobileHeader />
      <WalletTradeToasts />
      <main
        className="relative z-10 flex-1 overflow-auto px-4 sm:px-6"
        // Full-screen in the app: the header clears the notch, so content starts below both.
        style={{ paddingTop: "calc(var(--sat) + 5rem)", paddingBottom: wallet ? TAB_BAR_SPACE : "max(var(--sab), 24px)" }}
      >
        {children}
      </main>
    </div>
  );

  return guard ? <AuthGuard>{frame}</AuthGuard> : frame;
}

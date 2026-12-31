"use client";

import { useState } from "react";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { haptic } from "@/lib/feel";
import type { PolyxTax } from "@/lib/polyxTax";
import { cn } from "@/lib/utils";
import { TradeSheet } from "./TradeSheet";
import { useTradeBalance } from "./tradeEngine";

/** The same props the coin page already builds for SwapWidget. */
export interface TradeBarProps {
  defaultOutputMint: string;
  outputSymbol: string;
  outputDecimals: number;
  outputImage?: string;
  currentPriceSol: number;
  currentMarketCapUsd: number;
  isGraduated: boolean;
  launchpad?: "polyx";
  tax?: PolyxTax | null;
}

// The tab bar floats at --sab + 16px and is 60px tall; TabBar sets --tabbar to its
// footprint (--sab + 84px) whenever it shows. Sit just above it, or the safe area.
const BAR_BOTTOM = "calc(var(--tabbar, var(--sab)) + 6px)";

/**
 * The coin page's one way to trade: a fixed Sell / Buy bar above the tab bar that
 * opens the Buy / Sell sheet. Sell only shows while the wallet holds the coin.
 */
export function TradeBar(p: TradeBarProps) {
  const { isDark } = useThemeStore();
  const wallet = useMobileWalletStore((s) => s.wallet);
  const { balance, refresh } = useTradeBalance(p.defaultOutputMint);
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [open, setOpen] = useState(false);
  if (!wallet) return null;

  const holds = (balance?.token ?? 0) > 0;
  const openSide = (s: "buy" | "sell") => { haptic("press"); setSide(s); setOpen(true); };

  return (
    <>
      {/* The coin page pads its own bottom for this bar. */}
      <div
        className="fixed inset-x-0 z-40 flex justify-center px-4 sm:px-5 pointer-events-none"
        style={{ bottom: BAR_BOTTOM }}
      >
        <div className="pointer-events-auto flex w-full max-w-md gap-2.5">
          {holds && (
            <button
              onClick={() => openSide("sell")}
              className={cn(
                "press flex-1 h-14 rounded-full text-[16px] font-semibold border",
                isDark
                  ? "bg-[#1a1a1a]/60 border-white/[0.12] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_12px_40px_rgba(0,0,0,0.5)]"
                  : "bg-white/45 border-white/70 text-gray-900 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_12px_40px_rgba(0,0,0,0.14)]"
              )}
              style={{ backdropFilter: "blur(24px) saturate(70%) brightness(0.85)", WebkitBackdropFilter: "blur(24px) saturate(70%) brightness(0.85)" }}
            >
              Sell
            </button>
          )}
          <button
            onClick={() => openSide("buy")}
            className="press flex-1 h-14 rounded-full text-[16px] font-semibold bg-[#D4785A] text-white shadow-[0_12px_40px_rgba(0,0,0,0.35)]"
          >
            Buy
          </button>
        </div>
      </div>
      <TradeSheet
        open={open}
        side={side}
        onClose={() => setOpen(false)}
        balance={balance}
        onTraded={refresh}
        tax={p.tax}
        mint={p.defaultOutputMint}
        symbol={p.outputSymbol}
        logo={p.outputImage}
        decimals={p.outputDecimals}
        priceSol={p.currentPriceSol}
        capUsd={p.currentMarketCapUsd}
        isGraduated={p.isGraduated}
        launchpad={p.launchpad}
      />
    </>
  );
}

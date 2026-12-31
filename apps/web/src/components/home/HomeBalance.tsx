"use client";

import { useState } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { WalletBalance } from "@/components/landing/WalletBalance";
import { OnrampModal } from "@/components/onramp/OnrampModal";

const CARD_BUY_ON = !!process.env.NEXT_PUBLIC_CROSSMINT_CLIENT_API_KEY;

/** The home balance with the frosted glass Deposit pill beside it. */
export function HomeBalance({ address, isDark }: { address: string; isDark: boolean }) {
  const [buyOpen, setBuyOpen] = useState(false);
  const glass = `shrink-0 px-6 py-3 rounded-full text-[15px] font-semibold transition-transform active:scale-95 border backdrop-blur-2xl ${
    isDark
      ? "bg-white/[0.09] border-white/[0.16] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.28),inset_0_-1px_0_rgba(255,255,255,0.05),inset_0_0_20px_rgba(255,255,255,0.06),0_10px_30px_rgba(0,0,0,0.45)]"
      : "bg-white/60 border-white/80 text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.95),inset_0_0_20px_rgba(255,255,255,0.5),0_10px_30px_rgba(0,0,0,0.12)]"
  }`;
  return (
    <div className="px-1 flex items-center justify-between gap-3">
      <WalletBalance address={address} isDark={isDark} />
      {CARD_BUY_ON ? (
        <button onClick={() => setBuyOpen(true)} className={glass}>Deposit</button>
      ) : (
        <Link href="/wallet?panel=deposit" className={glass}>Deposit</Link>
      )}
      {buyOpen && typeof document !== "undefined" &&
        createPortal(<OnrampModal isOpen onClose={() => setBuyOpen(false)} />, document.body)}
    </div>
  );
}

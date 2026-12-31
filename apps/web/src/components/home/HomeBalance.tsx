"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { BalanceFigures, money } from "@/components/landing/WalletBalance";
import { useWalletValue } from "@/lib/useWalletValue";
import { setHeaderBalance } from "@/lib/headerBalance";
import { OnrampModal } from "@/components/onramp/OnrampModal";

const CARD_BUY_ON = !!process.env.NEXT_PUBLIC_CROSSMINT_CLIENT_API_KEY;

/** The home balance with the frosted glass Deposit pill beside it. */
export function HomeBalance({ address, isDark }: { address: string; isDark: boolean }) {
  const [buyOpen, setBuyOpen] = useState(false);
  const view = useWalletValue(address);
  const label = view ? (view.usd >= 10_000 ? `$${Math.round(view.usd).toLocaleString("en-US")}` : money(view.usd)) : null;

  // Once the balance scrolls up under the top bar, the bar shows it instead.
  const ref = useRef<HTMLDivElement>(null);
  const [under, setUnder] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const bar = Math.round(document.querySelector("header")?.getBoundingClientRect().bottom ?? 64);
    const io = new IntersectionObserver(
      ([e]) => setUnder(!e.isIntersecting && e.boundingClientRect.top < bar),
      { rootMargin: `-${bar}px 0px 0px 0px` }
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => { setHeaderBalance(under ? label : null); }, [under, label]);
  useEffect(() => () => setHeaderBalance(null), []);
  const glass = `shrink-0 px-6 py-3 rounded-full text-[15px] font-semibold transition-transform active:scale-95 border backdrop-blur-2xl ${
    isDark
      ? "bg-white/[0.09] border-white/[0.16] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.28),inset_0_-1px_0_rgba(255,255,255,0.05),inset_0_0_20px_rgba(255,255,255,0.06),0_10px_30px_rgba(0,0,0,0.45)]"
      : "bg-white/60 border-white/80 text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.95),inset_0_0_20px_rgba(255,255,255,0.5),0_10px_30px_rgba(0,0,0,0.12)]"
  }`;
  return (
    <div ref={ref} className="px-1 flex items-center justify-between gap-3">
      <BalanceFigures view={view} isDark={isDark} />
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

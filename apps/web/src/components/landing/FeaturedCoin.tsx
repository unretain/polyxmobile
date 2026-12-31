"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { OnrampModal } from "@/components/onramp/OnrampModal";
import { applePayAvailable } from "@/lib/polyxPay";

/** The coin pinned to the top of the homepage, bought straight from a card or Apple Pay. */
// Nothing is featured unless the env names a coin. (UCR was the hardcoded default
// until its pool was drained on 2026-12-30 and the card kept selling a dead coin.)
export const FEATURED_MINT = process.env.NEXT_PUBLIC_FEATURED_MINT || "";
// A featured coin that collapses hides itself instead of advertising a buy.
const MIN_FEATURED_MCAP = 10_000;
const MAX_FEATURED_DROP = -90;

const CARD_ON = !!process.env.NEXT_PUBLIC_CROSSMINT_CLIENT_API_KEY;

interface Info {
  symbol: string;
  name: string;
  logoUri?: string;
  price: number;
  priceChange24h: number;
  marketCap: number;
}

const fmtCap = (v: number) =>
  v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(0)}`;
const fmtPrice = (p: number) => (p >= 1 ? `$${p.toFixed(2)}` : `$${p.toPrecision(3)}`);

export function FeaturedCoin({ isDark, onNeedWallet }: { isDark: boolean; onNeedWallet?: () => boolean }) {
  const router = useRouter();
  const [info, setInfo] = useState<Info | null>(null);
  const [buyOpen, setBuyOpen] = useState(false);
  const [apple, setApple] = useState(false);

  useEffect(() => {
    setApple(applePayAvailable());
    if (!FEATURED_MINT) return;
    let alive = true;
    const load = () =>
      fetch(`/api/tokens/${FEATURED_MINT}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (alive && d?.symbol) setInfo(d); })
        .catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  if (!info) return null;
  if ((info.marketCap || 0) < MIN_FEATURED_MCAP || (info.priceChange24h || 0) <= MAX_FEATURED_DROP) return null;
  const up = (info.priceChange24h || 0) >= 0;
  const open = () => {
    if (onNeedWallet?.()) return;
    router.push(`/token/${FEATURED_MINT}`);
  };
  const buy = () => {
    if (onNeedWallet?.()) return;
    if (CARD_ON) setBuyOpen(true);
    else open();
  };

  return (
    <div className={`mb-4 rounded-2xl border p-3 ${isDark ? "border-white/10 bg-white/[0.04]" : "border-black/10 bg-white"}`}>
      <button onClick={open} className="w-full flex items-center gap-3 text-left">
        {info.logoUri ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={info.logoUri} alt={info.symbol} className="h-11 w-11 rounded-full object-cover shrink-0" />
        ) : (
          <div className="h-11 w-11 rounded-full shrink-0 bg-[#D4785A]/20" />
        )}
        <div className="flex-1 min-w-0">
          <div className={`font-semibold ${isDark ? "text-white" : "text-gray-900"}`}>{info.symbol}</div>
          <div className={`text-xs ${isDark ? "text-white/40" : "text-gray-500"}`}>{fmtCap(info.marketCap || 0)}</div>
        </div>
        <div className="text-right">
          <div className={`text-sm font-mono ${isDark ? "text-white/90" : "text-gray-900"}`}>{fmtPrice(info.price || 0)}</div>
          <div className={`text-xs font-mono ${up ? "text-up" : "text-down"}`}>
            {up ? "+" : ""}{(info.priceChange24h || 0).toFixed(1)}%
          </div>
        </div>
        <ChevronRight className={`h-4 w-4 shrink-0 ${isDark ? "text-white/20" : "text-black/20"}`} />
      </button>

      <button
        onClick={buy}
        className={`mt-3 w-full py-3.5 rounded-full text-[15px] font-semibold transition-transform active:scale-[0.98] ${
          isDark ? "bg-[#F2F0EB] text-black" : "bg-black text-white"
        }`}
      >
        {CARD_ON ? (apple ? `Buy ${info.symbol} with Apple Pay` : `Buy ${info.symbol} with card`) : `Buy ${info.symbol}`}
      </button>

      {buyOpen && typeof document !== "undefined" &&
        createPortal(
          <OnrampModal isOpen onClose={() => setBuyOpen(false)} targetMint={FEATURED_MINT} targetSymbol={info.symbol} />,
          document.body
        )}
    </div>
  );
}

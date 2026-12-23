"use client";

/**
 * Right-hand column on wide screens (iPad, desktop): the wallet with its actions,
 * what it holds, and the big three markets.
 */
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { ArrowDownLeft, ArrowUpRight, Check, Copy, CreditCard, Repeat } from "lucide-react";
import { useWalletValue, SOL_MINT, type Holding } from "@/lib/useWalletValue";
import { BalanceFigures, money } from "@/components/landing/WalletBalance";
import { DepositSheet } from "@/components/landing/DepositSheet";
import { OnrampModal } from "@/components/onramp/OnrampModal";
import { imgSrc } from "@/lib/imgSrc";
import { feel } from "@/lib/feel";

interface Ticker { symbol: string; logo?: string; price: number | null; change24h: number | null }

const fmtAmount = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M`
  : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K`
  : n >= 1 ? n.toFixed(2)
  : n.toPrecision(3);

const fmtPrice = (p: number) =>
  p >= 1 ? `$${p.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : `$${p.toPrecision(4)}`;

function Pct({ v }: { v: number | null }) {
  if (v == null || !isFinite(v)) return <span className="text-xs font-mono tabular-nums opacity-0">0</span>;
  const up = v >= 0;
  return (
    <span className={`text-xs font-mono tabular-nums ${up ? "text-up" : "text-down"}`}>
      {up ? "+" : ""}{Math.abs(v) >= 1000 ? v.toFixed(0) : v.toFixed(2)}%
    </span>
  );
}

function Label({ children, isDark }: { children: React.ReactNode; isDark: boolean }) {
  return (
    <div className={`px-1 mb-2 text-[10px] font-semibold uppercase tracking-wider ${isDark ? "text-white/40" : "text-black/40"}`}>
      {children}
    </div>
  );
}

export function WalletPanel({ address, isDark }: { address: string; isDark: boolean }) {
  const router = useRouter();
  const view = useWalletValue(address);
  const [depositOpen, setDepositOpen] = useState(false);
  const [buyOpen, setBuyOpen] = useState(false);
  const [canBuy, setCanBuy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [tickers, setTickers] = useState<Ticker[]>([]);

  useEffect(() => {
    fetch("/api/onramp/moonpay")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setCanBuy(!!j?.enabled))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/tickers")
        .then((r) => r.json())
        .then((d) => { if (alive && Array.isArray(d)) setTickers(d); })
        .catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const card = `rounded-2xl border ${isDark ? "border-white/10 bg-white/[0.04]" : "border-black/10 bg-white"}`;
  const muted = isDark ? "text-white/40" : "text-black/40";
  const rowHover = isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]";

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      feel("tap");
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard blocked */ }
  };

  const actions = [
    { id: "deposit", label: "Deposit", icon: ArrowDownLeft, run: () => setDepositOpen(true) },
    ...(canBuy ? [{ id: "buy", label: "Buy", icon: CreditCard, run: () => setBuyOpen(true) }] : []),
    { id: "swap", label: "Swap", icon: Repeat, run: () => router.push("/wallet?panel=swap") },
    { id: "send", label: "Send", icon: ArrowUpRight, run: () => router.push("/wallet?panel=withdraw") },
  ];

  const openHolding = (h: Holding) => {
    if (h.mint === SOL_MINT) return;
    router.push(`/token/${h.mint}?source=pulse`);
  };

  const markets = ["BTC", "ETH", "SOL"]
    .map((s) => tickers.find((t) => t.symbol === s))
    .filter((t): t is Ticker => !!t);

  return (
    <aside className="w-[280px] lg:w-[340px] shrink-0 min-h-0 overflow-y-auto overscroll-contain space-y-4 pb-1">
      {/* Wallet */}
      <div className={`${card} p-4`}>
        <div className="flex items-start justify-between gap-3">
          <BalanceFigures view={view} isDark={isDark} size="lg" />
          <button
            onClick={copy}
            className={`shrink-0 flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px] font-mono transition-colors ${isDark ? "bg-white/5 text-white/50 hover:bg-white/10" : "bg-black/5 text-black/50 hover:bg-black/10"}`}
          >
            {address.slice(0, 4)}…{address.slice(-4)}
            {copied ? <Check className="h-3 w-3 text-up" /> : <Copy className="h-3 w-3" />}
          </button>
        </div>

        <div className={`mt-4 grid gap-2 ${actions.length === 4 ? "grid-cols-4" : "grid-cols-3"}`}>
          {actions.map(({ id, label, icon: Icon, run }, i) => (
            <button
              key={id}
              onClick={() => { feel("tap"); run(); }}
              className={`flex flex-col items-center gap-1.5 py-2.5 rounded-xl border transition-colors ${
                i === 0
                  ? "border-[#D4785A]/40 bg-[#D4785A]/10 text-[#D4785A] hover:bg-[#D4785A]/15"
                  : isDark ? "border-white/10 bg-white/[0.03] text-white/70 hover:bg-white/[0.07]" : "border-black/10 bg-black/[0.02] text-black/70 hover:bg-black/[0.05]"
              }`}
            >
              <Icon className="h-4 w-4" />
              <span className="text-[11px] font-medium">{label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Holdings */}
      <div>
        <Label isDark={isDark}>Holdings</Label>
        <div className={`${card} p-1.5`}>
          {!view ? (
            Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 px-2.5 py-2.5">
                <div className={`h-8 w-8 rounded-full ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
                <div className={`h-3 flex-1 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
              </div>
            ))
          ) : (
            view.holdings.map((h) => (
              <button
                key={h.mint}
                onClick={() => openHolding(h)}
                className={`w-full flex items-center gap-3 px-2.5 py-2.5 rounded-xl text-left transition-colors ${h.mint === SOL_MINT ? "cursor-default" : rowHover}`}
              >
                <div className={`relative h-8 w-8 shrink-0 overflow-hidden rounded-full ${isDark ? "bg-white/10" : "bg-black/10"}`}>
                  {h.logo && (
                    <Image src={imgSrc(h.logo) || h.logo} alt="" fill className="object-cover" unoptimized onError={(e) => { e.currentTarget.style.display = "none"; }} />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold truncate">{h.symbol}</div>
                  <div className={`text-[11px] font-mono tabular-nums ${muted}`}>{fmtAmount(h.amount)}</div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-sm font-mono tabular-nums">{money(h.valueUsd)}</div>
                  <Pct v={h.changePct} />
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {/* Markets */}
      {markets.length > 0 && (
        <div>
          <Label isDark={isDark}>Markets</Label>
          <div className={`${card} p-1.5`}>
            {markets.map((t) => (
              <div key={t.symbol} className="flex items-center gap-3 px-2.5 py-2.5">
                <div className="relative h-7 w-7 shrink-0 overflow-hidden rounded-full">
                  {t.logo && <Image src={t.logo} alt="" fill className="object-cover" unoptimized />}
                </div>
                <span className="flex-1 text-sm font-semibold">{t.symbol}</span>
                <div className="text-right">
                  <div className="text-sm font-mono tabular-nums">{t.price != null ? fmtPrice(t.price) : ""}</div>
                  <Pct v={t.change24h} />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <DepositSheet
        address={address}
        isDark={isDark}
        open={depositOpen}
        onClose={() => setDepositOpen(false)}
        onBuy={canBuy ? () => { setDepositOpen(false); setBuyOpen(true); } : undefined}
      />
      <OnrampModal isOpen={buyOpen} onClose={() => setBuyOpen(false)} />
    </aside>
  );
}

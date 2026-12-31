"use client";

/**
 * Any wallet, from a holder row or a trade: balance, PnL line, recent trades, and
 * tracking (name, an emoji or photo for its chart bubble, notifications).
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Bell, BellOff, Check, Copy, ImagePlus, X } from "lucide-react";
import { useWalletValue } from "@/lib/useWalletValue";
import { BalanceFigures } from "@/components/landing/WalletBalance";
import { SolDelta, fmtSol } from "@/components/landing/KolSheet";
import { PnlLine, type PnlPoint } from "@/components/charts/PnlLine";
import { Sol } from "@/components/ui/Sol";
import { feel } from "@/lib/feel";
import { upsertTrackedWallet, untrackWallet } from "@/stores/pulseStore";
import { useTrackedWallets, shrinkImage } from "@/lib/useTracked";

interface WalletTrade { mint: string; at: number; side: "buy" | "sell"; sol: number; symbol: string | null; logo: string | null }

export const EMOJI = ["🐳", "🦈", "🐸", "🦍", "🐂", "🐻", "🚀", "💎", "🔥", "👑", "🎯", "🧠", "⚡", "🤡", "💀", "👀"];

const ago = (ms: number) => {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};

/** A tracked wallet's face: its photo, else its emoji, else the first letter. */
export function WalletFace({ image, emoji, label, size = 48, isDark = true }: { image?: string; emoji?: string; label: string; size?: number; isDark?: boolean }) {
  return (
    <div
      className={`relative shrink-0 overflow-hidden rounded-full flex items-center justify-center font-bold ${isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"}`}
      style={{ width: size, height: size, fontSize: emoji ? size * 0.5 : size * 0.33 }}
    >
      {image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={image} alt="" className="h-full w-full object-cover" />
      ) : emoji ? emoji : label.charAt(0).toUpperCase()}
    </div>
  );
}

export function TraderSheet({ wallet, isDark, onClose }: { wallet: string; isDark: boolean; onClose: () => void }) {
  const view = useWalletValue(wallet);
  const tracked = useTrackedWallets().find((w) => w.address === wallet);
  const [points, setPoints] = useState<PnlPoint[] | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const [trades, setTrades] = useState<WalletTrade[] | null>(null);
  const [name, setName] = useState("");
  const [copied, setCopied] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const short = `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;

  useEffect(() => { setName(tracked?.label || ""); }, [tracked?.label]);

  useEffect(() => {
    let alive = true;
    setPoints(null);
    setTrades(null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (n: number) =>
      fetch(`/api/pulse/wallet-pnl/${wallet}?days=30`, { cache: "no-store" })
        .then((r) => r.json())
        .then((j) => {
          if (!alive) return;
          const pts = Array.isArray(j?.points) ? j.points : [];
          if (pts.length || !j?.partial) setPoints(pts);
          if (j?.partial && n < 120) timer = setTimeout(() => load(n + 1), n < 3 ? 1500 : 3000);
        })
        .catch(() => { if (alive) setPoints((p) => p ?? []); });
    load(0);
    fetch(`/api/pulse/wallet-trades/${wallet}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (alive) setTrades(Array.isArray(j?.trades) ? j.trades : []); })
      .catch(() => { if (alive) setTrades([]); });
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [wallet]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(wallet);
      setCopied(true);
      feel("success");
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard blocked */ }
  };

  const track = () => { upsertTrackedWallet({ address: wallet, emoji: "🐳" }); feel("success"); };
  const saveName = () => { if (tracked && name.trim() !== (tracked.label || "")) upsertTrackedWallet({ address: wallet, label: name.trim().slice(0, 24) || undefined }); };
  const pickPhoto = async (f: File | undefined) => {
    if (!f) return;
    try { upsertTrackedWallet({ address: wallet, image: await shrinkImage(f), emoji: undefined }); feel("success"); } catch { feel("error"); }
  };

  const muted = isDark ? "text-white/40" : "text-black/40";
  const card = `rounded-2xl border ${isDark ? "border-white/10 bg-white/[0.03]" : "border-black/10 bg-black/[0.02]"}`;
  const hasLine = (points?.length ?? 0) >= 2;
  const at = hasLine && points ? points[scrub ?? points.length - 1] : null;
  const label = tracked?.label || short;

  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-end sm:items-center justify-center sm:p-4">
      <div className={`absolute inset-0 backdrop-blur-sm ${isDark ? "bg-black/60" : "bg-black/40"}`} onClick={onClose} />
      <div
        className={`relative w-full sm:max-w-lg max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-2xl border p-5 ${isDark ? "bg-[#111] border-white/10 text-white" : "bg-white border-black/10 text-black"}`}
        style={{ paddingBottom: "max(var(--sab), 20px)" }}
      >
        <div className="flex items-start gap-3">
          {/* A face only once you have tracked it and given it one; a stranger's wallet
              gets no placeholder letter. */}
          {tracked && (tracked.image || tracked.emoji) && (
            <WalletFace image={tracked.image} emoji={tracked.emoji} label={label} isDark={isDark} />
          )}
          <div className="flex-1 min-w-0">
            {tracked?.label ? (
              <>
                <h2 className="text-lg font-semibold leading-tight break-words">{tracked.label}</h2>
                <button onClick={copy} className={`mt-0.5 inline-flex items-center gap-1 text-xs tabular-nums ${muted}`}>
                  {copied ? <Check className="h-3 w-3 text-up" /> : <Copy className="h-3 w-3" />}
                  {short}
                </button>
              </>
            ) : (
              <button onClick={copy} className="inline-flex items-center gap-1.5 text-lg font-semibold leading-tight tabular-nums">
                {copied ? <Check className="h-4 w-4 text-up" /> : <Copy className={`h-4 w-4 ${muted}`} />}
                {short}
              </button>
            )}
          </div>
          <button onClick={onClose} aria-label="Close" className={`p-1.5 -m-1.5 rounded-full ${isDark ? "hover:bg-white/10 text-white/60" : "hover:bg-black/10 text-black/50"}`}>
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-4">
          <BalanceFigures view={view} isDark={isDark} size="lg" />
        </div>

        {/* Tracking */}
        {!tracked ? (
          <button
            onClick={track}
            data-feel="press"
            className="mt-4 w-full rounded-xl bg-[#F2F0EB] py-3 text-sm font-semibold text-black transition hover:brightness-95"
          >
            Track wallet
          </button>
        ) : (
          <div className={`mt-4 ${card} p-3 space-y-3`}>
            <div className="flex items-center gap-2">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                onBlur={saveName}
                onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                placeholder="Name"
                maxLength={24}
                className={`min-w-0 flex-1 rounded-lg border px-3 py-2 text-sm outline-none ${isDark ? "border-white/10 bg-black/30 placeholder:text-white/30 focus:border-white/25" : "border-black/10 bg-white placeholder:text-black/30 focus:border-black/25"}`}
              />
              <button
                onClick={() => { upsertTrackedWallet({ address: wallet, notify: tracked.notify === false }); feel("tap"); }}
                aria-label={tracked.notify === false ? "Turn on notifications" : "Turn off notifications"}
                className={`rounded-lg border p-2 ${tracked.notify === false ? `${muted} ${isDark ? "border-white/10" : "border-black/10"}` : isDark ? "border-white/15 bg-white/10 text-white" : "border-black/15 bg-black/10 text-black"}`}
              >
                {tracked.notify === false ? <BellOff className="h-4 w-4" /> : <Bell className="h-4 w-4" />}
              </button>
            </div>
            <div className="grid grid-cols-9 gap-1">
              {EMOJI.map((e) => (
                <button
                  key={e}
                  onClick={() => { upsertTrackedWallet({ address: wallet, emoji: e, image: undefined }); }}
                  className={`aspect-square rounded-lg text-lg leading-none transition-colors ${!tracked.image && tracked.emoji === e ? (isDark ? "bg-white/15 ring-1 ring-white/30" : "bg-black/10 ring-1 ring-black/20") : isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}
                >
                  {e}
                </button>
              ))}
              <button
                onClick={() => fileRef.current?.click()}
                aria-label="Use a photo"
                className={`aspect-square rounded-lg flex items-center justify-center transition-colors ${tracked.image ? (isDark ? "bg-white/15 ring-1 ring-white/30 text-white" : "bg-black/10 ring-1 ring-black/20 text-black") : `${muted} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}`}
              >
                <ImagePlus className="h-4 w-4" />
              </button>
              <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => { pickPhoto(e.target.files?.[0]); e.target.value = ""; }} />
            </div>
            <button onClick={() => { untrackWallet(wallet); feel("tap"); }} className={`text-xs ${muted} hover:text-[#EF8A80]`}>
              Stop tracking
            </button>
          </div>
        )}

        {/* PnL */}
        <div className={`mt-3 ${card} p-3`}>
          <div className="mb-3 flex items-baseline justify-between">
            <span className={`text-xs ${muted}`}>
              {at ? new Date(at.t).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "30d PnL"}
            </span>
            {points == null ? (
              <div className={`h-4 w-20 rounded ${isDark ? "bg-white/[0.06]" : "bg-black/[0.06]"}`} />
            ) : (
              <SolDelta n={at?.pnl ?? 0} className="text-base font-semibold" icon="h-3.5 w-3.5" />
            )}
          </div>
          {hasLine && points ? (
            <PnlLine points={points} onScrub={setScrub} isDark={isDark} />
          ) : (
            <div className={`h-36 flex items-center justify-center text-xs ${muted}`}>{points == null ? "" : "No trades"}</div>
          )}
        </div>

        {/* Recent trades */}
        <div className="mt-3">
          <div className={`px-2 pb-1 text-xs ${muted}`}>Recent trades</div>
          {trades == null ? (
            <div className="space-y-2 px-2">
              {[0, 1, 2].map((i) => <div key={i} className={`h-10 rounded-xl ${isDark ? "bg-white/[0.04]" : "bg-black/[0.04]"}`} />)}
            </div>
          ) : trades.length === 0 ? (
            <div className={`px-2 py-6 text-center text-xs ${muted}`}>No trades</div>
          ) : (
            trades.map((t, i) => (
              <Link
                key={`${t.mint}-${t.at}-${i}`}
                href={`/token/${t.mint}`}
                onClick={onClose}
                className={`flex items-center gap-3 rounded-xl px-2 py-2 ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}
              >
                <div className={`relative h-8 w-8 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-xs font-bold ${isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"}`}>
                  {(t.symbol || "?").charAt(0)}
                  {t.logo && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={t.logo} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold">{t.symbol || `${t.mint.slice(0, 4)}…`}</div>
                  <div className={`text-[11px] ${t.side === "buy" ? "text-up" : "text-down"}`}>{t.side === "buy" ? "Bought" : "Sold"}</div>
                </div>
                <div className="text-right">
                  <div className="inline-flex items-center gap-1 text-sm tabular-nums">{fmtSol(t.sol)} <Sol className="h-3 w-3" /></div>
                  <div className={`text-[11px] tabular-nums ${muted}`}>{ago(t.at)}</div>
                </div>
              </Link>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

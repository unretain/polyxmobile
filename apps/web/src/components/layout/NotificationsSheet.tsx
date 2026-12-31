"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Bell, X } from "lucide-react";
import { clearNotifs, markNotifsRead, useNotifs, type Notif } from "@/lib/notifications";
import { getTrackedWallets } from "@/stores/pulseStore";
import { shortenAddress } from "@/lib/wallet";
import { useThemeStore } from "@/stores/themeStore";

function ago(at: number): string {
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Glass bell for the header; a neutral dot while there are unseen alerts. */
export function NotificationsBell({ className }: { className: string }) {
  const [open, setOpen] = useState(false);
  const { unread } = useNotifs();
  return (
    <>
      <button onClick={() => setOpen(true)} aria-label="Notifications" className={`relative ${className}`}>
        <Bell className="h-5 w-5" />
        {unread > 0 && <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-current ring-2 ring-black/40" />}
      </button>
      <NotificationsSheet open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function NotificationsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const { list } = useNotifs();
  const [tracked, setTracked] = useState(() => getTrackedWallets());
  const { isDark } = useThemeStore();

  useEffect(() => {
    if (!open) return;
    markNotifsRead();
    setTracked(getTrackedWallets());
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  const muted = isDark ? "text-white/45" : "text-black/45";
  const go = (n: Notif) => { onClose(); router.push(`/token/${n.mint}?source=pulse`); };

  return createPortal(
    <div className="fixed inset-0 z-[130] flex items-end sm:items-center justify-center sm:p-4">
      <div className={`absolute inset-0 backdrop-blur-sm ${isDark ? "bg-black/60" : "bg-black/40"}`} onClick={onClose} />
      <div className={`relative w-full sm:max-w-md max-h-[75vh] flex flex-col rounded-t-3xl sm:rounded-2xl border shadow-2xl pb-[env(safe-area-inset-bottom)] ${isDark ? "bg-[#111]/90 border-white/10" : "bg-white/90 border-black/10"} backdrop-blur-xl`}>
        <div className="flex items-center justify-between px-5 pt-5 pb-3">
          <h2 className={`text-lg font-semibold ${isDark ? "text-white" : "text-black"}`}>Notifications</h2>
          <div className="flex items-center gap-1">
            {list.length > 0 && (
              <button onClick={clearNotifs} className={`px-2.5 py-1 rounded-full text-xs font-medium ${muted} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}>
                Clear
              </button>
            )}
            <button onClick={onClose} aria-label="Close" className={`p-1.5 rounded-full ${isDark ? "hover:bg-white/10 text-white/60" : "hover:bg-black/10 text-black/50"}`}>
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2 pb-3">
          {list.length === 0 ? (
            <div className={`py-14 flex flex-col items-center gap-2 ${muted}`}>
              <Bell className="h-7 w-7 opacity-50" />
              <span className="text-sm">No alerts</span>
            </div>
          ) : list.map((n) => {
            const w = tracked.find((t) => t.address === n.trader);
            const name = w?.label || shortenAddress(n.trader, 4);
            const buy = n.type === "buy";
            return (
              <button key={n.id} onClick={() => go(n)} className={`press w-full flex items-center gap-3 px-3 py-3 rounded-xl text-left ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}>
                <div className={`h-10 w-10 shrink-0 rounded-full overflow-hidden flex items-center justify-center text-lg ${isDark ? "bg-white/10" : "bg-black/5"}`}>
                  {w?.image ? <img src={w.image} alt="" className="h-full w-full object-cover" /> : (w?.emoji || name.charAt(0))}
                </div>
                <div className="flex-1 min-w-0">
                  <div className={`text-[15px] font-semibold truncate ${isDark ? "text-white" : "text-black"}`}>{name}</div>
                  <div className={`text-xs truncate ${muted}`}>
                    <span className={`font-bold ${buy ? "text-up" : "text-down"}`}>{buy ? "Bought" : "Sold"}</span> {Number(n.solAmount).toFixed(2)} SOL of {n.symbol}
                  </div>
                </div>
                <span className={`shrink-0 text-xs tabular-nums ${muted}`}>{ago(n.at)}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>,
    document.body
  );
}

"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { Check, Copy, CreditCard, X } from "lucide-react";
import { feel } from "@/lib/feel";

export function DepositSheet({ address, isDark, open, onClose, onBuy }: {
  address: string;
  isDark: boolean;
  open: boolean;
  onClose: () => void;
  /** Present only when card buying is switched on. */
  onBuy?: () => void;
}) {
  const [qr, setQr] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    QRCode.toDataURL(address, { width: 440, margin: 1, color: { dark: "#000000", light: "#ffffff" } })
      .then(setQr)
      .catch(() => setQr(""));
  }, [open, address]);

  if (!open) return null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      feel("success");
      setTimeout(() => setCopied(false), 1800);
    } catch { /* clipboard blocked */ }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-end sm:items-center justify-center sm:p-4">
      <div className={`absolute inset-0 backdrop-blur-sm ${isDark ? "bg-black/60" : "bg-black/40"}`} onClick={onClose} />
      <div className={`relative w-full sm:max-w-sm rounded-t-3xl sm:rounded-2xl border p-5 ${isDark ? "bg-[#111] border-white/10 text-white" : "bg-white border-black/10 text-black"}`}>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold">Deposit SOL</h2>
          <button onClick={onClose} className={`p-1.5 -m-1.5 rounded-full ${isDark ? "hover:bg-white/10 text-white/60" : "hover:bg-black/10 text-black/50"}`}>
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mx-auto w-56 h-56 rounded-2xl bg-white p-3">
          {qr ? <img src={qr} alt="" className="w-full h-full" /> : <div className="w-full h-full rounded-lg bg-black/[0.06]" />}
        </div>

        <button
          onClick={copy}
          className={`mt-4 w-full px-3 py-2.5 rounded-xl border text-xs font-mono break-all text-left transition-colors ${isDark ? "border-white/10 bg-white/[0.04] text-white/70 hover:bg-white/[0.07]" : "border-black/10 bg-black/[0.03] text-black/70 hover:bg-black/[0.05]"}`}
        >
          {address}
        </button>

        <div className={`mt-3 grid gap-2 ${onBuy ? "grid-cols-2" : "grid-cols-1"}`}>
          <button
            onClick={copy}
            className={`py-3 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 transition-colors ${copied ? "bg-up/15 text-up" : "bg-[#D4785A] text-white hover:bg-[#DE8A6E]"}`}
          >
            {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copied ? "Copied" : "Copy"}
          </button>
          {onBuy && (
            <button
              onClick={onBuy}
              className={`py-3 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 border transition-colors ${isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"}`}
            >
              <CreditCard className="h-4 w-4" />
              Card
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { Check, Copy } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
import { feel } from "@/lib/feel";

/** Your address as a QR code, with copy. */
export function ReceiveSheet({ address, open, onClose, isDark }: { address: string; open: boolean; onClose: () => void; isDark: boolean }) {
  const [qr, setQr] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    QRCode.toDataURL(address, { width: 480, margin: 1, color: { dark: "#000000", light: "#ffffff" } })
      .then(setQr)
      .catch(() => setQr(""));
  }, [open, address]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      feel("success");
      setTimeout(() => setCopied(false), 1800);
    } catch { /* clipboard blocked */ }
  };

  return (
    <Sheet open={open} onClose={onClose} title="Receive" className="pb-5">
      <div className="flex flex-col items-center">
        <div className="mt-2 rounded-3xl bg-white p-4">
          {qr ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={qr} alt="" className="h-56 w-56" />
          ) : (
            <div className="h-56 w-56" />
          )}
        </div>
        <button onClick={copy} className={`mt-5 inline-flex max-w-full items-center gap-2 text-sm ${isDark ? "text-white/60" : "text-black/55"}`}>
          {copied ? <Check className="h-4 w-4 shrink-0 text-up" /> : <Copy className="h-4 w-4 shrink-0" />}
          <span className="break-all text-left font-medium tabular-nums">{address}</span>
        </button>
        <button onClick={copy} className="press mt-6 w-full rounded-full bg-[#D4785A] py-4 text-[15px] font-semibold text-white">
          {copied ? "Copied" : "Copy address"}
        </button>
      </div>
    </Sheet>
  );
}

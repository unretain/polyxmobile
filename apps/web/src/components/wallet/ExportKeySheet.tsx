"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import bs58 from "bs58";
import { Check, Copy, Eye, EyeOff, X } from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { deriveKeypairFromMnemonic } from "@/lib/mobileWallet";

/**
 * The active wallet's private key and recovery phrase, each hidden until tapped.
 * Both are decrypted on this device only and never leave it; they live in this
 * component's state while it's open and are dropped on close.
 */
export function ExportKeySheet({ open, onClose, isDark }: { open: boolean; onClose: () => void; isDark: boolean }) {
  const [phrase, setPhrase] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [show, setShow] = useState<"none" | "key" | "phrase">("none");
  const [copied, setCopied] = useState<"key" | "phrase" | null>(null);

  useEffect(() => {
    if (!open) { setPhrase(null); setShow("none"); setLocked(false); return; }
    let alive = true;
    useMobileWalletStore.getState().getMnemonic().then((m) => {
      if (!alive) return;
      if (m) setPhrase(m); else setLocked(true);
    });
    return () => { alive = false; };
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  let key: string | null = null;
  try { key = phrase ? bs58.encode(deriveKeypairFromMnemonic(phrase).secretKey) : null; } catch { key = null; }

  const copy = async (what: "key" | "phrase") => {
    const v = what === "key" ? key : phrase;
    if (!v) return;
    try {
      await navigator.clipboard.writeText(v);
      setCopied(what);
      setTimeout(() => setCopied(null), 1500);
    } catch { /* clipboard blocked */ }
  };

  const muted = isDark ? "text-white/40" : "text-black/40";
  const box = `rounded-xl border p-3 ${isDark ? "border-white/10 bg-black/30" : "border-black/10 bg-black/[0.03]"}`;

  const section = (what: "key" | "phrase", title: string, value: string | null) => (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className={`text-sm font-medium ${isDark ? "text-white" : "text-black"}`}>{title}</span>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setShow(show === what ? "none" : what)}
            aria-label={show === what ? "Hide" : "Show"}
            className={`p-1.5 rounded-lg ${muted} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}
          >
            {show === what ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
          <button
            onClick={() => copy(what)}
            disabled={!value}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#D4785A] text-white disabled:opacity-40"
          >
            {copied === what ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied === what ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
      <button onClick={() => setShow(show === what ? "none" : what)} className={`w-full text-left ${box}`}>
        {show !== what || !value ? (
          <span className={`block text-sm font-mono tracking-widest ${muted}`}>••••••••••••••••••••</span>
        ) : what === "key" ? (
          <span className={`block text-xs font-mono break-all ${isDark ? "text-white/80" : "text-black/80"}`}>{value}</span>
        ) : (
          <span className="grid grid-cols-3 gap-1.5">
            {value.split(" ").map((w, i) => (
              <span key={i} className={`text-xs font-mono ${isDark ? "text-white/80" : "text-black/80"}`}>
                <span className={muted}>{i + 1}.</span> {w}
              </span>
            ))}
          </span>
        )}
      </button>
    </div>
  );

  return createPortal(
    <div className="fixed inset-0 z-[130] flex items-end sm:items-center justify-center sm:p-4">
      <div className={`absolute inset-0 backdrop-blur-sm ${isDark ? "bg-black/60" : "bg-black/40"}`} onClick={onClose} />
      <div className={`relative w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl border shadow-2xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] space-y-4 ${isDark ? "bg-[#111] border-white/10" : "bg-white border-black/10"}`}>
        <div className="flex items-center justify-between">
          <h2 className={`text-lg font-semibold ${isDark ? "text-white" : "text-black"}`}>Export wallet</h2>
          <button onClick={onClose} aria-label="Close" className={`p-1.5 -m-1.5 rounded-full ${isDark ? "hover:bg-white/10 text-white/60" : "hover:bg-black/10 text-black/50"}`}>
            <X className="h-5 w-5" />
          </button>
        </div>
        {locked ? (
          <p className="text-sm text-down">Wallet locked, re-import your phrase to export it.</p>
        ) : (
          <>
            {section("key", "Private key", key)}
            {section("phrase", "Recovery phrase", phrase)}
          </>
        )}
      </div>
    </div>,
    document.body
  );
}

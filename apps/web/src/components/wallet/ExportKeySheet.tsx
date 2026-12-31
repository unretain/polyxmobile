"use client";

import { useEffect, useState } from "react";
import bs58 from "bs58";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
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
  const box = `rounded-2xl px-4 py-3.5 ${isDark ? "bg-white/[0.06]" : "bg-black/[0.04]"}`;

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
            className={`press flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold disabled:opacity-40 ${isDark ? "bg-white/10 text-white" : "bg-black/[0.06] text-black"}`}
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

  return (
    <Sheet open={open} onClose={onClose} title="Export wallet" className="px-5 pb-5">
      <div className="space-y-5 pt-1">
        {locked ? (
          <p className="text-sm text-down">Wallet locked, re-import your phrase to export it.</p>
        ) : (
          <>
            {section("key", "Private key", key)}
            {section("phrase", "Recovery phrase", phrase)}
          </>
        )}
      </div>
    </Sheet>
  );
}

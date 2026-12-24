"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Mail, KeyRound, Users, Sun, Moon, ChevronRight, Fuel, ExternalLink, Vibrate, Volume2, Trash2 } from "lucide-react";
import { signOut } from "next-auth/react";
import { feel, feelPrefs } from "@/lib/feel";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { EmailAuthModal } from "@/components/auth/EmailAuthModal";
import { getPriorityFeeSol, setPriorityFeeSol } from "@/lib/mobileSwap";
import { shortenAddress } from "@/lib/wallet";

const TIP_PRESETS = [0, 0.0001, 0.001];

const SOCIALS = [
  { handle: "@tradeonpolyx", href: "https://x.com/tradeonpolyx", note: "Polyx on X" },
  { handle: "@unretains", href: "https://x.com/unretains", note: "Founder" },
];

export default function SettingsPage() {
  const { isDark, toggleTheme } = useThemeStore();
  const { wallet, accounts } = useMobileWalletStore();

  const [email, setEmail] = useState<string | null>(null);
  const [emailAuthOpen, setEmailAuthOpen] = useState(false);
  const [tip, setTip] = useState(0.0001);
  const [haptics, setHaptics] = useState(true);
  const [sounds, setSounds] = useState(true);
  useEffect(() => { setHaptics(feelPrefs.haptics()); setSounds(feelPrefs.sounds()); }, []);

  const [signedIn, setSignedIn] = useState(false);
  const [deleteStep, setDeleteStep] = useState<"idle" | "confirm" | "wallet" | "busy">("idle");
  const [custodialWallet, setCustodialWallet] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");

  useEffect(() => {
    try {
      const e = localStorage.getItem("polyx-email");
      setEmail(e && e.includes("@") ? e : null);
    } catch {}
    setTip(getPriorityFeeSol());
    fetch("/api/auth/session").then((r) => r.json()).then((s) => setSignedIn(!!s?.user)).catch(() => {});
  }, [emailAuthOpen]);

  const deleteAccount = async (confirmCustodialWallet: boolean) => {
    setDeleteStep("busy"); setDeleteError("");
    try {
      let proofEmail = "", emailProof = "";
      try {
        proofEmail = localStorage.getItem("polyx-email") || "";
        emailProof = localStorage.getItem("polyx-email-proof") || "";
      } catch {}
      const r = await fetch("/api/account/delete", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: proofEmail, emailProof, confirmCustodialWallet }),
      });
      const j = await r.json().catch(() => ({}));
      if (j.needsWalletConfirm) {
        setCustodialWallet(j.walletAddress || null);
        setDeleteStep("wallet");
        return;
      }
      if (!r.ok || !j.ok) throw new Error(j.error || "Could not delete the account.");
      try {
        localStorage.removeItem("polyx-email");
        localStorage.removeItem("polyx-email-proof");
        localStorage.removeItem("polyx-email-decision");
      } catch {}
      await signOut({ redirect: false }).catch(() => {});
      setEmail(null); setSignedIn(false); setDeleteStep("idle");
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : "Could not delete the account.");
      setDeleteStep("confirm");
    }
  };

  const card = `rounded-2xl border ${isDark ? "bg-white/[0.04] border-white/10" : "bg-white border-black/10"}`;
  const label = `text-[11px] font-semibold uppercase tracking-[0.14em] ${isDark ? "text-white/50" : "text-black/50"}`;
  const rowText = isDark ? "text-white/80" : "text-black/80";
  const subText = isDark ? "text-white/40" : "text-black/40";

  return (
    <div className={`mx-auto max-w-md space-y-4 ${isDark ? "text-white" : "text-gray-900"}`}>
      <h1 className="text-lg md:text-2xl font-bold px-1 pt-1">Settings</h1>

      {/* Account */}
      <div className={`${card} p-4 space-y-3`}>
        <p className={label}>Account</p>
        {email ? (
          <div className="flex items-center gap-3 px-1">
            <Mail className="h-4 w-4 text-[#D4785A]" />
            <span className={`text-sm truncate ${rowText}`}>{email}</span>
            <button
              onClick={() => setEmailAuthOpen(true)}
              className={`ml-auto text-xs ${subText} hover:text-[#D4785A] transition-colors`}
            >
              Change
            </button>
          </div>
        ) : (
          <button
            onClick={() => setEmailAuthOpen(true)}
            className={`w-full flex items-center gap-3 px-3 py-3 rounded-xl border transition-colors ${
              isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"
            }`}
          >
            <Mail className="h-4 w-4 text-[#D4785A]" />
            <span className={`text-sm ${rowText}`}>Sign in with email</span>
            <ChevronRight className={`ml-auto h-4 w-4 ${subText}`} />
          </button>
        )}
        {(email || signedIn) && (
          deleteStep === "idle" ? (
            <button
              onClick={() => setDeleteStep("confirm")}
              className={`w-full flex items-center gap-3 px-3 py-3 rounded-xl border transition-colors ${
                isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"
              }`}
            >
              <Trash2 className="h-4 w-4 text-[#EF8A80]" />
              <span className="text-sm text-[#EF8A80]">Delete account</span>
            </button>
          ) : (
            <div className={`rounded-xl border px-3 py-3 space-y-3 ${isDark ? "border-[#EF8A80]/30" : "border-[#EF8A80]/40"}`}>
              <p className={`text-sm ${rowText}`}>
                {deleteStep === "wallet"
                  ? `This also deletes the polyx.trade wallet${custodialWallet ? ` ${shortenAddress(custodialWallet, 4)}` : ""}. Funds in it are lost unless you exported its key.`
                  : "Delete your Polyx account?"}
              </p>
              {deleteError && <p className="text-xs text-[#EF8A80]">{deleteError}</p>}
              <div className="flex gap-2">
                <button
                  onClick={() => { setDeleteStep("idle"); setDeleteError(""); }}
                  disabled={deleteStep === "busy"}
                  className={`flex-1 py-2 rounded-lg text-sm border ${isDark ? "border-white/10 text-white/70" : "border-black/10 text-black/70"}`}
                >
                  Cancel
                </button>
                <button
                  onClick={() => deleteAccount(deleteStep === "wallet" || !!custodialWallet)}
                  disabled={deleteStep === "busy"}
                  className="flex-1 py-2 rounded-lg text-sm font-semibold bg-[#EF8A80] text-black disabled:opacity-50"
                >
                  {deleteStep === "busy" ? "Deleting..." : "Delete"}
                </button>
              </div>
            </div>
          )
        )}
      </div>

      {/* Wallet */}
      <div className={`${card} p-4 space-y-2`}>
        <p className={label}>Wallet</p>
        <Link
          href="/wallet"
          className={`flex items-center gap-3 px-3 py-3 rounded-xl border transition-colors ${
            isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"
          }`}
        >
          <KeyRound className="h-4 w-4 text-[#D4785A]" />
          <div className="flex-1 min-w-0">
            <p className={`text-sm ${rowText}`}>Export phrase, add or switch wallets</p>
            {wallet && (
              <p className={`text-xs font-mono ${subText}`}>
                {shortenAddress(wallet.publicKey, 6)}
                {accounts.length > 1 && ` · ${accounts.length} wallets`}
              </p>
            )}
          </div>
          <ChevronRight className={`h-4 w-4 ${subText}`} />
        </Link>
      </div>

      {/* Trading */}
      <div className={`${card} p-4 space-y-3`}>
        <p className={label}>Trading</p>
        <div className="flex items-center gap-2 px-1">
          <Fuel className={`h-4 w-4 ${subText}`} />
          <span className={`text-sm ${rowText}`}>Tip / priority fee</span>
          <div className="ml-auto flex items-center gap-1.5">
            {TIP_PRESETS.map((v) => (
              <button
                key={v}
                onClick={() => { setTip(v); setPriorityFeeSol(v); }}
                className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                  tip === v
                    ? "border-[#D4785A]/40 text-[#D4785A] bg-[#D4785A]/10"
                    : isDark ? "border-white/10 text-white/40" : "border-black/10 text-black/40"
                }`}
              >
                {v === 0 ? "0" : v}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Appearance */}
      <div className={`${card} p-4 space-y-2`}>
        <p className={label}>Appearance</p>
        <button
          onClick={toggleTheme}
          className={`w-full flex items-center gap-3 px-3 py-3 rounded-xl border transition-colors ${
            isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"
          }`}
        >
          {isDark ? <Moon className="h-4 w-4 text-[#D4785A]" /> : <Sun className="h-4 w-4 text-[#D4785A]" />}
          <span className={`text-sm ${rowText}`}>{isDark ? "Dark" : "Light"} theme</span>
        </button>
      </div>

      {/* Feel */}
      <div className={`${card} p-4 space-y-2`}>
        <p className={label}>Feel</p>
        {([
          { key: "haptics", on: haptics, Icon: Vibrate, text: "Haptics", set: (v: boolean) => { feelPrefs.setHaptics(v); setHaptics(v); } },
          { key: "sounds", on: sounds, Icon: Volume2, text: "Sounds", set: (v: boolean) => { feelPrefs.setSounds(v); setSounds(v); } },
        ] as const).map((r) => (
          <button
            key={r.key}
            data-feel="none"
            onClick={() => { r.set(!r.on); if (!r.on) feel("select"); }}
            className={`w-full flex items-center gap-3 px-3 py-3 rounded-xl border transition-colors ${
              isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"
            }`}
          >
            <r.Icon className="h-4 w-4 text-[#D4785A]" />
            <span className={`text-sm ${rowText}`}>{r.text}</span>
            <span className={`ml-auto h-5 w-9 rounded-full p-0.5 transition-colors ${r.on ? "bg-[#D4785A]" : isDark ? "bg-white/15" : "bg-black/15"}`}>
              <span className={`block h-4 w-4 rounded-full bg-white transition-transform ${r.on ? "translate-x-4" : ""}`} />
            </span>
          </button>
        ))}
      </div>

      {/* Community */}
      <div className={`${card} p-4 space-y-2`}>
        <p className={label}>Community</p>
        {SOCIALS.map((s) => (
          <a
            key={s.handle}
            href={s.href}
            target="_blank"
            rel="noopener noreferrer"
            className={`flex items-center gap-3 px-3 py-3 rounded-xl border transition-colors ${
              isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"
            }`}
          >
            <span className="h-4 w-4 flex items-center justify-center text-[13px] font-bold text-[#D4785A]">𝕏</span>
            <span className={`text-sm ${rowText}`}>{s.handle}</span>
            <span className={`text-xs ${subText}`}>{s.note}</span>
            <ExternalLink className={`ml-auto h-4 w-4 ${subText}`} />
          </a>
        ))}
      </div>

      <EmailAuthModal isOpen={emailAuthOpen} onClose={() => setEmailAuthOpen(false)} />
    </div>
  );
}

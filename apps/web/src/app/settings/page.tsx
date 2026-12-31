"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Mail, KeyRound, Moon, ChevronRight, Fuel, Vibrate, Volume2, Trash2, type LucideIcon } from "lucide-react";
import { signOut } from "next-auth/react";
import { feel, feelPrefs } from "@/lib/feel";
import { useThemeStore } from "@/stores/themeStore";
import { useMobileWalletStore, accountName } from "@/stores/mobileWalletStore";
import { ExportKeySheet } from "@/components/wallet/ExportKeySheet";
import { EmailAuthModal } from "@/components/auth/EmailAuthModal";
import { getPriorityFeeSol, setPriorityFeeSol } from "@/lib/mobileSwap";
import { cn } from "@/lib/utils";

const TIP_PRESETS = [0, 0.0001, 0.001];

const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const rowCls = "w-full flex items-center gap-3 px-4 py-3.5 text-left";
const mutedOf = (isDark: boolean) => (isDark ? "text-white/45" : "text-black/45");

function Section({ title, isDark, children }: { title: string; isDark: boolean; children: ReactNode }) {
  return (
    <section>
      <h2 className={cn("px-4 pb-1.5 text-[13px] font-semibold", mutedOf(isDark))}>{title}</h2>
      <div className={cn("overflow-hidden rounded-2xl", isDark ? "bg-white/[0.05]" : "bg-white")}>{children}</div>
    </section>
  );
}

function Toggle({ on, isDark }: { on: boolean; isDark: boolean }) {
  return (
    <span
      className={cn(
        "ml-auto h-[26px] w-[44px] shrink-0 rounded-full p-[3px] transition-colors",
        on ? (isDark ? "bg-white" : "bg-gray-900") : isDark ? "bg-white/15" : "bg-black/15"
      )}
    >
      <span
        className={cn(
          "block h-5 w-5 rounded-full shadow transition-transform",
          on ? (isDark ? "translate-x-[18px] bg-[#0a0a0a]" : "translate-x-[18px] bg-white") : "bg-white"
        )}
      />
    </span>
  );
}

function LinkRow({ Icon, label, value, onClick, disabled, isDark }: { Icon: LucideIcon; label: string; value?: string; onClick: () => void; disabled?: boolean; isDark: boolean }) {
  const muted = mutedOf(isDark);
  return (
    <button onClick={onClick} disabled={disabled} className={cn(rowCls, "press disabled:opacity-40")}>
      <Icon className={cn("h-[18px] w-[18px] shrink-0", isDark ? "text-white/60" : "text-black/55")} />
      <span className="flex-1 min-w-0 truncate text-[15px] font-medium">{label}</span>
      {value && <span className={cn("shrink-0 truncate max-w-[45%] text-[14px]", muted)}>{value}</span>}
      <ChevronRight className={cn("h-4 w-4 shrink-0", muted)} />
    </button>
  );
}

export default function SettingsPage() {
  const { isDark, setDark, shade, setShade } = useThemeStore();
  const theme: "light" | "midnight" | "onyx" = isDark ? shade : "light";
  const pickTheme = (t: "light" | "midnight" | "onyx") => {
    if (t === "light") { setDark(false); return; }
    setShade(t);
    setDark(true);
  };
  const { wallet, accounts } = useMobileWalletStore();

  const [email, setEmail] = useState<string | null>(null);
  const [emailAuthOpen, setEmailAuthOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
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

  const iconTone = isDark ? "text-white/60" : "text-black/55";

  return (
    <div className={cn("mx-auto max-w-md space-y-6 pb-6", isDark ? "text-white" : "text-gray-900")}>
      <h1 className="px-1 pt-2 text-[32px] font-bold leading-tight tracking-tight">Settings</h1>

      <Section title="Account" isDark={isDark}>
        <LinkRow isDark={isDark} Icon={Mail} label={email || "Sign in with email"} onClick={() => setEmailAuthOpen(true)} />
        {(email || signedIn) && (
          deleteStep === "idle" ? (
            <button onClick={() => setDeleteStep("confirm")} className={cn(rowCls, "press")}>
              <Trash2 className="h-[18px] w-[18px] shrink-0 text-down" />
              <span className="text-[15px] font-medium text-down">Delete account</span>
            </button>
          ) : (
            <div className="space-y-3 px-4 py-3.5">
              <p className="text-[15px]">
                {deleteStep === "wallet"
                  ? `This also deletes the polyx.trade wallet${custodialWallet ? ` ${shortAddr(custodialWallet)}` : ""}. Funds in it are lost unless you exported its key.`
                  : "Delete your Polyx account?"}
              </p>
              {deleteError && <p className="text-[13px] text-down">{deleteError}</p>}
              <div className="flex gap-2">
                <button
                  onClick={() => { setDeleteStep("idle"); setDeleteError(""); }}
                  disabled={deleteStep === "busy"}
                  className={cn("press flex-1 rounded-full py-2.5 text-[15px] font-semibold", isDark ? "bg-white/[0.08] text-white/80" : "bg-black/[0.05] text-black/75")}
                >
                  Cancel
                </button>
                <button
                  onClick={() => deleteAccount(deleteStep === "wallet" || !!custodialWallet)}
                  disabled={deleteStep === "busy"}
                  className="press flex-1 rounded-full bg-down py-2.5 text-[15px] font-semibold text-black disabled:opacity-50"
                >
                  {deleteStep === "busy" ? "Deleting..." : "Delete"}
                </button>
              </div>
            </div>
          )
        )}
      </Section>

      <Section title="Wallet" isDark={isDark}>
        <LinkRow
          isDark={isDark}
          Icon={KeyRound}
          label="Export private key"
          value={wallet ? accountName(wallet, accounts) || shortAddr(wallet.publicKey) : undefined}
          onClick={() => { setExportOpen(true); feel("tap"); }}
          disabled={!wallet}
        />
      </Section>

      <Section title="Trading" isDark={isDark}>
        <div className={rowCls}>
          <Fuel className={cn("h-[18px] w-[18px] shrink-0", iconTone)} />
          <span className="flex-1 min-w-0 truncate text-[15px] font-medium">Priority fee</span>
          <div className="flex shrink-0 items-center gap-1.5">
            {TIP_PRESETS.map((v) => (
              <button
                key={v}
                onClick={() => { setTip(v); setPriorityFeeSol(v); }}
                className={cn(
                  "press rounded-full px-2.5 py-1 text-[13px] font-semibold tabular-nums transition-colors",
                  tip === v ? "bg-[#D4785A] text-white" : isDark ? "bg-white/[0.08] text-white/60" : "bg-black/[0.05] text-black/55"
                )}
              >
                {v === 0 ? "0" : v}
              </button>
            ))}
          </div>
        </div>
      </Section>

      <Section title="Appearance" isDark={isDark}>
        <div className={rowCls}>
          <Moon className={cn("h-[18px] w-[18px] shrink-0", iconTone)} />
          <span className="flex-1 min-w-0 truncate text-[15px] font-medium">Theme</span>
          <div className="flex shrink-0 items-center gap-1.5">
            {([["midnight", "Midnight"], ["onyx", "Onyx"], ["light", "Light"]] as const).map(([id, label]) => (
              <button
                key={id}
                onClick={() => { if (theme !== id) { feel("select"); pickTheme(id); } }}
                className={cn(
                  "press rounded-full px-2.5 py-1 text-[13px] font-semibold transition-colors",
                  theme === id ? "bg-[#D4785A] text-white" : isDark ? "bg-white/[0.08] text-white/60" : "bg-black/[0.05] text-black/55"
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {([
          { key: "haptics", on: haptics, Icon: Vibrate, text: "Haptics", set: (v: boolean) => { feelPrefs.setHaptics(v); setHaptics(v); } },
          { key: "sounds", on: sounds, Icon: Volume2, text: "Sounds", set: (v: boolean) => { feelPrefs.setSounds(v); setSounds(v); } },
        ] as const).map((r) => (
          <button
            key={r.key}
            data-feel="none"
            onClick={() => { r.set(!r.on); if (!r.on) feel("select"); }}
            className={cn(rowCls, "press")}
          >
            <r.Icon className={cn("h-[18px] w-[18px] shrink-0", iconTone)} />
            <span className="text-[15px] font-medium">{r.text}</span>
            <Toggle on={r.on} isDark={isDark} />
          </button>
        ))}
      </Section>

      <ExportKeySheet open={exportOpen} onClose={() => setExportOpen(false)} isDark={isDark} />
      <EmailAuthModal isOpen={emailAuthOpen} onClose={() => setEmailAuthOpen(false)} />
    </div>
  );
}

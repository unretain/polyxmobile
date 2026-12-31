"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { Copy, Check, Eye, EyeOff, ChevronRight, AlertTriangle, Download, Plus } from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { feel } from "@/lib/feel";
import { generateWalletWithMnemonic, formatMnemonicForDisplay, deriveKeypairFromMnemonic, validateMnemonic } from "@/lib/mobileWallet";
import { socialSignIn, sessionEmailProof, appleAvailable, socialAvailable, isNativeApp, type SocialProvider } from "@/lib/socialSignIn";
import { useDemoStore } from "@/stores/demoStore";

// Watch-only address for the review demo: public key only, nothing can sign for it.
const DEMO_PK = "CqWUWE5smRkbhASVhozg6BYJ7NirBYoP4xM6P1vrgg4B";

interface WalletOnboardingProps {
  isOpen: boolean;
  onClose: () => void;
  /** When adding another account: open straight on create or import. */
  start?: "create" | "import";
}

type Step = "signup" | "verify-email" | "skip-warn" | "welcome-back" | "choose" | "create-intro" | "show-phrase" | "verify" | "complete" | "import";

// First-launch email decision ("skipped" or the verified address). Once made,
// reopening onboarding (e.g. Add wallet) starts at the wallet step directly.
const EMAIL_DECISION_KEY = "polyx-email-decision";
const EMAIL_KEY = "polyx-email";
const EMAIL_PROOF_KEY = "polyx-email-proof";

// Onboarding progress: which of the four stages this step belongs to.
const ONBOARDING_STAGES: Step[][] = [
  ["signup", "verify-email", "skip-warn"],
  ["welcome-back", "choose", "import", "create-intro", "show-phrase", "verify"],
  ["complete"],
];
const emailDecisionMade = () => {
  try { return !!localStorage.getItem(EMAIL_DECISION_KEY); } catch { return true; }
};

export function WalletOnboarding({ isOpen, onClose, start }: WalletOnboardingProps) {
  const router = useRouter();
  const { setWallet, setPendingMnemonic, pendingMnemonic, confirmBackup, storeMnemonic } = useMobileWalletStore();

  // Sign-in (Apple / Google / email) first whenever this device holds no wallet.
  // The saved decision only skips it when ADDING another account: it survives a
  // logout, so keying on it alone meant a signed-out phone never saw sign-in again
  // and went straight to minting a fresh wallet.
  const [step, setStep] = useState<Step>(() =>
    emailDecisionMade() && useMobileWalletStore.getState().accounts.length > 0 ? "choose" : "signup"
  );
  // Mounted once, opened many times (e.g. after a logout): decide again on each open.
  // Adding an account from the accounts sheet can skip "choose" straight to create or import.
  const started = useRef(false);
  useEffect(() => {
    if (!isOpen) { started.current = false; return; }
    if (started.current) return;
    started.current = true;
    const adding = emailDecisionMade() && useMobileWalletStore.getState().accounts.length > 0;
    if (adding && start === "create") { handleCreateNew(); return; }
    setStep(adding ? (start === "import" ? "import" : "choose") : "signup");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);
  const [words, setWords] = useState<string[]>([]);
  const [publicKey, setPublicKey] = useState("");
  const [copied, setCopied] = useState(false);
  const [showPhrase, setShowPhrase] = useState(false);
  const [verifyIndexes, setVerifyIndexes] = useState<number[]>([]);
  const [verifyInputs, setVerifyInputs] = useState<string[]>(["", "", ""]);
  const [verifyError, setVerifyError] = useState("");
  // Email sign-up flow (Resend code), optional, with an explicit skip warning.
  const [email, setEmail] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [emailToken, setEmailToken] = useState("");
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailError, setEmailError] = useState("");
  // Wallets already registered under this email but not on this device.
  const [knownWallets, setKnownWallets] = useState<string[]>([]);

  // Apple App Review account: "apple" in the email box asks for a password, and
  // "apple123" opens paper-trading demo mode on a watch-only address (no key, can't
  // sign). Every other entry is a normal email sign-in.
  const [demoAsk, setDemoAsk] = useState(false);
  const [demoPass, setDemoPass] = useState("");
  const isDemoUser = (v: string) => v.trim().toLowerCase() === "apple";
  const enterDemoLogin = () => {
    if (demoPass !== "apple123") { setEmailError("Wrong password."); return; }
    setWallet({ publicKey: DEMO_PK, hasBackedUp: true, createdAt: Date.now() });
    useDemoStore.getState().enterDemo();
    try { localStorage.setItem(EMAIL_DECISION_KEY, "demo"); } catch {}
    onClose();
  };

  const sendCode = async () => {
    if (isDemoUser(email)) { setDemoAsk(true); setEmailError(""); return; }
    const addr = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) { setEmailError("Enter a valid email."); return; }
    setEmailBusy(true); setEmailError("");
    try {
      const r = await fetch("/api/auth/email/send", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: addr }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Could not send the code.");
      setEmailToken(j.token);
      setEmailCode("");
      setStep("verify-email");
    } catch (e) {
      setEmailError(e instanceof Error ? e.message : "Could not send the code.");
    } finally { setEmailBusy(false); }
  };

  const verifyEmailCode = async () => {
    setEmailBusy(true); setEmailError("");
    try {
      const r = await fetch("/api/auth/email/verify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), code: emailCode.trim(), token: emailToken }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Wrong code.");
      await continueWithProof(email.trim(), j.proof);
    } catch (e) {
      setEmailError(e instanceof Error ? e.message : "Wrong code.");
    } finally { setEmailBusy(false); }
  };

  // Shared by the email code, Apple and Google: remember the verified email,
  // then offer any wallet already linked to it before minting a new one.
  const continueWithProof = async (addr: string, proof: string) => {
    try {
      localStorage.setItem(EMAIL_KEY, addr);
      localStorage.setItem(EMAIL_PROOF_KEY, proof);
      localStorage.setItem(EMAIL_DECISION_KEY, addr);
    } catch {}
    setEmail(addr);
    try {
      const lr = await fetch("/api/wallet/lookup", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: addr, emailProof: proof }),
      });
      const lj = await lr.json().catch(() => ({}));
      const known: string[] = Array.isArray(lj.wallets) ? lj.wallets : [];
      const local = new Set(useMobileWalletStore.getState().accounts.map((a) => a.publicKey));
      const missing = known.filter((a) => !local.has(a));
      if (missing.length > 0) {
        setKnownWallets(missing);
        setStep("welcome-back");
        return;
      }
    } catch { /* lookup is best-effort */ }
    setStep("choose");
  };

  const [socialBusy, setSocialBusy] = useState<SocialProvider | null>(null);
  const continueWithSocial = async (provider: SocialProvider) => {
    setSocialBusy(provider); setEmailError("");
    try {
      const done = await socialSignIn(provider, window.location.href);
      if (!done) return; // website: the page is redirecting to the provider
      const p = await sessionEmailProof();
      if (p) await continueWithProof(p.email, p.proof);
      else {
        // Signed in, but the provider kept the email private.
        try { localStorage.setItem(EMAIL_DECISION_KEY, provider); } catch {}
        setStep("choose");
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Sign-in failed.";
      if (msg !== "cancelled") setEmailError(msg);
    } finally { setSocialBusy(null); }
  };

  // Back from the website's Apple / Google redirect: pick the session up.
  useEffect(() => {
    if (!isOpen || step !== "signup" || isNativeApp()) return;
    let alive = true;
    sessionEmailProof().then((p) => { if (alive && p) continueWithProof(p.email, p.proof); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Import wallet state
  // One box per word. Pasting a whole phrase into any box fills them all.
  const [importCount, setImportCount] = useState<12 | 24>(12);
  const [importWords, setImportWords] = useState<string[]>(() => Array(12).fill(""));
  const importRefs = useRef<(HTMLInputElement | null)[]>([]);
  const importPhrase = importWords.map((w) => w.trim()).filter(Boolean).join(" ");
  const setImportPhrase = (p: string) => setImportWords(Array(importCount).fill("").map((_, i) => p.split(/\s+/)[i] ?? ""));
  const importFilled = importWords.every((w) => w.trim());
  const setImportWord = (i: number, value: string) => {
    const parts = value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    setImportError("");
    if (parts.length > 1) {
      // A pasted phrase: 24 words switches the grid to 24.
      const count: 12 | 24 = parts.length > 12 ? 24 : importCount;
      setImportCount(count);
      setImportWords(Array.from({ length: count }, (_, k) => (k < i ? importWords[k] ?? "" : parts[k - i] ?? "")));
      importRefs.current[Math.min(i + parts.length, count - 1)]?.focus();
      return;
    }
    setImportWords((ws) => ws.map((w, k) => (k === i ? value.replace(/\s/g, "").toLowerCase() : w)));
    if (/\s$/.test(value) && parts.length === 1) importRefs.current[i + 1]?.focus();
  };
  const [importError, setImportError] = useState("");
  useEffect(() => { if (importError) feel("error"); }, [importError]);
  // Land the success tap on the pop, right as the check finishes drawing (globals.css timings).
  useEffect(() => {
    if (step !== "complete") return;
    const t = setTimeout(() => feel("success"), 1300);
    return () => clearTimeout(t);
  }, [step]);
  const [importing, setImporting] = useState(false);

  // Register wallet with backend (encrypted storage)
  const registerWallet = async (pk: string) => {
    try {
      await fetch("/api/wallet/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: pk,
          email: (typeof localStorage !== "undefined" && localStorage.getItem(EMAIL_KEY)) || undefined,
          emailProof: (typeof localStorage !== "undefined" && localStorage.getItem(EMAIL_PROOF_KEY)) || undefined,
        }),
      });
    } catch {
      // Silent fail - wallet still works locally
      console.error("Failed to register wallet with backend");
    }
  };

  // Generate wallet when creating new
  const handleCreateNew = async () => {
    const { mnemonic, publicKey: pk } = generateWalletWithMnemonic();
    setPendingMnemonic(mnemonic);
    setWords(formatMnemonicForDisplay(mnemonic));
    setPublicKey(pk);

    // Store wallet (without backup confirmation yet)
    setWallet({
      publicKey: pk,
      hasBackedUp: false,
      createdAt: Date.now(),
    });
    // Persist the encrypted key NOW so signing works even if backup is skipped.
    storeMnemonic(mnemonic);

    // Register with backend (public key only, the seed phrase never leaves the device)
    registerWallet(pk);

    // No seed-phrase ceremony during onboarding: the encrypted key is already
    // stored on-device, and the phrase is exportable any time from the Wallet
    // page (Export phrase). Straight to done.
    setPendingMnemonic(null);
    setStep("complete");
  };


  // Generate random verify indexes when moving to verify step
  useEffect(() => {
    if (step === "verify" && words.length > 0) {
      const indexes: number[] = [];
      while (indexes.length < 3) {
        const rand = Math.floor(Math.random() * 12);
        if (!indexes.includes(rand)) indexes.push(rand);
      }
      setVerifyIndexes(indexes.sort((a, b) => a - b));
      setVerifyInputs(["", "", ""]);
      setVerifyError("");
    }
  }, [step, words]);

  // (The old redirect into the show-phrase ceremony is gone: creating a wallet
  // completes immediately, and the phrase lives behind Wallet -> Export phrase.)

  // Cleanup sensitive data on unmount
  useEffect(() => {
    return () => {
      setWords([]);
      setImportPhrase("");
    };
  }, []);

  if (!isOpen) return null;

  const handleCopy = async (e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    e.stopPropagation();

    if (pendingMnemonic) {
      try {
        // Try modern clipboard API first
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(pendingMnemonic);
        } else {
          // Fallback for older browsers/iOS
          const textArea = document.createElement('textarea');
          textArea.value = pendingMnemonic;
          textArea.style.position = 'fixed';
          textArea.style.left = '-9999px';
          textArea.style.top = '-9999px';
          document.body.appendChild(textArea);
          textArea.focus();
          textArea.select();
          document.execCommand('copy');
          document.body.removeChild(textArea);
        }
        setCopied(true);
        // Clear clipboard after 30 seconds for security
        setTimeout(async () => {
          try {
            if (navigator.clipboard && navigator.clipboard.readText) {
              const current = await navigator.clipboard.readText();
              if (current === pendingMnemonic) {
                await navigator.clipboard.writeText("");
              }
            }
          } catch {
            // Clipboard access may be denied - that's ok
          }
        }, 30000);
        setTimeout(() => setCopied(false), 2000);
      } catch (err) {
        console.error('Copy failed:', err);
        // Still show copied feedback even if fallback was used
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    }
  };

  const handleVerify = () => {
    const correct = verifyIndexes.every(
      (wordIndex, i) => verifyInputs[i].toLowerCase().trim() === words[wordIndex].toLowerCase()
    );

    if (correct) {
      confirmBackup();
      setStep("complete");
    } else {
      setVerifyError("Words don't match. Please try again.");
    }
  };

  const handleComplete = () => {
    // Clear sensitive data from memory before closing
    setWords([]);
    setPendingMnemonic("");
    onClose();
    router.push("/");
  };

  const handleSkipVerify = () => {
    // Clear sensitive data from memory
    setWords([]);
    setPendingMnemonic("");
    // Allow skip but mark as not backed up
    onClose();
    router.push("/");
  };

  const handleImportWallet = async () => {
    setImportError("");
    setImporting(true);

    try {
      const phrase = importPhrase.trim().toLowerCase();

      // Validate mnemonic
      if (!validateMnemonic(phrase)) {
        setImportError("Invalid recovery phrase. Please check and try again.");
        setImporting(false);
        return;
      }

      // Derive keypair from mnemonic
      const { publicKey: pk } = deriveKeypairFromMnemonic(phrase);

      // Set pending mnemonic so it gets encrypted on confirmBackup
      setPendingMnemonic(phrase);

      // Store wallet (will be updated with encrypted mnemonic on confirmBackup)
      setWallet({
        publicKey: pk,
        hasBackedUp: true, // Assume they have it backed up since they're importing
        createdAt: Date.now(),
      });
      // Persist the encrypted key immediately so signing works right away.
      storeMnemonic(phrase);

      // Call confirmBackup to encrypt and store the mnemonic
      confirmBackup();

      // Register with backend (public key only, the seed phrase never leaves the device)
      registerWallet(pk);

      // Clear sensitive data from state immediately after use
      setImportPhrase("");

      setPublicKey(pk);
      setStep("complete");
    } catch (err) {
      setImportError("Failed to import wallet. Please check your recovery phrase.");
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] overflow-y-auto bg-[#0a0a0a]">
      {/* Full-page onboarding, the app IS this flow until a wallet exists */}
      <div className="relative mx-auto w-full max-w-md min-h-dvh flex flex-col justify-center pb-16">
        {/* Content - pt-safe accounts for iOS notch/status bar */}
        <div className="p-6 pt-16 sm:pt-6" style={{ paddingTop: 'max(4rem, var(--sat) + 1rem)' }}>
          {/* Choose: Create or Import */}
          {step === "signup" && (
            <div className="flex min-h-[70vh] flex-col justify-center space-y-8">
              <div className="text-center">
                <h1 className="text-5xl font-bold tracking-tight mb-3">
                  <span className="text-white">[poly</span>
                  <span className="text-[#D4785A]">x</span>
                  <span className="text-white">]</span>
                </h1>
                <p className="text-white/50">Live Solana memecoin trading</p>
              </div>

              <div className="space-y-3">
                {appleAvailable() && (
                  <button
                    onClick={() => continueWithSocial("apple")}
                    disabled={!!socialBusy || emailBusy}
                    type="button"
                    className="w-full flex items-center justify-center gap-2.5 bg-white text-black font-semibold py-4 rounded-xl transition-opacity hover:opacity-90 disabled:opacity-50 touch-manipulation"
                  >
                    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor" aria-hidden>
                      <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
                    </svg>
                    {socialBusy === "apple" ? "Signing in..." : "Continue with Apple"}
                  </button>
                )}
                {socialAvailable() && (<>
                <button
                  onClick={() => continueWithSocial("google")}
                  disabled={!!socialBusy || emailBusy}
                  type="button"
                  className="w-full flex items-center justify-center gap-2.5 bg-white/5 hover:bg-white/10 border border-white/10 text-white font-semibold py-4 rounded-xl transition-colors disabled:opacity-50 touch-manipulation"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/google-logo.png" alt="" className="h-5 w-5" />
                  {socialBusy === "google" ? "Signing in..." : "Continue with Google"}
                </button>
                <div className="flex items-center gap-3 py-1 text-xs text-white/30">
                  <div className="h-px flex-1 bg-white/10" />
                  or
                  <div className="h-px flex-1 bg-white/10" />
                </div>
                </>)}
                <input
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (demoAsk && !isDemoUser(e.target.value)) { setDemoAsk(false); setDemoPass(""); setEmailError(""); }
                  }}
                  onKeyDown={(e) => { if (e.key === "Enter") sendCode(); }}
                  placeholder="you@email.com"
                  autoCapitalize="none"
                  autoCorrect="off"
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3.5 text-white placeholder-white/30 outline-none focus:border-[#D4785A]/50 transition-colors"
                />
                {demoAsk && (
                  <input
                    type="password"
                    value={demoPass}
                    onChange={(e) => { setDemoPass(e.target.value); setEmailError(""); }}
                    onKeyDown={(e) => { if (e.key === "Enter") enterDemoLogin(); }}
                    placeholder="Password"
                    autoFocus
                    autoCapitalize="none"
                    autoCorrect="off"
                    className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3.5 text-white placeholder-white/30 outline-none focus:border-[#D4785A]/50 transition-colors"
                  />
                )}
                {emailError && <p className="text-sm text-down">{emailError}</p>}
                <button
                  onClick={demoAsk ? enterDemoLogin : sendCode}
                  disabled={emailBusy}
                  type="button"
                  className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors disabled:opacity-50 touch-manipulation"
                >
                  {emailBusy ? "Sending code..." : demoAsk ? "Sign in" : "Continue with email"}
                </button>
              </div>
            </div>
          )}

          {step === "verify-email" && (
            <div className="space-y-6">
              <div className="text-center">
                <h2 className="text-2xl font-bold text-white mb-3">Check your inbox</h2>
                <p className="text-white/60 text-sm">
                  We sent a 6-digit code to <span className="text-white">{email.trim()}</span>
                </p>
              </div>
              <div className="space-y-3">
                <input
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={emailCode}
                  onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, ""))}
                  onKeyDown={(e) => { if (e.key === "Enter" && emailCode.length === 6) verifyEmailCode(); }}
                  placeholder="000000"
                  autoFocus
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3.5 text-white text-center text-2xl font-semibold tracking-[0.5em] placeholder-white/20 outline-none focus:border-[#D4785A]/50 transition-colors"
                />
                {emailError && <p className="text-sm text-down text-center">{emailError}</p>}
                <button
                  onClick={verifyEmailCode}
                  disabled={emailBusy || emailCode.length !== 6}
                  type="button"
                  className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors disabled:opacity-50 touch-manipulation"
                >
                  {emailBusy ? "Verifying..." : "Verify"}
                </button>
                <div className="flex items-center justify-center gap-4 text-sm">
                  <button onClick={sendCode} disabled={emailBusy} type="button" className="text-white/40 hover:text-white/70 transition-colors">
                    Resend code
                  </button>
                  <button onClick={() => { setStep("signup"); setEmailError(""); }} type="button" className="text-white/40 hover:text-white/70 transition-colors">
                    Change email
                  </button>
                </div>
              </div>
            </div>
          )}

          {step === "welcome-back" && (
            <div className="space-y-6">
              <div className="text-center">
                <h2 className="text-2xl font-bold text-white mb-3">Welcome back</h2>
                <p className="text-white/60 text-sm">
                  This email is already linked to {knownWallets.length === 1 ? "a wallet" : `${knownWallets.length} wallets`}:
                </p>
              </div>
              <div className="space-y-2">
                {knownWallets.slice(0, 4).map((a) => (
                  <div key={a} className="px-4 py-3 rounded-xl bg-white/5 border border-white/10 text-sm font-mono text-white/70 truncate">
                    {a.slice(0, 8)}...{a.slice(-6)}
                  </div>
                ))}
              </div>
              <p className="text-white/50 text-sm text-center">
                Your email can&apos;t restore a wallet by itself. To use it on this device, import its 12-word recovery phrase.
              </p>
              <div className="space-y-3">
                <button
                  onClick={() => setStep("import")}
                  type="button"
                  className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors touch-manipulation"
                >
                  Import that wallet
                </button>
                <button
                  onClick={() => setStep("choose")}
                  type="button"
                  className="w-full bg-white/5 hover:bg-white/10 border border-white/10 text-white font-semibold py-4 rounded-xl transition-colors touch-manipulation"
                >
                  Create a new wallet instead
                </button>
              </div>
            </div>
          )}

          {step === "skip-warn" && (
            <div className="space-y-6">
              <div className="text-center">
                <div className="w-20 h-20 rounded-full bg-down/15 flex items-center justify-center mx-auto mb-6">
                  <AlertTriangle className="w-10 h-10 text-down" />
                </div>
                <h2 className="text-2xl font-bold text-white mb-3">No email, no safety net</h2>
                <p className="text-white/60 text-sm leading-relaxed">
                  Without an email, your 12-word recovery phrase is the <span className="text-white font-semibold">only</span> way
                  into this wallet. Lose the phrase and the wallet is gone. Nobody can recover it, including us.
                </p>
              </div>
              <div className="space-y-3">
                <button
                  onClick={() => {
                    try { localStorage.setItem(EMAIL_DECISION_KEY, "skipped"); } catch {}
                    setStep("choose");
                  }}
                  type="button"
                  className="w-full bg-white/5 hover:bg-white/10 border border-white/10 text-white font-semibold py-4 rounded-xl transition-colors touch-manipulation"
                >
                  I understand
                </button>
                <button
                  onClick={() => { setStep("signup"); setEmailError(""); }}
                  type="button"
                  className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors touch-manipulation"
                >
                  Go back
                </button>
              </div>
            </div>
          )}

          {step === "choose" && (
            <div className="space-y-6">
              <div className="text-center">
                <h1 className="text-4xl font-bold tracking-tight mb-6">
                  <span className="text-white">[poly</span>
                  <span className="text-[#D4785A]">x</span>
                  <span className="text-white">]</span>
                </h1>
                <h2 className="text-2xl font-bold text-white mb-3">Welcome to Polyx</h2>
                <p className="text-white/60">
                  Create a new wallet or import an existing one to get started.
                </p>
              </div>

              <div className="space-y-3">
                <button
                  onClick={handleCreateNew}
                  onTouchEnd={(e) => { e.preventDefault(); handleCreateNew(); }}
                  type="button"
                  className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] active:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors flex items-center justify-center gap-3 cursor-pointer touch-manipulation"
                >
                  <Plus className="w-5 h-5" />
                  Create New Wallet
                </button>

                <button
                  onClick={() => setStep("import")}
                  onTouchEnd={(e) => { e.preventDefault(); setStep("import"); }}
                  type="button"
                  className="w-full bg-white/5 hover:bg-white/10 active:bg-white/20 border border-white/10 text-white font-semibold py-4 rounded-xl transition-colors flex items-center justify-center gap-3 cursor-pointer touch-manipulation"
                >
                  <Download className="w-5 h-5" />
                  Import Existing Wallet
                </button>

              </div>
            </div>
          )}

          {/* Import Wallet */}
          {step === "import" && (
            <div className="space-y-5">
              <div className="text-center mb-2">
                <h2 className="text-xl font-semibold text-white">Import Wallet</h2>
              </div>

              <div className="flex justify-center">
                <div className="flex items-center p-0.5 rounded-xl border bg-white/5 border-white/10">
                  {([12, 24] as const).map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => {
                        setImportCount(n);
                        setImportWords((ws) => Array.from({ length: n }, (_, k) => ws[k] ?? ""));
                        setImportError("");
                      }}
                      className={`px-4 py-1.5 rounded-[10px] text-xs font-medium transition-colors ${
                        importCount === n ? "bg-[#D4785A] text-white" : "text-white/50 hover:text-white/80"
                      }`}
                    >
                      {n} words
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                {importWords.map((w, i) => (
                  <label
                    key={i}
                    className="flex items-center gap-1.5 bg-white/5 border border-white/10 rounded-lg px-2 py-2 focus-within:border-[#D4785A]/50 transition-colors"
                  >
                    <span className="w-4 shrink-0 text-right text-[11px] text-white/30 tabular-nums">{i + 1}</span>
                    <input
                      ref={(el) => { importRefs.current[i] = el; }}
                      value={w}
                      onChange={(e) => setImportWord(i, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); importRefs.current[i + 1]?.focus(); }
                        if (e.key === "Backspace" && !w && i > 0) importRefs.current[i - 1]?.focus();
                      }}
                      className="w-full min-w-0 bg-transparent text-sm text-white outline-none"
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                  </label>
                ))}
              </div>

              {importError && (
                <div className="bg-red-500/10 border border-red-500/30 rounded-xl px-4 py-3">
                  <p className="text-sm text-red-400">{importError}</p>
                </div>
              )}

              <div className="pt-2 space-y-3">
                <button
                  onClick={handleImportWallet}
                  disabled={!importFilled || importing}
                  className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  {importing ? (
                    <>
                      <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      Importing...
                    </>
                  ) : (
                    <>
                      Import Wallet
                      <ChevronRight className="w-5 h-5" />
                    </>
                  )}
                </button>

                <button
                  onClick={() => setStep("choose")}
                  className="w-full text-white/40 hover:text-white/60 py-2 text-sm transition-colors"
                >
                  Back
                </button>
              </div>
            </div>
          )}

          {/* Create Intro */}
          {step === "create-intro" && (
            <div className="space-y-6">
              <div className="text-center">
                <h1 className="text-4xl font-bold tracking-tight mb-6">
                  <span className="text-white">[poly</span>
                  <span className="text-[#D4785A]">x</span>
                  <span className="text-white">]</span>
                </h1>
                <h2 className="text-2xl font-bold text-white mb-3">Your Wallet is Ready</h2>
                <p className="text-white/60">
                  Save your recovery phrase to keep your funds safe.
                </p>
              </div>


              <button
                onClick={() => setStep("show-phrase")}
                className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors flex items-center justify-center gap-2"
              >
                View Recovery Phrase
                <ChevronRight className="w-5 h-5" />
              </button>
            </div>
          )}

          {step === "show-phrase" && (
            <div className="space-y-5">
              <div className="text-center mb-2">
                <h2 className="text-xl font-bold text-white mb-2">Your Recovery Phrase</h2>
              </div>

              {/* Security Warning */}

              {/* Phrase Grid */}
              <div className="relative">
                <div className={`grid grid-cols-3 gap-2 ${!showPhrase ? "blur-md select-none" : ""}`}>
                  {words.map((word, i) => (
                    <div
                      key={i}
                      className="bg-white/5 border border-white/10 rounded-lg px-3 py-2.5 text-center"
                    >
                      <span className="text-white/40 text-xs mr-1">{i + 1}.</span>
                      <span className="text-white font-mono">{word}</span>
                    </div>
                  ))}
                </div>

                {!showPhrase && (
                  <button
                    onClick={() => setShowPhrase(true)}
                    className="absolute inset-0 flex items-center justify-center bg-black/20 rounded-xl"
                  >
                    <div className="bg-white/10 backdrop-blur-sm rounded-full px-4 py-2 flex items-center gap-2 text-white">
                      <Eye className="w-5 h-5" />
                      <span>Tap to reveal</span>
                    </div>
                  </button>
                )}
              </div>

              {showPhrase && (
                <>
                  {/* Copy button */}
                  <button
                    onClick={handleCopy}
                    onTouchEnd={handleCopy}
                    type="button"
                    className="w-full flex items-center justify-center gap-2 bg-white/5 hover:bg-white/10 active:bg-white/20 border border-white/10 rounded-xl py-3 text-white transition-colors cursor-pointer touch-manipulation"
                  >
                    {copied ? (
                      <>
                        <Check className="w-5 h-5 text-green-400" />
                        <span className="text-green-400">Copied!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-5 h-5" />
                        <span>Copy to clipboard</span>
                      </>
                    )}
                  </button>

                  <button
                    onClick={() => setShowPhrase(false)}
                    className="w-full flex items-center justify-center gap-2 text-white/40 hover:text-white/60 py-2 transition-colors"
                  >
                    <EyeOff className="w-4 h-4" />
                    <span className="text-sm">Hide phrase</span>
                  </button>
                </>
              )}

              <div className="pt-2 space-y-3">
                <button
                  onClick={() => setStep("verify")}
                  className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors"
                >
                  I&apos;ve Saved It
                </button>

                <button
                  onClick={handleSkipVerify}
                  className="w-full text-white/40 hover:text-white/60 py-2 text-sm transition-colors"
                >
                  Skip for now (not recommended)
                </button>
              </div>
            </div>
          )}

          {step === "verify" && (
            <div className="space-y-5">
              <div className="text-center mb-2">
                <h2 className="text-xl font-bold text-white mb-2">Verify Your Phrase</h2>
              </div>

              <div className="space-y-3">
                {verifyIndexes.map((wordIndex, i) => (
                  <div key={wordIndex}>
                    <label className="block text-sm text-white/60 mb-1.5">
                      Word #{wordIndex + 1}
                    </label>
                    <input
                      type="text"
                      value={verifyInputs[i]}
                      onChange={(e) => {
                        const newInputs = [...verifyInputs];
                        newInputs[i] = e.target.value;
                        setVerifyInputs(newInputs);
                        setVerifyError("");
                      }}
                      placeholder={`Enter word ${wordIndex + 1}`}
                      className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder-white/30 outline-none focus:border-[#D4785A]/50 transition-colors font-mono"
                      autoComplete="off"
                      autoCapitalize="none"
                    />
                  </div>
                ))}
              </div>

              {verifyError && (
                <div className="bg-red-500/10 border border-red-500/30 rounded-xl px-4 py-3">
                  <p className="text-sm text-red-400">{verifyError}</p>
                </div>
              )}

              <div className="pt-2 space-y-3">
                <button
                  onClick={handleVerify}
                  disabled={verifyInputs.some((v) => !v.trim())}
                  className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Verify
                </button>

                <button
                  onClick={() => setStep("show-phrase")}
                  className="w-full text-white/40 hover:text-white/60 py-2 text-sm transition-colors"
                >
                  Go back and view phrase
                </button>
              </div>
            </div>
          )}

          {step === "complete" && (
            <div className="space-y-6">
              <div className="text-center">
                <svg viewBox="0 0 80 80" className="swirl-done w-24 h-24 mx-auto mb-6 text-up" aria-hidden>
                  <circle cx="40" cy="40" r="36" fill="none" stroke="currentColor" strokeOpacity="0.12" strokeWidth="3" />
                  <circle className="swirl-ring" cx="40" cy="40" r="36" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                  <path className="swirl-check" d="M26 41 L36 51 L55 31" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <h2 className="text-2xl font-semibold text-white">You&apos;re all set</h2>
              </div>

              <button
                onClick={handleComplete}
                className="w-full bg-[#D4785A] hover:bg-[#DE8A6E] text-white font-semibold py-4 rounded-xl transition-colors flex items-center justify-center gap-2"
              >
                Start Trading
                <ChevronRight className="w-5 h-5" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Progress dots */}
      <div className="pointer-events-none fixed bottom-0 left-0 right-0 z-10 flex justify-center pb-6"
        style={{ paddingBottom: "max(var(--sab), 24px)" }}>
        <div className="flex items-center gap-2">
          {ONBOARDING_STAGES.map((group, i) => {
            const active = ONBOARDING_STAGES.findIndex((g) => g.includes(step));
            return (
              <span
                key={i}
                className={`h-1.5 rounded-full transition-all duration-300 ${
                  i === active ? "w-6 bg-[#D4785A]" : i < active ? "w-1.5 bg-[#D4785A]/50" : "w-1.5 bg-white/15"
                }`}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

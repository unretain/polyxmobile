"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  X,
  CreditCard,
  DollarSign,
  Loader2,
  CheckCircle2,
  ExternalLink,
} from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useThemeStore } from "@/stores/themeStore";
import { shortenAddress } from "@/lib/wallet";
import { cn } from "@/lib/utils";
import { useDemoStore } from "@/stores/demoStore";
import { getSolPrice } from "@/lib/solana-data";
import { USDC_MINT } from "@/lib/jupiter";

const PRESETS = ["25", "50", "100", "250"];
const TX_KEY = "polyx-onramp-tx";

type Step = "form" | "waiting" | "success";

interface OnrampModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Set when the user just came back from MoonPay's redirect. */
  returnTransactionId?: string | null;
}

export function OnrampModal({ isOpen, onClose, returnTransactionId }: OnrampModalProps) {
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();

  const [step, setStep] = useState<Step>("form");
  const [email, setEmail] = useState("");
  const [amount, setAmount] = useState("50");
  const [customAmount, setCustomAmount] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState("");
  const [sandbox, setSandbox] = useState(false);
  const [txId, setTxId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [chainTx, setChainTx] = useState<string | null>(null);
  const [delivered, setDelivered] = useState<number | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const effectiveAmount = customAmount || amount;

  // Receipt email pre-fills from the verified sign-up email (editable).
  useEffect(() => {
    if (!isOpen || email) return;
    try {
      const saved = localStorage.getItem("polyx-email");
      if (saved) setEmail(saved);
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const poll = useCallback(async (id: string) => {
    try {
      const r = await fetch(`/api/onramp/moonpay/status?id=${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      const s = await r.json();
      if (!s?.ok) return;
      setStatus(s.status);
      if (s.cryptoTransactionId) setChainTx(s.cryptoTransactionId);
      if (typeof s.quoteCurrencyAmount === "number") setDelivered(s.quoteCurrencyAmount);
      if (s.status === "completed") {
        setStep("success");
        if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
        try { localStorage.removeItem(TX_KEY); } catch {}
      }
      if (s.status === "failed") {
        setError(s.failureReason || "That payment did not go through. Try again or use a different card.");
        if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
      }
    } catch { /* keep polling */ }
  }, []);

  // Coming back from MoonPay: pick the transaction back up and watch it.
  useEffect(() => {
    if (!isOpen) return;
    const id = returnTransactionId || (() => {
      try { return localStorage.getItem(TX_KEY); } catch { return null; }
    })();
    if (!id) return;
    setTxId(id);
    setStep("waiting");
    poll(id);
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(() => poll(id), 5000);
    return () => {
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    };
  }, [isOpen, returnTransactionId, poll]);

  if (!isOpen) return null;

  const startCheckout = async () => {
    if (!wallet?.publicKey) {
      setError("No wallet found. Create a wallet first.");
      return;
    }
    // Demo (App Review account): no card is charged. The USDC lands in the paper
    // wallet at once, valued at the live SOL price, and shows on the success screen.
    const demo = useDemoStore.getState();
    if (demo.isDemo) {
      const usd = Number(effectiveAmount);
      if (!(usd > 0)) { setError("Enter an amount."); return; }
      setIsCreating(true);
      setError("");
      const solUsd = await getSolPrice().catch(() => 0);
      demo.paperDeposit(USDC_MINT, "USDC", usd, solUsd > 0 ? usd / solUsd : 0);
      setDelivered(usd);
      setChainTx(null);
      setStep("success");
      setIsCreating(false);
      return;
    }

    setIsCreating(true);
    setError("");
    try {
      const r = await fetch("/api/onramp/moonpay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          walletAddress: wallet.publicKey,
          amount: Number(effectiveAmount),
          email: email.trim() || undefined,
        }),
      });
      const j = await r.json();
      if (!r.ok || !j.url) throw new Error(j.error || "Could not start checkout.");

      setTxId(j.externalTransactionId);
      setSandbox(!!j.sandbox);
      try { localStorage.setItem(TX_KEY, j.externalTransactionId); } catch {}

      // A new tab, not an iframe: MoonPay cannot offer Apple Pay or Google Pay
      // inside an embedded frame, and in the iOS app this hands off to the
      // system browser where those wallets work.
      window.open(j.url, "_blank", "noopener,noreferrer");
      setStep("waiting");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start checkout.");
    } finally {
      setIsCreating(false);
    }
  };

  const handleClose = () => {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    setStep("form");
    setError("");
    setTxId(null);
    setStatus(null);
    setChainTx(null);
    setDelivered(null);
    onClose();
  };

  const label = `text-xs uppercase tracking-wide ${isDark ? "text-white/40" : "text-gray-500"}`;
  const inputCls = cn(
    "mt-1 w-full px-3 py-2.5 text-sm rounded-xl border outline-none transition-colors focus:border-[#D4785A]/60",
    isDark
      ? "bg-white/5 border-white/10 text-white placeholder-white/30"
      : "bg-white border-gray-200 text-gray-900 placeholder-gray-400"
  );

  const statusLine =
    status === "completed" ? "Delivered"
    : status === "pending" ? "Payment received, delivering your USDC"
    : status === "waitingAuthorization" ? "Waiting on your bank to authorize"
    : status === "waitingPayment" ? "Waiting for payment"
    : status === "failed" ? "Payment failed"
    : "Waiting for payment";

  return (
    <div className="fixed inset-0 z-[120] flex items-end sm:items-center justify-center sm:p-4">
      <div
        className={`absolute inset-0 backdrop-blur-sm ${isDark ? "bg-black/60" : "bg-black/40"}`}
        onClick={handleClose}
      />

      <div
        className={cn(
          "relative w-full sm:max-w-md max-h-[92dvh] overflow-y-auto rounded-t-3xl sm:rounded-2xl border shadow-2xl",
          isDark ? "bg-[#111] border-white/10" : "bg-white border-gray-200"
        )}
      >
        <div
          className={cn(
            "sticky top-0 z-10 flex items-center justify-between p-4 border-b backdrop-blur-xl",
            isDark ? "border-white/10 bg-[#111]/90" : "border-gray-200 bg-white/90"
          )}
        >
          <div className="flex items-center gap-2">
            <CreditCard className="h-5 w-5 text-[#D4785A]" />
            <h2 className={`text-lg font-semibold ${isDark ? "text-white" : "text-gray-900"}`}>
              Buy USDC
            </h2>
            {sandbox && (
              <span className="px-1.5 py-0.5 rounded-full text-[9px] font-semibold uppercase tracking-wide text-[#D4785A] bg-[#D4785A]/10">
                test mode
              </span>
            )}
          </div>
          <button
            onClick={handleClose}
            className={`p-1.5 rounded-full transition-colors ${
              isDark ? "hover:bg-white/10 text-white/60" : "hover:bg-black/10 text-gray-500"
            }`}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-4">
          {step === "success" ? (
            <div className="py-8 text-center space-y-4">
              <CheckCircle2 className="h-14 w-14 mx-auto text-up" />
              <div>
                <p className={`text-lg font-semibold ${isDark ? "text-white" : "text-gray-900"}`}>
                  Purchase complete
                </p>
                <p className={`mt-1 text-sm ${isDark ? "text-white/50" : "text-gray-500"}`}>
                  {delivered ? `${delivered} USDC` : "Your USDC"} landed in{" "}
                  <span className="font-mono">{shortenAddress(wallet?.publicKey || "", 4)}</span>
                </p>
              </div>
              {chainTx && (
                <a
                  href={`https://solscan.io/tx/${chainTx}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-sm text-[#D4785A] hover:underline"
                >
                  View transaction <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
              <button
                onClick={handleClose}
                className="w-full py-3 rounded-xl text-sm font-semibold bg-[#D4785A] text-white hover:bg-[#DE8A6E] transition-colors"
              >
                Done
              </button>
            </div>
          ) : step === "waiting" ? (
            <div className="py-6 space-y-4 text-center">
              <Loader2 className="h-10 w-10 mx-auto animate-spin text-[#D4785A]" />
              <div>
                <p className={`font-semibold ${isDark ? "text-white" : "text-gray-900"}`}>
                  {statusLine}
                </p>
              </div>

              {error && (
                <div className="text-sm text-down bg-down/10 border border-down/20 rounded-xl px-3 py-2 text-left">
                  {error}
                </div>
              )}

              <div className="flex gap-2">
                <button
                  onClick={() => { setStep("form"); setError(""); }}
                  className={cn(
                    "flex-1 py-3 rounded-xl border text-sm transition-colors",
                    isDark ? "border-white/10 text-white/60 hover:bg-white/5" : "border-gray-200 text-gray-600 hover:bg-gray-50"
                  )}
                >
                  Start over
                </button>
                <button
                  onClick={handleClose}
                  className="flex-1 py-3 rounded-xl text-sm font-semibold bg-[#D4785A] text-white hover:bg-[#DE8A6E] transition-colors"
                >
                  Close
                </button>
              </div>
              {txId && (
                <p className={`text-[11px] font-mono ${isDark ? "text-white/25" : "text-gray-400"}`}>
                  {txId.slice(0, 18)}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <label className={label}>Receiving Wallet</label>
                <div
                  className={cn(
                    "mt-1 px-3 py-2.5 text-sm font-mono truncate rounded-xl border",
                    isDark ? "bg-white/5 border-white/10 text-white/60" : "bg-gray-50 border-gray-200 text-gray-600"
                  )}
                >
                  {wallet?.publicKey || "No wallet"}
                </div>
              </div>

              <div>
                <label className={label}>Receipt Email</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="your@email.com"
                  className={inputCls}
                />
              </div>

              <div>
                <label className={label}>Amount (USD)</label>
                <div className="mt-1 grid grid-cols-4 gap-2">
                  {PRESETS.map((preset) => (
                    <button
                      key={preset}
                      onClick={() => { setAmount(preset); setCustomAmount(""); }}
                      className={cn(
                        "py-2 text-sm font-medium rounded-xl border transition-colors",
                        amount === preset && !customAmount
                          ? "border-[#D4785A] bg-[#D4785A]/15 text-[#D4785A]"
                          : isDark
                          ? "border-white/10 text-white/60 hover:border-white/20"
                          : "border-gray-200 text-gray-600 hover:border-gray-300"
                      )}
                    >
                      ${preset}
                    </button>
                  ))}
                </div>
                <div className="mt-2 relative">
                  <DollarSign className={`absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 ${isDark ? "text-white/30" : "text-gray-400"}`} />
                  <input
                    type="number"
                    value={customAmount}
                    onChange={(e) => setCustomAmount(e.target.value)}
                    placeholder="Custom amount"
                    min="20"
                    max="10000"
                    className={cn(inputCls, "pl-8 mt-0")}
                  />
                </div>
              </div>

              {error && (
                <div className="text-sm text-down bg-down/10 border border-down/20 rounded-xl px-3 py-2">
                  {error}
                </div>
              )}

              <button
                onClick={startCheckout}
                disabled={isCreating || !wallet?.publicKey || !effectiveAmount}
                className={cn(
                  "w-full py-3 text-sm font-semibold rounded-xl transition-colors flex items-center justify-center gap-2",
                  "bg-[#D4785A] text-white hover:bg-[#DE8A6E]",
                  "disabled:opacity-50 disabled:cursor-not-allowed"
                )}
              >
                {isCreating ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Opening checkout
                  </>
                ) : (
                  <>
                    <CreditCard className="h-4 w-4" />
                    Continue  ${effectiveAmount || "0"}
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

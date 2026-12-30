"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { X, CreditCard, Loader2, CheckCircle2, ExternalLink, Delete } from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useThemeStore } from "@/stores/themeStore";
import type { OnrampQuote } from "@/app/actions/createOnrampOrder";
import { createOnrampOrder, getOnrampOrderStatus } from "@/lib/onrampClient";
import { shortenAddress } from "@/lib/wallet";
import { cn } from "@/lib/utils";
import { useDemoStore } from "@/stores/demoStore";
import { demoSolUsd } from "@/lib/demoCoin";
import { feeRate } from "@/lib/platformFee";
import { USDC_MINT } from "@/lib/jupiter";
import { nativePaySheet, openPaySheet, applePayAvailable } from "@/lib/polyxPay";

const CLIENT_API_KEY = process.env.NEXT_PUBLIC_CROSSMINT_CLIENT_API_KEY || "";
const STAGING = CLIENT_API_KEY.startsWith("ck_staging");

// Crossmint's components touch browser APIs, so client-side only.
const CrossmintCheckout = dynamic(() => import("./CrossmintCheckoutWrapper"), {
  ssr: false,
  loading: () => (
    <div className="flex items-center justify-center h-[360px]">
      <Loader2 className="h-8 w-8 animate-spin text-[#D4785A]" />
    </div>
  ),
});

const PRESETS = ["50", "100", "250", "500"];
const MAX_USD = 5000;
// Jupiter only pays the network fee for a wallet with no SOL on swaps of about $10+.
const MIN_USD = 10;

type Step = "form" | "checkout" | "converting" | "success";

interface OnrampModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Buy this coin with the card payment instead of SOL. */
  targetMint?: string;
  targetSymbol?: string;
}

/**
 * Buy SOL (or a coin) with a card, Apple Pay or Google Pay. Crossmint's onramp sells
 * USDC only, so the USDC is swapped the moment it lands. On iOS the checkout runs in
 * the app's in-app sheet, the only place Apple Pay is allowed.
 */
export function OnrampModal({ isOpen, onClose, targetMint, targetSymbol }: OnrampModalProps) {
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();

  const [step, setStep] = useState<Step>("form");
  const [email, setEmail] = useState("");
  const [amount, setAmount] = useState("50");
  const [applePay, setApplePay] = useState(false);
  // Consent to Crossmint's terms is the "By continuing" line under the button,
  // recorded with the order when the user taps it.
  const accepted = true;
  const [hadEmail, setHadEmail] = useState(true);
  const [shown, setShown] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [shake, setShake] = useState(0);
  const drag = useRef<{ y: number; on: boolean }>({ y: 0, on: false });
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState("");
  const [order, setOrder] = useState<{ orderId: string; clientSecret: string; quote: OnrampQuote } | null>(null);
  const [phase, setPhase] = useState("payment");
  const [txId, setTxId] = useState<string | null>(null);
  const [solUsd, setSolUsd] = useState(0);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [convertMsg, setConvertMsg] = useState("");
  const [result, setResult] = useState<{ text: string; url: string | null } | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const usdcBefore = useRef<bigint>(BigInt(0));
  const converting = useRef(false);

  const effectiveAmount = amount;
  useEffect(() => { setApplePay(applePayAvailable()); }, []);

  // Number pad: whole dollars, capped at the onramp maximum.
  // Read and write through a ref: several taps can land before React re-renders,
  // and building each one from the rendered `amount` dropped digits.
  const amountRef = useRef(amount);
  amountRef.current = amount;
  const pressKey = (k: string) => {
    setError("");
    const cur = amountRef.current;
    let next: string;
    if (k === "del") next = cur.length > 1 ? cur.slice(0, -1) : "0";
    else {
      next = cur === "0" ? k : cur + k;
      if (Number(next) > MAX_USD) { setShake((n) => n + 1); return; }
    }
    amountRef.current = next;
    setAmount(next);
  };

  // Slide up on open.
  useEffect(() => {
    if (!isOpen) { setShown(false); return; }
    const r = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(r);
  }, [isOpen]);
  // Without a coin to buy, the user picks what lands: SOL (swapped) or USDC (as is).
  const [asset, setAsset] = useState<"SOL" | "USDC">("SOL");
  const keepUsdc = !targetMint && asset === "USDC";
  const outLabel = targetSymbol || asset;
  const native = nativePaySheet();

  // Receipt email pre-fills from the verified sign-up email (editable).
  useEffect(() => {
    if (!isOpen) return;
    if (!email) {
      try {
        const saved = localStorage.getItem("polyx-email");
        if (saved) setEmail(saved);
        setHadEmail(!!saved);
      } catch {}
    }
    demoSolUsd().then(setSolUsd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Track the order server-side. The embedded checkout reports its own phases; the
  // in-app sheet can't, so on iOS this poll is what notices the payment.
  useEffect(() => {
    if (!order || step !== "checkout") return;
    if (!native && phase === "payment") return;
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(async () => {
      const s = await getOnrampOrderStatus(order.orderId);
      if (s.txId) setTxId(s.txId);
      if (s.phase === "delivery" || s.phase === "completed") setPhase(s.phase);
      if (s.failureCode || s.failureMessage) setError(s.failureMessage || "Payment failed. Try again, or use a different card.");
    }, 4000);
    return () => {
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    };
  }, [order, phase, step, native]);

  // Paid: swap the USDC as soon as it lands.
  useEffect(() => {
    if (step === "checkout" && (phase === "delivery" || phase === "completed")) convert();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, step]);

  if (!isOpen) return null;

  async function convert() {
    if (converting.current || !wallet?.publicKey) return;
    converting.current = true;
    setStep("converting");
    setError("");
    try {
      const { waitForUsdc, usdcToSol, solToCoin } = await import("@/lib/onrampConvert");
      setConvertMsg("Receiving USDC");
      const raw = await waitForUsdc(wallet.publicKey, usdcBefore.current);
      if (keepUsdc) {
        setResult({ text: `${(Number(raw) / 1e6).toFixed(2)} USDC`, url: txId ? `https://solscan.io/tx/${txId}` : null });
        return;
      }
      const mnemonic = await useMobileWalletStore.getState().getMnemonic();
      if (!mnemonic) throw new Error("Wallet locked. Your USDC is in your wallet.");
      setConvertMsg("Converting to SOL");
      const sol = await usdcToSol(mnemonic, raw, !targetMint);
      const solUi = Number(sol.lamports) / 1e9;
      if (targetMint) {
        setConvertMsg(`Buying ${outLabel}`);
        try {
          const buy = await solToCoin(mnemonic, targetMint, sol.lamports);
          setResult({ text: `Bought ${outLabel}`, url: buy.explorerUrl });
        } catch {
          setResult({ text: `${solUi.toFixed(4)} SOL in your wallet`, url: sol.signature ? `https://solscan.io/tx/${sol.signature}` : null });
          setError(`Couldn't buy ${outLabel} right now. Your SOL is ready to trade.`);
        }
      } else {
        setResult({ text: `${solUi.toFixed(4)} SOL`, url: sol.signature ? `https://solscan.io/tx/${sol.signature}` : null });
      }
    } catch (e) {
      setResult({ text: "USDC in your wallet", url: txId ? `https://solscan.io/tx/${txId}` : null });
      setError(e instanceof Error ? e.message : "Couldn't convert to SOL. Your USDC is in your wallet.");
    } finally {
      converting.current = false;
      setStep("success");
    }
  }

  const openSheet = async (o: { orderId: string; clientSecret: string }) => {
    setSheetOpen(true);
    try {
      const paid = await openPaySheet({ orderId: o.orderId, clientSecret: o.clientSecret, receiptEmail: email, isDark });
      if (paid) setPhase((p) => (p === "payment" ? "delivery" : p));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't open checkout.");
    } finally {
      setSheetOpen(false);
    }
  };

  const startCheckout = async () => {
    if (!wallet?.publicKey) {
      setError("No wallet found. Create a wallet first.");
      return;
    }
    const usd = Number(effectiveAmount);
    if (!(usd >= MIN_USD)) {
      setError(`The minimum is $${MIN_USD}.`);
      return;
    }
    // Demo (App Review account): no card is charged. SOL lands in the paper wallet
    // at the live SOL price and shows on the success screen.
    const demo = useDemoStore.getState();
    if (demo.isDemo) {
      setIsCreating(true);
      setError("");
      const price = solUsd || (await demoSolUsd());
      if (keepUsdc) {
        demo.paperDeposit(USDC_MINT, "USDC", usd, price > 0 ? usd / price : 0);
        setResult({ text: `${usd.toFixed(2)} USDC`, url: null });
        setStep("success");
        setIsCreating(false);
        return;
      }
      const sol = price > 0 ? usd / price : 0;
      useDemoStore.setState((s) => ({ solBalance: s.solBalance + sol }));
      setResult({ text: `${sol.toFixed(4)} SOL`, url: null });
      if (targetMint && sol > 0) {
        const t = await fetch(`/api/tokens/${targetMint}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        const priceUsd = Number(t?.price) || 0;
        if (priceUsd > 0) {
          const tokens = (usd * (1 - feeRate())) / priceUsd;
          demo.paperBuy(targetMint, outLabel, sol, tokens, Number(t?.marketCap) || undefined);
          setResult({ text: `${tokens.toLocaleString("en-US", { maximumFractionDigits: 0 })} ${outLabel}`, url: null });
        }
      }
      setStep("success");
      setIsCreating(false);
      return;
    }
    if (!email) {
      setError("Enter an email for the receipt.");
      return;
    }

    setIsCreating(true);
    setError("");
    try {
      const { usdcBalanceRaw } = await import("@/lib/onrampConvert");
      usdcBefore.current = await usdcBalanceRaw(wallet.publicKey);
      const res = await createOnrampOrder({
        walletAddress: wallet.publicKey,
        receiptEmail: email,
        amount: effectiveAmount,
        acceptedTerms: accepted,
      });
      if (!res.ok) {
        setError(res.error);
      } else {
        setOrder(res);
        setPhase("payment");
        setStep("checkout");
        if (native) openSheet(res);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start checkout.");
    } finally {
      setIsCreating(false);
    }
  };

  const handleClose = () => {
    if (step === "converting") return; // the swap is signing; closing would strand it mid-way
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    setShown(false);
    setDragY(0);
    // Let the sheet slide down before it unmounts.
    setTimeout(() => {
      setStep("form");
      setOrder(null);
      setError("");
      setPhase("payment");
      setTxId(null);
      setResult(null);
      onClose();
    }, 320);
  };

  // Swipe the sheet down to close it.
  const dragHandlers = {
    onPointerDown: (e: React.PointerEvent) => { drag.current = { y: e.clientY, on: true }; (e.target as HTMLElement).setPointerCapture?.(e.pointerId); },
    onPointerMove: (e: React.PointerEvent) => { if (drag.current.on) setDragY(Math.max(0, e.clientY - drag.current.y)); },
    onPointerUp: () => { drag.current.on = false; if (dragY > 110) handleClose(); else setDragY(0); },
    onPointerCancel: () => { drag.current.on = false; setDragY(0); },
  };

  const label = `text-xs font-medium ${isDark ? "text-white/50" : "text-gray-500"}`;
  const inputCls = cn(
    "mt-1 w-full px-3 py-2.5 text-sm rounded-xl border outline-none transition-colors focus:border-[#D4785A]/60",
    isDark
      ? "bg-white/5 border-white/10 text-white placeholder-white/30"
      : "bg-white border-gray-200 text-gray-900 placeholder-gray-400"
  );
  const muted = isDark ? "text-white/50" : "text-gray-500";
  const strong = isDark ? "text-white" : "text-gray-900";
  const isDemo = useDemoStore.getState().isDemo;

  // What the USDC becomes, after the 1% Polyx fee.
  const receiveUsdc = Number(order?.quote.receiveAmount || 0);
  const estimate = !order || !(receiveUsdc > 0)
    ? ""
    : keepUsdc
      ? `~${receiveUsdc.toFixed(2)} USDC`
    : targetMint
      ? `~${(receiveUsdc * (1 - feeRate())).toFixed(2)} of ${outLabel}`
      : solUsd > 0
        ? `~${((receiveUsdc / solUsd) * (1 - feeRate())).toFixed(4)} SOL`
        : `~${receiveUsdc.toFixed(2)} USDC in SOL`;

  return (
    <div className="fixed inset-0 z-[120] flex items-end justify-center">
      <div
        className={`absolute inset-0 backdrop-blur-sm transition-opacity duration-300 ${isDark ? "bg-black/60" : "bg-black/40"} ${shown ? "opacity-100" : "opacity-0"}`}
        onClick={handleClose}
      />

      <div
        className={cn(
          "relative w-full sm:max-w-md max-h-[94dvh] overflow-y-auto rounded-t-[28px] border-t shadow-2xl",
          isDark ? "bg-[#111] border-white/10" : "bg-white border-gray-200"
        )}
        style={{
          transform: shown ? `translateY(${dragY}px)` : "translateY(100%)",
          transition: drag.current.on ? "none" : "transform 420ms cubic-bezier(0.32, 0.72, 0, 1)",
          paddingBottom: "var(--sab)",
        }}
      >
        <div
          {...dragHandlers}
          className={cn(
            "sticky top-0 z-10 flex items-center justify-between px-4 pt-5 pb-3 touch-none",
            isDark ? "bg-[#111]" : "bg-white"
          )}
        >
          <span aria-hidden className={`absolute left-1/2 top-2 -translate-x-1/2 h-1 w-10 rounded-full ${isDark ? "bg-white/20" : "bg-black/15"}`} />
          <div className="flex items-center gap-2">
            <h2 className={`text-lg font-semibold ${strong}`}>Buy {outLabel}</h2>
            {STAGING && (
              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium text-white bg-[#D4785A]">
                Test mode
              </span>
            )}
          </div>
          {step !== "converting" && (
            <button
              onClick={handleClose}
              className={`p-1.5 rounded-full transition-colors ${
                isDark ? "hover:bg-white/10 text-white/60" : "hover:bg-black/10 text-gray-500"
              }`}
            >
              <X className="h-5 w-5" />
            </button>
          )}
        </div>

        <div className="p-4">
          {step === "success" ? (
            <div className="py-8 text-center space-y-4">
              <CheckCircle2 className="h-14 w-14 mx-auto text-up" />
              <div>
                <p className={`text-lg font-semibold ${strong}`}>Purchase complete</p>
                <p className={`mt-1 text-sm ${muted}`}>
                  {result?.text || outLabel} in <span className="font-mono">{shortenAddress(wallet?.publicKey || "", 4)}</span>
                </p>
              </div>
              {error && <p className="text-sm text-down">{error}</p>}
              {result?.url && (
                <a
                  href={result.url}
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
          ) : step === "converting" ? (
            <div className="py-12 flex flex-col items-center gap-4">
              <Loader2 className="h-10 w-10 animate-spin text-[#D4785A]" />
              <p className={`text-base font-semibold ${strong}`}>{convertMsg || "Finishing up"}</p>
            </div>
          ) : step === "checkout" && order ? (
            <div className="space-y-3">
              {/* The total, fees itemized, before paying (Crossmint checklist). */}
              <div className={cn("rounded-xl border px-3 py-2.5 text-sm space-y-1", isDark ? "border-white/10 bg-white/5" : "border-gray-200 bg-gray-50")}>
                <div className="flex justify-between">
                  <span className={muted}>You get</span>
                  <span className={strong}>{estimate || outLabel}</span>
                </div>
                {order.quote.fees.map((f) => (
                  <div key={f.label} className="flex justify-between">
                    <span className={muted}>{f.label}</span>
                    <span className={isDark ? "text-white/80" : "text-gray-700"}>
                      ${f.amount}{f.currency !== "USD" ? ` ${f.currency}` : ""}
                    </span>
                  </div>
                ))}
                {feeRate() > 0 && !keepUsdc && <div className="flex justify-between">
                  <span className={muted}>Polyx fee</span>
                  <span className={isDark ? "text-white/80" : "text-gray-700"}>{(feeRate() * 100).toFixed(0)}%</span>
                </div>}
                <div className={`flex justify-between pt-1 border-t font-semibold ${isDark ? "border-white/10 text-white" : "border-gray-200 text-gray-900"}`}>
                  <span>Total</span>
                  <span>${order.quote.totalUsd}</span>
                </div>
              </div>

              <div className={`flex items-center gap-2 text-xs ${muted}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${phase === "delivery" ? "bg-[#D4785A] animate-pulse" : "bg-up"}`} />
                {phase === "delivery" ? "Payment received" : "Awaiting payment"}
              </div>

              {error && (
                <div className="text-sm text-down bg-down/10 border border-down/20 rounded-xl px-3 py-2">{error}</div>
              )}

              {native ? (
                <button
                  onClick={() => openSheet(order)}
                  disabled={sheetOpen}
                  className="w-full py-3 text-sm font-semibold rounded-xl flex items-center justify-center gap-2 bg-[#D4785A] text-white hover:bg-[#DE8A6E] disabled:opacity-50"
                >
                  {sheetOpen ? <Loader2 className="h-4 w-4 animate-spin" /> : <CreditCard className="h-4 w-4" />}
                  Pay ${order.quote.totalUsd}
                </button>
              ) : (
                <div className="w-full min-h-[520px] [&_iframe]:!w-full [&_iframe]:!min-w-full [&_iframe]:min-h-[520px] [&>div]:w-full">
                  <CrossmintCheckout
                    apiKey={CLIENT_API_KEY}
                    orderId={order.orderId}
                    clientSecret={order.clientSecret}
                    receiptEmail={email}
                    isDark={isDark}
                    onPhase={(p) => {
                      if (p === "delivery" || p === "completed") { setError(""); setPhase(p); }
                    }}
                    onPaymentError={(msg) => setError(msg)}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col">
              {!targetMint && (
                <div className={cn("self-center flex p-1 rounded-full", isDark ? "bg-white/[0.06]" : "bg-black/[0.05]")}>
                  {(["SOL", "USDC"] as const).map((a) => (
                    <button
                      key={a}
                      onClick={() => setAsset(a)}
                      className={cn(
                        "px-5 py-1.5 rounded-full text-sm font-semibold transition-colors",
                        asset === a ? "bg-[#D4785A] text-white" : isDark ? "text-white/60" : "text-black/60"
                      )}
                    >
                      {a}
                    </button>
                  ))}
                </div>
              )}
              {/* The amount, big and centred; typed on the pad below. */}
              <div className="pt-2 pb-1 text-center">
                <div
                  key={shake}
                  className={`${shake ? "amount-shake" : ""} ${amount.length > 4 ? "text-[48px]" : "text-[60px]"} leading-none font-semibold tracking-tight tabular-nums transition-[font-size] duration-200 ${strong}`}
                >
                  <span className={muted}>$</span>
                  {Number(amount).toLocaleString("en-US").split("").map((c, i) => (
                    <span key={`${i}-${c}`} className="digit-in">{c}</span>
                  ))}
                </div>
              </div>

              <div className="mt-4 grid grid-cols-4 gap-2">
                {PRESETS.map((p) => (
                  <button
                    key={p}
                    onClick={() => setAmount(p)}
                    className={cn(
                      "py-2 rounded-full text-sm font-semibold transition-colors",
                      amount === p
                        ? "bg-[#D4785A] text-white"
                        : isDark ? "bg-white/[0.06] text-white/80 hover:bg-white/10" : "bg-black/[0.05] text-black/70 hover:bg-black/10"
                    )}
                  >
                    ${p}
                  </button>
                ))}
              </div>

              <div className="mt-2 grid grid-cols-3">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"].map((k, i) =>
                  k === "" ? <div key={i} /> : (
                    <button
                      key={i}
                      // Fire on finger-down, like a real keypad: instant, and immune to
                      // anything that eats a fast second click. onClick stays for keyboards.
                      onPointerDown={(e) => { if (e.pointerType !== "mouse" || e.button === 0) { e.preventDefault(); pressKey(k); } }}
                      onClick={(e) => { if (e.detail === 0) pressKey(k); }}
                      aria-label={k === "del" ? "Delete" : k}
                      className={`h-14 flex items-center justify-center text-2xl font-medium rounded-2xl transition-colors active:scale-95 ${strong} ${isDark ? "active:bg-white/[0.06]" : "active:bg-black/[0.05]"}`}
                    >
                      {k === "del" ? <Delete className="h-6 w-6" /> : k}
                    </button>
                  )
                )}
              </div>

              {/* The account's email is the receipt address; asked only when there isn't one. */}
              {!hadEmail && !isDemo && (
                <div className="mt-3">
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email for the receipt" className={inputCls} />
                </div>
              )}

              {error && (
                <div className="mt-3 text-sm text-down bg-down/10 border border-down/20 rounded-xl px-3 py-2">{error}</div>
              )}

              <button
                onClick={startCheckout}
                disabled={isCreating || !wallet?.publicKey || !(Number(amount) > 0) || (!isDemo && !email)}
                className={`mt-4 w-full py-4 rounded-full text-[15px] font-semibold transition-transform active:scale-[0.98] flex items-center justify-center gap-2 disabled:opacity-40 ${
                  isDark ? "bg-[#F2F0EB] text-black" : "bg-black text-white"
                }`}
              >
                {isCreating ? (
                  <><Loader2 className="h-4 w-4 animate-spin" />Starting checkout</>
                ) : applePay ? (
                  <>Buy with Apple Pay</>
                ) : (
                  <>Continue ${Number(amount).toLocaleString("en-US")}</>
                )}
              </button>
              {!isDemo && (
                <p className={`mt-3 text-center text-[11px] ${isDark ? "text-white/35" : "text-black/40"}`}>
                  By continuing you agree to Crossmint's{" "}
                  <a href="https://www.crossmint.com/legal/terms-of-service" target="_blank" rel="noopener noreferrer" className="underline">Terms</a> and{" "}
                  <a href="https://www.crossmint.com/legal/privacy-policy" target="_blank" rel="noopener noreferrer" className="underline">Privacy Policy</a>
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

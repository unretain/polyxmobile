"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { CheckCircle2, Loader2, X } from "lucide-react";

/**
 * Checkout page for the iOS app's in-app sheet (lib/polyxPay.ts). The sheet's web
 * view has nothing injected, which is what lets Apple Pay show. The order comes in
 * the URL fragment; finishing navigates to /pay/done, which the sheet intercepts.
 */

const CLIENT_API_KEY = process.env.NEXT_PUBLIC_CROSSMINT_CLIENT_API_KEY || "";

const CrossmintCheckout = dynamic(() => import("@/components/onramp/CrossmintCheckoutWrapper"), {
  ssr: false,
  loading: () => (
    <div className="flex items-center justify-center h-[420px]">
      <Loader2 className="h-8 w-8 animate-spin text-[#D4785A]" />
    </div>
  ),
});

interface Order {
  orderId: string;
  clientSecret: string;
  email: string;
  dark: boolean;
  /** Opened in Safari from the app, not in the in-app sheet. */
  external: boolean;
}

const finish = (ok: boolean) => window.location.replace(`/pay/done?ok=${ok ? 1 : 0}`);

export default function PayPage() {
  const [order, setOrder] = useState<Order | null>(null);
  const [error, setError] = useState("");
  const [paid, setPaid] = useState(false);

  useEffect(() => {
    const p = new URLSearchParams(window.location.hash.slice(1));
    const orderId = p.get("o") || "";
    const clientSecret = p.get("s") || "";
    if (!orderId || !clientSecret) {
      setError("Checkout link is incomplete. Close and try again.");
      return;
    }
    setOrder({ orderId, clientSecret, email: p.get("e") || "", dark: p.get("d") !== "0", external: p.get("x") === "1" });
  }, []);

  const dark = order?.dark ?? true;
  const external = order?.external ?? false;

  if (external && paid) {
    return (
      <main className="min-h-dvh bg-[#0a0a0a] text-white flex flex-col items-center justify-center gap-4 px-6 text-center">
        <CheckCircle2 className="h-14 w-14 text-up" />
        <p className="text-lg font-semibold">Payment received</p>
        <p className="text-sm text-white/50">Go back to Polyx</p>
      </main>
    );
  }

  return (
    <main className={`min-h-dvh ${dark ? "bg-[#0a0a0a] text-white" : "bg-white text-gray-900"}`}>
      <div className="flex items-center justify-between px-4 pt-6 pb-2">
        <h1 className="text-lg font-semibold">Checkout</h1>
        {!external && <button
          onClick={() => finish(paid)}
          aria-label="Close"
          className={`p-1.5 rounded-full ${dark ? "text-white/60 hover:bg-white/10" : "text-gray-500 hover:bg-black/10"}`}
        >
          <X className="h-5 w-5" />
        </button>}
      </div>

      <div className="px-4 pb-8">
        {error && (
          <div className="mb-3 text-sm text-down bg-down/10 border border-down/20 rounded-xl px-3 py-2">{error}</div>
        )}
        {order && (
          <div className="w-full min-h-[560px] [&_iframe]:!w-full [&_iframe]:!min-w-full [&_iframe]:min-h-[560px] [&>div]:w-full">
            <CrossmintCheckout
              apiKey={CLIENT_API_KEY}
              orderId={order.orderId}
              clientSecret={order.clientSecret}
              receiptEmail={order.email}
              isDark={dark}
              onPhase={(phase) => {
                if (phase === "delivery" || phase === "completed") {
                  setPaid(true);
                  setError("");
                  // Let the confirmation show for a beat, then hand back to the app.
                  if (!order.external) setTimeout(() => finish(true), 1200);
                }
              }}
              onPaymentError={(msg) => setError(msg)}
            />
          </div>
        )}
      </div>
    </main>
  );
}

import { Capacitor, registerPlugin } from "@capacitor/core";

/**
 * The iOS app's in-app checkout sheet (packages/capacitor-polyx-pay). Apple Pay is
 * off inside the app's main web view, so on iOS the Crossmint checkout runs in this
 * sheet instead. Older app builds don't have the plugin and keep the embedded checkout.
 */
interface PolyxPayPlugin {
  open(options: { url: string }): Promise<{ completed: boolean }>;
  close(): Promise<void>;
}

const PolyxPay = registerPlugin<PolyxPayPlugin>("PolyxPay");

export function nativePaySheet(): boolean {
  return (
    typeof window !== "undefined" &&
    Capacitor.getPlatform() === "ios" &&
    Capacitor.isPluginAvailable("PolyxPay")
  );
}

export interface PaySheetOrder {
  orderId: string;
  clientSecret: string;
  receiptEmail: string;
  isDark: boolean;
}

/** Will the checkout offer Apple Pay here? The in-app sheet, or Safari with a card in Wallet. */
export function applePayAvailable(): boolean {
  if (nativePaySheet()) return true;
  if (typeof window === "undefined" || Capacitor.isNativePlatform()) return false;
  try {
    const s = (window as any).ApplePaySession;
    return !!(s && s.canMakePayments());
  } catch {
    return false;
  }
}

// Order details ride in the fragment, so they never reach a server log.
function payUrl(o: PaySheetOrder, external: boolean): string {
  const hash = new URLSearchParams({
    o: o.orderId,
    s: o.clientSecret,
    e: o.receiptEmail,
    d: o.isDark ? "1" : "0",
    ...(external ? { x: "1" } : {}),
  }).toString();
  return `${window.location.origin}/pay#${hash}`;
}

/** Open the checkout sheet; resolves when it closes, with whether payment went through. */
export async function openPaySheet(o: PaySheetOrder): Promise<boolean> {
  const { completed } = await PolyxPay.open({ url: payUrl(o, false) });
  return completed;
}

export function closePaySheet(): Promise<void> {
  return PolyxPay.close().catch(() => {});
}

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

/** iOS app builds from before the sheet: Safari is where Apple Pay works for them. */
export function iosShellWithoutSheet(): boolean {
  return typeof window !== "undefined" && Capacitor.getPlatform() === "ios" && !Capacitor.isPluginAvailable("PolyxPay");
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

/** Open the checkout in Safari (the app hands window.open to the system). Call from a tap. */
export function openPayInSafari(o: PaySheetOrder): void {
  window.open(payUrl(o, true), "_blank");
}

export function closePaySheet(): Promise<void> {
  return PolyxPay.close().catch(() => {});
}

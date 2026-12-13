/**
 * MoonPay on-ramp: signed widget URLs (server-only).
 *
 * MoonPay's buy widget is just a URL. We build it server-side because passing
 * `walletAddress` REQUIRES an HMAC signature made with the secret key, which
 * must never reach the browser.
 *
 * Signing algorithm (from MoonPay's docs, verified against their test vector
 * in signatureSelfTest below):
 *   HMAC-SHA256(secretKey, "?" + queryString) -> base64 -> URL-encode
 *   -> append LAST as &signature=...
 * Every value must already be URL-encoded before the signature is computed,
 * and nothing may be appended afterwards or the signature breaks.
 */
import { createHmac } from "crypto";

const PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_MOONPAY_PUBLISHABLE_KEY || "";
const SECRET_KEY = process.env.MOONPAY_SECRET_KEY || "";

/**
 * MoonPay routes a test key to the sandbox automatically, so one host works
 * for both. pk_test_ keys are issued at signup; pk_live_ needs KYB.
 */
const WIDGET_BASE = "https://buy.moonpay.com";
export const MOONPAY_API = "https://api.moonpay.com";

/** Currency codes are per-NETWORK: plain "usdc" would be the ERC-20 one. */
export const USDC_SOLANA = "usdc_sol";
export const NATIVE_SOL = "sol";

export function moonpayEnabled(): boolean {
  return !!PUBLISHABLE_KEY && !!SECRET_KEY;
}

export function moonpayIsSandbox(): boolean {
  return PUBLISHABLE_KEY.startsWith("pk_test_");
}

function sign(queryStringWithQuestionMark: string): string {
  return createHmac("sha256", SECRET_KEY).update(queryStringWithQuestionMark).digest("base64");
}

/**
 * Hash of the buyer's IP, which MoonPay compares against the IP that actually
 * loads the widget. Required by MoonPay before going live, but it breaks
 * sessions behind iCloud Private Relay (very common on iOS) with an
 * "Unverified Connection" error, so it stays behind MOONPAY_BIND_IP until
 * MoonPay asks for it at launch.
 */
function hashIp(ip: string): string {
  return createHmac("sha256", SECRET_KEY).update(ip).digest("base64");
}

export interface BuildUrlParams {
  walletAddress: string;
  /** USD amount to spend. */
  amountUsd: number;
  /** Prefills the widget and receives MoonPay's receipt. */
  email?: string;
  /** Our own id, echoed back on every transaction + webhook. */
  externalTransactionId: string;
  /** Where MoonPay sends the buyer afterwards (https only, no custom schemes). */
  redirectUrl: string;
  /** Defaults to USDC on Solana. */
  currencyCode?: string;
  /** Buyer's public IP; only used when MOONPAY_BIND_IP is on. */
  clientIp?: string | null;
  theme?: "dark" | "light";
}

export function buildSignedBuyUrl(p: BuildUrlParams): string {
  if (!moonpayEnabled()) throw new Error("MoonPay is not configured");

  // URLSearchParams encodes values for us, which is what the signature covers.
  const qs = new URLSearchParams();
  qs.set("apiKey", PUBLISHABLE_KEY);
  qs.set("currencyCode", p.currencyCode || USDC_SOLANA);
  qs.set("walletAddress", p.walletAddress);
  qs.set("baseCurrencyCode", "usd");
  qs.set("baseCurrencyAmount", String(p.amountUsd));
  qs.set("externalTransactionId", p.externalTransactionId);
  qs.set("redirectURL", p.redirectUrl);
  qs.set("theme", p.theme || "dark");
  if (p.email) qs.set("email", p.email);

  // Must be inside the signed query string, so it goes on before signing.
  if (process.env.MOONPAY_BIND_IP === "true" && p.clientIp) {
    qs.set("allowedIpAddress", hashIp(p.clientIp));
  }

  const query = `?${qs.toString()}`;
  const signature = sign(query);
  // Appended last, URL-encoded: an unencoded "+" would arrive as a space.
  return `${WIDGET_BASE}/${query}&signature=${encodeURIComponent(signature)}`;
}

/**
 * MoonPay publishes a signing test vector. Running it on boot turns a silent
 * "widget won't load" into a loud, specific error.
 * Expected: oIJxSghyzll/BLhUFdQZhkxf7DAS8REFaWr/ibO+K8Q=
 */
export function signatureSelfTest(): boolean {
  const query =
    "?apiKey=pk_test_DocsVector00&currencyCode=eth" +
    "&walletAddress=0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe";
  const got = createHmac("sha256", "sk_test_DocsVector00").update(query).digest("base64");
  return got === "oIJxSghyzll/BLhUFdQZhkxf7DAS8REFaWr/ibO+K8Q=";
}

export interface MoonpayStatus {
  ok: boolean;
  /** waitingPayment | pending | waitingAuthorization | failed | completed */
  status: string | null;
  /** On-chain signature, set once the withdrawal executed. */
  cryptoTransactionId: string | null;
  /** Crypto actually delivered, set once the purchase executed. */
  quoteCurrencyAmount: number | null;
  failureReason: string | null;
}

/** Read a transaction's status. Auth here is the PUBLISHABLE key, by design. */
export async function getTransaction(transactionId: string): Promise<MoonpayStatus> {
  const empty: MoonpayStatus = {
    ok: false, status: null, cryptoTransactionId: null,
    quoteCurrencyAmount: null, failureReason: null,
  };
  if (!PUBLISHABLE_KEY || !/^[A-Za-z0-9-]{10,64}$/.test(transactionId)) return empty;
  try {
    const r = await fetch(
      `${MOONPAY_API}/v1/transactions/${transactionId}?apiKey=${encodeURIComponent(PUBLISHABLE_KEY)}`,
      { cache: "no-store", signal: AbortSignal.timeout(10000) }
    );
    if (!r.ok) return empty;
    const d: any = await r.json();
    return {
      ok: true,
      status: d?.status ?? null,
      cryptoTransactionId: d?.cryptoTransactionId ?? null,
      quoteCurrencyAmount: typeof d?.quoteCurrencyAmount === "number" ? d.quoteCurrencyAmount : null,
      failureReason: d?.failureReason ?? null,
    };
  } catch {
    return empty;
  }
}

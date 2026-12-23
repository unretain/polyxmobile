import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import {
  buildSignedBuyUrl,
  moonpayEnabled,
  moonpayIsSandbox,
  signatureSelfTest,
  USDC_SOLANA,
  NATIVE_SOL,
} from "@/lib/moonpay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_USD = 20;   // MoonPay rejects very small orders
const MAX_USD = 10000;

/** GET /api/onramp/moonpay -> { enabled }: whether card buying is switched on. */
export async function GET() {
  return NextResponse.json({ enabled: moonpayEnabled() });
}

/**
 * POST /api/onramp/moonpay -> { url, externalTransactionId }
 *
 * Builds a SIGNED MoonPay buy URL. Signing happens here because the secret key
 * must stay server-side, and MoonPay refuses a prefilled walletAddress on an
 * unsigned URL.
 */
export async function POST(req: NextRequest) {
  if (!moonpayEnabled()) {
    return NextResponse.json(
      { error: "Buying is not available right now." },
      { status: 501 }
    );
  }
  if (!signatureSelfTest()) {
    // Only trips if the signing implementation itself regressed.
    console.error("[moonpay] signature self-test FAILED");
    return NextResponse.json({ error: "Payment configuration error." }, { status: 500 });
  }

  let body: any = {};
  try { body = await req.json(); } catch {}

  const walletAddress = String(body?.walletAddress || "").trim();
  if (!SOLANA_ADDRESS.test(walletAddress)) {
    return NextResponse.json({ error: "Invalid receiving wallet address." }, { status: 400 });
  }

  const amountUsd = Number(body?.amount);
  if (!Number.isFinite(amountUsd) || amountUsd < MIN_USD || amountUsd > MAX_USD) {
    return NextResponse.json(
      { error: `Amount must be between $${MIN_USD} and $${MAX_USD}.` },
      { status: 400 }
    );
  }

  const email = String(body?.email || "").trim();
  // SOL is the sandbox-testable asset; SPL tokens (USDC) are live-only.
  const asset = body?.asset === "sol" ? NATIVE_SOL : USDC_SOLANA;

  const origin = req.headers.get("origin") || process.env.NEXT_PUBLIC_APP_URL || "";
  if (!/^https:\/\//.test(origin) && !origin.startsWith("http://localhost")) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 400 });
  }

  const externalTransactionId = randomUUID();
  const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null;

  try {
    const url = buildSignedBuyUrl({
      walletAddress,
      amountUsd: Math.round(amountUsd),
      email: EMAIL.test(email) ? email : undefined,
      externalTransactionId,
      // MoonPay requires https (or a universal link); custom schemes are rejected.
      redirectUrl: `${origin}/wallet?onramp=moonpay`,
      currencyCode: asset,
      clientIp,
    });
    return NextResponse.json({
      url,
      externalTransactionId,
      sandbox: moonpayIsSandbox(),
      asset,
    });
  } catch (e) {
    console.error("[moonpay] build failed:", e);
    return NextResponse.json({ error: "Could not start checkout." }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getTransaction } from "@/lib/moonpay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/onramp/moonpay/status?id=<transactionId>
 *
 * MoonPay appends transactionId to our redirectURL when the buyer comes back.
 * Polling this turns "you were redirected" into a real confirmation with the
 * on-chain signature, without needing a webhook endpoint.
 */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id") || "";
  if (!id) return NextResponse.json({ ok: false }, { status: 400 });
  return NextResponse.json(await getTransaction(id));
}

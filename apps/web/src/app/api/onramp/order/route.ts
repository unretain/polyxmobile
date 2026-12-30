/**
 * Plain HTTP wrappers around the onramp server actions.
 *
 * Server Action ids change on every deploy, so an app left open across one
 * (the iOS shell stays open for days) failed with "Server Action ... was not
 * found on the server". A route URL never changes.
 */
import { NextRequest, NextResponse } from "next/server";
import { createOnrampOrder, type CreateOrderParams } from "@/app/actions/createOnrampOrder";

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as CreateOrderParams | null;
  if (!body || typeof body.walletAddress !== "string") {
    return NextResponse.json({ ok: false, error: "Bad request." }, { status: 400 });
  }
  return NextResponse.json(await createOnrampOrder(body), { headers: { "Cache-Control": "no-store" } });
}

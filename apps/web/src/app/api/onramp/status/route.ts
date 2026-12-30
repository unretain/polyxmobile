/** GET /api/onramp/status?id= : see ../order/route.ts for why this is not a server action. */
import { NextRequest, NextResponse } from "next/server";
import { getOnrampOrderStatus } from "@/app/actions/createOnrampOrder";

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id") || "";
  if (!/^[A-Za-z0-9_-]{6,100}$/.test(id)) return NextResponse.json({ error: "Bad id." }, { status: 400 });
  return NextResponse.json(await getOnrampOrderStatus(id), { headers: { "Cache-Control": "no-store" } });
}

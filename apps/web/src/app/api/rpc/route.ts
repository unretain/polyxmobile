import { NextRequest, NextResponse } from "next/server";
import { rpcRaw } from "@/lib/rpcPool";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Same-origin Solana RPC proxy for the browser (the WKWebView can't reach most
// providers directly, and their keys must stay server-side). Forwards through the
// RPC pool, which spreads calls over every configured provider and retries a
// rate-limited one on the next.
export async function POST(req: NextRequest) {
  let body: string;
  try {
    body = await req.text();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  let method: string | undefined;
  try {
    const j = JSON.parse(body);
    method = Array.isArray(j) ? j[0]?.method : j?.method;
  } catch {
    return NextResponse.json({ error: "Invalid JSON-RPC body" }, { status: 400 });
  }
  const { status, text } = await rpcRaw(body, method);
  return new NextResponse(text, { status, headers: { "Content-Type": "application/json" } });
}

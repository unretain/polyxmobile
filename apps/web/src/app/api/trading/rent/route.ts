/**
 * A wallet's empty, closable token accounts (both token programs) and the rent in
 * them. Read-only; the client builds and signs the close transactions itself.
 */
import { NextResponse } from "next/server";
import { getJupiterService } from "@/lib/jupiter";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export async function GET(req: Request) {
  const address = new URL(req.url).searchParams.get("address") || "";
  if (!SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "valid address required" }, { status: 400 });
  }
  try {
    return NextResponse.json(await getJupiterService().getClosableTokenAccounts(address), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (e) {
    console.error("[trading/rent]", (e as Error).message);
    return NextResponse.json({ error: "Could not read token accounts" }, { status: 502 });
  }
}

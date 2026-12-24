import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { makeProof, EMAIL_RE } from "@/lib/emailCode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/auth/email/session-proof, after an Apple / Google sign-in: the
 * provider has already verified the email, so the session is as good as a code,
 * and this hands back the same proof the code flow would have issued.
 *
 * Only for accounts whose email is verified. A password account that never
 * confirmed its address gets nothing, or anyone could claim any email and use
 * the proof to look up the wallets registered under it.
 */
export async function GET() {
  const session = await auth().catch(() => null);
  const id = session?.user?.id;
  if (!id) return NextResponse.json({ ok: false }, { status: 401 });

  const user = await prisma.user.findUnique({ where: { id }, select: { email: true, emailVerified: true } });
  const email = user?.email;
  if (!email || !user?.emailVerified || !EMAIL_RE.test(email) || email.endsWith("@users.polyx.trade")) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  return NextResponse.json({ ok: true, email, proof: makeProof(email) });
}

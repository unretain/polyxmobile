import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { verifyProof, EMAIL_RE } from "@/lib/emailCode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/account/delete {email?, emailProof?, confirmCustodialWallet?}
 *
 * In-app account deletion (App Store guideline 5.1.1(v)). The caller proves the
 * account is theirs with an Apple / Google / polyx.trade session, or with the
 * email proof from the code flow. Deletes the User (sessions, linked logins,
 * trades and friends cascade) and every wallet registration under the email.
 *
 * The on-device wallet is untouched: its seed phrase never left the phone.
 *
 * polyx.trade shares this database and keeps server-held wallet keys on the
 * User row. Deleting that row destroys the only copy of the key, so the first
 * call answers {needsWalletConfirm, walletAddress} and only a second call with
 * confirmCustodialWallet:true goes through.
 */
export async function POST(req: NextRequest) {
  let email = "", emailProof = "", confirmCustodialWallet = false;
  try {
    const b = await req.json();
    email = String(b?.email || "").trim();
    emailProof = String(b?.emailProof || "");
    confirmCustodialWallet = b?.confirmCustodialWallet === true;
  } catch {}

  const session = await auth().catch(() => null);
  const sessionId = session?.user?.id || null;
  const proofOk = EMAIL_RE.test(email) && verifyProof(email, emailProof);
  if (!sessionId && !proofOk) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const users = new Map<string, { id: string; email: string; walletAddress: string | null; walletEncrypted: string | null }>();
    const select = { id: true, email: true, walletAddress: true, walletEncrypted: true } as const;
    if (sessionId) {
      const u = await prisma.user.findUnique({ where: { id: sessionId }, select });
      if (u) users.set(u.id, u);
    }
    if (proofOk) {
      const u = await prisma.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select });
      if (u) users.set(u.id, u);
    }

    const custodial = [...users.values()].find((u) => u.walletEncrypted);
    if (custodial && !confirmCustodialWallet) {
      return NextResponse.json({ needsWalletConfirm: true, walletAddress: custodial.walletAddress });
    }

    const emails = new Set<string>();
    if (proofOk) emails.add(email);
    for (const u of users.values()) if (EMAIL_RE.test(u.email)) emails.add(u.email);

    await prisma.$transaction([
      ...[...emails].map((e) =>
        prisma.mobileUser.deleteMany({ where: { email: { equals: e, mode: "insensitive" } } })
      ),
      ...[...users.keys()].map((id) => prisma.user.delete({ where: { id } })),
    ]);
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error("[account/delete] failed:", e);
    return NextResponse.json({ error: "Could not delete the account. Try again." }, { status: 500 });
  }
}

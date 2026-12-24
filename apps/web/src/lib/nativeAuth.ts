import { createRemoteJWKSet, jwtVerify } from "jose";
import { prisma } from "./prisma";

/**
 * Native sign-in for the iOS / Android app. Google refuses OAuth inside a
 * WebView, so the app uses the phone's own Apple / Google sheet, which hands back
 * a signed ID token. We verify that token against the provider's public keys and
 * map it onto the same User / Account rows the website's OAuth flow uses, so one
 * person has one account everywhere.
 */

const APPLE_JWKS = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));
const GOOGLE_JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

const list = (...vals: (string | undefined)[]) =>
  vals.flatMap((v) => (v || "").split(",")).map((s) => s.trim()).filter(Boolean);

export type NativeProvider = "apple" | "google";

interface Verified {
  sub: string;
  email: string | null;
  emailVerified: boolean;
}

async function verify(provider: NativeProvider, idToken: string): Promise<Verified> {
  if (provider === "apple") {
    // Native tokens are issued to the app's bundle ID; web ones to the Services ID.
    const audience = list(process.env.APPLE_BUNDLE_ID, process.env.APPLE_ID);
    if (!audience.length) throw new Error("Apple sign-in is not configured");
    const { payload } = await jwtVerify(idToken, APPLE_JWKS, { issuer: "https://appleid.apple.com", audience });
    return {
      sub: String(payload.sub),
      email: typeof payload.email === "string" ? payload.email.toLowerCase() : null,
      emailVerified: payload.email_verified === true || payload.email_verified === "true",
    };
  }
  const audience = list(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_NATIVE_CLIENT_IDS);
  if (!audience.length) throw new Error("Google sign-in is not configured");
  const { payload } = await jwtVerify(idToken, GOOGLE_JWKS, {
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    audience,
  });
  return {
    sub: String(payload.sub),
    email: typeof payload.email === "string" ? payload.email.toLowerCase() : null,
    emailVerified: payload.email_verified === true,
  };
}

/**
 * Returns the user for a verified native token, linking or creating as needed:
 * 1. an Account already linked to this provider + subject, else
 * 2. an existing user with the same verified email (linked now), else
 * 3. a new user.
 */
export async function userFromNativeToken(provider: NativeProvider, idToken: string, name?: string | null) {
  const v = await verify(provider, idToken);

  const linked = await prisma.account.findUnique({
    where: { provider_providerAccountId: { provider, providerAccountId: v.sub } },
    include: { user: true },
  });
  if (linked) return linked.user;

  let user = v.email && v.emailVerified ? await prisma.user.findUnique({ where: { email: v.email } }) : null;
  if (user && !user.emailVerified) {
    // Someone registered this address with a password but never proved they own
    // it. The provider just proved this person does, so the unverified password
    // goes: otherwise whoever pre-registered the address keeps a way in.
    user = await prisma.user.update({
      where: { id: user.id },
      data: { emailVerified: new Date(), passwordHash: null, twoFactorEnabled: false, twoFactorSecret: null },
    });
  }
  if (!user) {
    // email is required and unique; a provider that hides it gets a stable
    // placeholder tied to its subject.
    const email = v.email && v.emailVerified ? v.email : `${provider}_${v.sub}@users.polyx.trade`;
    user = await prisma.user.create({
      data: {
        email,
        emailVerified: v.emailVerified ? new Date() : null,
        name: name?.trim() || email.split("@")[0],
      },
    });
  }
  await prisma.account.create({
    data: { userId: user.id, type: "oidc", provider, providerAccountId: v.sub },
  });
  return user;
}

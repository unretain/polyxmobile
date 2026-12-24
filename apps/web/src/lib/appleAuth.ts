import { createPrivateKey, sign } from "crypto";

/**
 * Sign in with Apple, shared by the website flow (Auth.js Apple provider) and the
 * app's native sheet (ID token verified in lib/nativeAuth.ts).
 *
 * Env (set on Railway, never committed):
 *   APPLE_ID           Services ID used by the website, e.g. trade.polyx.signin
 *   APPLE_TEAM_ID      10-character Apple team ID
 *   APPLE_KEY_ID       ID of the "Sign in with Apple" key
 *   APPLE_PRIVATE_KEY  contents of that key's .p8 file (PEM, \n may be escaped)
 *   APPLE_BUNDLE_ID    iOS bundle ID, the audience of native ID tokens (trader.polyx.app)
 */

export const appleConfigured = () =>
  Boolean(process.env.APPLE_ID && process.env.APPLE_TEAM_ID && process.env.APPLE_KEY_ID && process.env.APPLE_PRIVATE_KEY);

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

let cached: { secret: string; exp: number } | null = null;

/**
 * Apple wants the OAuth client secret to be a JWT signed with the .p8 key
 * (ES256), valid at most 6 months. Built on the server and kept for a day.
 */
export function appleClientSecret(): string {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.exp - now > 86_400) return cached.secret;

  const exp = now + 60 * 60 * 24 * 150;
  const header = { alg: "ES256", kid: process.env.APPLE_KEY_ID };
  const payload = {
    iss: process.env.APPLE_TEAM_ID,
    iat: now,
    exp,
    aud: "https://appleid.apple.com",
    sub: process.env.APPLE_ID,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key = createPrivateKey((process.env.APPLE_PRIVATE_KEY || "").replace(/\\n/g, "\n"));
  // JWS ES256 needs the raw r||s signature, not DER.
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  const secret = `${input}.${b64url(signature)}`;
  cached = { secret, exp };
  return secret;
}

/**
 * Apple returns to the callback with a cross-site form POST. Lax cookies are not
 * sent on that request, so the state/nonce/PKCE check cookies must be
 * SameSite=None or the sign-in fails with a missing-check error. The session
 * cookie itself keeps Auth.js's defaults.
 */
export function crossSiteCheckCookies(secure: boolean) {
  const prefix = secure ? "__Secure-" : "";
  const options = { httpOnly: true, sameSite: secure ? ("none" as const) : ("lax" as const), path: "/", secure };
  return {
    state: { name: `${prefix}authjs.state`, options: { ...options, maxAge: 900 } },
    nonce: { name: `${prefix}authjs.nonce`, options },
    pkceCodeVerifier: { name: `${prefix}authjs.pkce.code_verifier`, options: { ...options, maxAge: 900 } },
    callbackUrl: { name: `${prefix}authjs.callback-url`, options },
  };
}

"use client";

import { Capacitor } from "@capacitor/core";
import { signIn } from "next-auth/react";

/**
 * Apple / Google sign-in for onboarding.
 *
 * In the iOS / Android app, Google refuses OAuth inside a WebView, so the
 * phone's own sheet is used (@capgo/capacitor-social-login). It returns a
 * signed ID token that the server verifies ("native" provider, lib/nativeAuth.ts).
 * On the website the normal Auth.js redirect flow is used instead.
 *
 * Client IDs are public (they appear in every Google sign-in URL).
 */
const GOOGLE_WEB_CLIENT_ID = "781177014246-lq60hhb15hesbi00240k6f27nb7tct8k.apps.googleusercontent.com";
const GOOGLE_IOS_CLIENT_ID = "781177014246-41079lnmmn05tgeda6tkihikvrenfop7.apps.googleusercontent.com";

export type SocialProvider = "apple" | "google";

export const isNativeApp = () => typeof window !== "undefined" && Capacitor.isNativePlatform();

/** False in app builds shipped before the native sign-in plugin (iOS ≤100, Android ≤2): they load this site but can't show the sheets. */
export const socialAvailable = () => !isNativeApp() || Capacitor.isPluginAvailable("SocialLogin");

/** Apple's sign-in rule is an App Store one; on Android Apple needs a redirect server, so it is iOS + web only. */
export const appleAvailable = () => socialAvailable() && (!isNativeApp() || Capacitor.getPlatform() === "ios");

let initialized: Promise<void> | null = null;
async function plugin() {
  const { SocialLogin } = await import("@capgo/capacitor-social-login");
  initialized ??= SocialLogin.initialize({
    google: { webClientId: GOOGLE_WEB_CLIENT_ID, iOSClientId: GOOGLE_IOS_CLIENT_ID, mode: "online" },
    apple: { clientId: "trader.polyx.app" },
  });
  await initialized;
  return SocialLogin;
}

/**
 * Native: shows the sheet, signs in to our server, resolves true.
 * Web: starts the redirect flow (the page leaves); resolves false.
 * Throws with a readable message on failure; a user cancel throws "cancelled".
 */
export async function socialSignIn(provider: SocialProvider, returnTo: string): Promise<boolean> {
  if (!isNativeApp()) {
    await signIn(provider, { callbackUrl: returnTo });
    return false;
  }

  const SocialLogin = await plugin();
  let idToken = "";
  let name = "";
  try {
    if (provider === "apple") {
      const res = await SocialLogin.login({ provider: "apple", options: { scopes: ["email", "name"] } });
      const r = res.result as { idToken?: string | null; profile?: { givenName?: string | null; familyName?: string | null } };
      idToken = r.idToken || "";
      name = [r.profile?.givenName, r.profile?.familyName].filter(Boolean).join(" ");
    } else {
      const res = await SocialLogin.login({ provider: "google", options: {} });
      const r = res.result as { idToken?: string | null; profile?: { name?: string | null } };
      idToken = r.idToken || "";
      name = r.profile?.name || "";
    }
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    if (/cancel/i.test(msg) || /1001/.test(msg) || /12501/.test(msg)) throw new Error("cancelled");
    throw new Error(`${provider === "apple" ? "Apple" : "Google"} sign-in failed.`);
  }
  if (!idToken) throw new Error(`${provider === "apple" ? "Apple" : "Google"} sign-in failed.`);

  const result = await signIn("native", { provider, idToken, name, redirect: false });
  if (!result || result.error) throw new Error("Couldn't sign in. Please try again.");
  return true;
}

/** The signed-in account's verified email + proof (same shape as the email-code flow), or null. */
export async function sessionEmailProof(): Promise<{ email: string; proof: string } | null> {
  try {
    const r = await fetch("/api/auth/email/session-proof", { cache: "no-store" });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.email && j?.proof ? { email: j.email, proof: j.proof } : null;
  } catch {
    return null;
  }
}

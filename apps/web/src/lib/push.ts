"use client";

import { Capacitor } from "@capacitor/core";

/**
 * Ask for notification permission in the iOS / Android app, once the user has a
 * wallet (asking on first launch, before they know the app, gets "Don't Allow").
 * iOS shows its system prompt only once; after that this is a no-op.
 *
 * The device token is kept on the device for now. Sending pushes (APNs key,
 * a token endpoint, triggers) is not built yet.
 */
let asked = false;

export async function askForPush() {
  if (asked || typeof window === "undefined") return;
  if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable("PushNotifications")) return;
  asked = true;
  try {
    const { PushNotifications } = await import("@capacitor/push-notifications");
    let status = await PushNotifications.checkPermissions();
    if (status.receive === "prompt" || status.receive === "prompt-with-rationale") {
      status = await PushNotifications.requestPermissions();
    }
    if (status.receive !== "granted") return;
    await PushNotifications.addListener("registration", (t) => {
      try { localStorage.setItem("polyx-push-token", t.value); } catch {}
    });
    await PushNotifications.register();
  } catch {
    // Older app builds without the plugin, or the user said no: nothing to do.
  }
}

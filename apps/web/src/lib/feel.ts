"use client";

// How the app feels in the hand: haptics, small UI sounds, and the App Store
// rating prompt. Native haptics in the iOS shell (Capacitor bridge, the live
// site runs inside it), navigator.vibrate elsewhere. Sounds are synthesized with
// WebAudio, so there are no audio files to ship or load.

import { Capacitor } from "@capacitor/core";

export type Feel = "tap" | "select" | "press" | "success" | "warning" | "error";

const HAPTICS_KEY = "polyx-haptics";
const SOUNDS_KEY = "polyx-sounds";

const native = () => typeof window !== "undefined" && Capacitor.isNativePlatform();
const pref = (key: string) => typeof window === "undefined" || localStorage.getItem(key) !== "off";

export const feelPrefs = {
  haptics: () => pref(HAPTICS_KEY),
  sounds: () => pref(SOUNDS_KEY),
  setHaptics: (on: boolean) => localStorage.setItem(HAPTICS_KEY, on ? "on" : "off"),
  setSounds: (on: boolean) => localStorage.setItem(SOUNDS_KEY, on ? "on" : "off"),
};

// ---------------------------------------------------------------------------
// Haptics
// ---------------------------------------------------------------------------

let hapticsMod: Promise<typeof import("@capacitor/haptics")> | null = null;
const loadHaptics = () => (hapticsMod ??= import("@capacitor/haptics"));

const VIBRATE: Record<Feel, number | number[]> = {
  tap: 6,
  select: 8,
  press: 12,
  success: [10, 60, 18],
  warning: [14, 80, 14],
  error: [24, 60, 24, 60, 24],
};

export async function haptic(kind: Feel) {
  if (!feelPrefs.haptics()) return;
  if (!native()) {
    navigator.vibrate?.(VIBRATE[kind]);
    return;
  }
  try {
    const { Haptics, ImpactStyle, NotificationType } = await loadHaptics();
    switch (kind) {
      case "tap": return Haptics.impact({ style: ImpactStyle.Light });
      // A light impact, not selectionChanged(): the selection tick was too faint to
      // feel while scrubbing a chart (and is dropped entirely without selectionStart()).
      case "select": return Haptics.impact({ style: ImpactStyle.Light });
      case "press": return Haptics.impact({ style: ImpactStyle.Medium });
      case "success": return Haptics.notification({ type: NotificationType.Success });
      case "warning": return Haptics.notification({ type: NotificationType.Warning });
      case "error": return Haptics.notification({ type: NotificationType.Error });
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Sounds
// ---------------------------------------------------------------------------

let ctx: AudioContext | null = null;

/** Must first run inside a user gesture; iOS keeps audio locked until then. */
export function unlockAudio() {
  if (typeof window === "undefined") return;
  const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return;
  ctx ??= new AC();
  if (ctx.state === "suspended") ctx.resume().catch(() => {});
}

function tone(freq: number, at: number, dur: number, gain: number, type: OscillatorType = "sine", glideTo?: number) {
  if (!ctx) return;
  const t = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (glideTo) osc.frequency.exponentialRampToValueAtTime(glideTo, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

// Clicks wobble a few percent in pitch so a run of taps doesn't sound like one
// sample on repeat, without ever sounding like different notes.
const vary = (freq: number) => freq * (0.96 + Math.random() * 0.08);

export function sound(kind: Feel) {
  if (!feelPrefs.sounds() || !ctx || ctx.state !== "running") return;
  switch (kind) {
    case "tap": return tone(vary(1900), 0, 0.025, 0.018, "triangle");
    case "select": return tone(vary(1400), 0, 0.03, 0.02, "triangle");
    case "press": { const f = vary(520); return tone(f, 0, 0.07, 0.04, "sine", f * 0.73); }
    case "success":
      tone(784, 0, 0.12, 0.05);
      tone(1175, 0.08, 0.18, 0.05);
      return tone(1568, 0.16, 0.28, 0.04);
    case "warning": return tone(660, 0, 0.16, 0.045, "triangle");
    case "error":
      tone(330, 0, 0.12, 0.05, "triangle");
      return tone(247, 0.1, 0.2, 0.05, "triangle");
  }
}

/** Haptic and sound together, the usual call. */
export function feel(kind: Feel) {
  haptic(kind);
  sound(kind);
}

/** A short bell: two sine partials, quick attack, ~0.4s decay. */
export function ding() {
  if (!feelPrefs.sounds()) return;
  unlockAudio();
  if (!ctx || ctx.state !== "running") return;
  tone(1318.5, 0, 0.42, 0.07);
  tone(3296, 0, 0.26, 0.018);
}

/** A send, swap or trade landed: success haptic and the ding. */
export function confirmed() {
  haptic("success");
  ding();
}

/** A send, swap or trade failed. */
export function failed() {
  haptic("error");
  sound("error");
}

// ---------------------------------------------------------------------------
// Rating prompt
// ---------------------------------------------------------------------------
// Ask once the app has earned it: used on 4+ different days, installed a week,
// and either a few successful trades or plenty of use. Apple also throttles the
// sheet (at most 3 times a year) and shows nothing when it decides not to.

const RATE_KEY = "polyx-rate";
interface RateState { firstSeen: number; days: string[]; trades: number; askedAt: number | null; }

function rateState(): RateState {
  try {
    const s = JSON.parse(localStorage.getItem(RATE_KEY) || "null");
    if (s && typeof s.firstSeen === "number") return s;
  } catch {}
  return { firstSeen: Date.now(), days: [], trades: 0, askedAt: null };
}
const saveRate = (s: RateState) => localStorage.setItem(RATE_KEY, JSON.stringify(s));

export function noteAppOpen() {
  const s = rateState();
  const today = new Date().toISOString().slice(0, 10);
  if (!s.days.includes(today)) s.days = [...s.days, today].slice(-30);
  saveRate(s);
}

export function noteTrade() {
  const s = rateState();
  s.trades += 1;
  saveRate(s);
  // Right after a good trade is the best moment to ask.
  setTimeout(() => maybeAskForReview(), 1500);
}

export async function maybeAskForReview() {
  if (!native()) return;
  const s = rateState();
  // Two days in, and either two trades or three separate days of use. iOS itself
  // caps the sheet at three showings a year, so asking a bit early costs nothing.
  const earned = Date.now() - s.firstSeen >= 2 * 86_400_000 && (s.trades >= 2 || s.days.length >= 3);
  const recentlyAsked = s.askedAt !== null && Date.now() - s.askedAt < 120 * 86_400_000;
  if (!earned || recentlyAsked) return;
  try {
    const { InAppReview } = await import("@capacitor-community/in-app-review");
    await InAppReview.requestReview();
    s.askedAt = Date.now();
    saveRate(s);
  } catch {}
}

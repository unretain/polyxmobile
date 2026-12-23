// NFC Service - Wrapper for Capacitor NFC plugin
import { Capacitor } from "@capacitor/core";
import type { NdefRecord, NfcEvent } from "@capgo/capacitor-nfc";
import { ColdStickPayload, parseNfcPayload } from "./coldstick";

// TNF and type bytes for an NDEF well-known text record ("T")
const TNF_WELL_KNOWN = 1;
const TYPE_TEXT = [0x54];

// Build an NDEF text record: [status byte][lang code][utf-8 text]
function createTextRecord(text: string, lang = "en"): NdefRecord {
  const langBytes = Array.from(new TextEncoder().encode(lang));
  const textBytes = Array.from(new TextEncoder().encode(text));
  return {
    tnf: TNF_WELL_KNOWN,
    type: TYPE_TEXT,
    id: [],
    payload: [langBytes.length, ...langBytes, ...textBytes],
  };
}

// Decode an NDEF text record payload, stripping the status byte and lang code
function decodeTextRecord(payload: number[]): string {
  const langCodeLength = payload[0] & 0x3f;
  const textBytes = Uint8Array.from(payload.slice(1 + langCodeLength));
  return new TextDecoder().decode(textBytes);
}

/**
 * Swallow events the plugin kept from an earlier session. It sends nfcStateChange
 * (session ended) with retainUntilConsumed, so every finished session leaves one
 * waiting, and the NEXT listener receives it the instant it attaches: the next scan
 * or write "ended" before the sheet even opened. Same for any retained tag event.
 */
async function drainRetained(nfc: any): Promise<void> {
  try {
    const a = await nfc.addListener("nfcEvent", () => {});
    const b = await nfc.addListener("nfcStateChange", () => {});
    await new Promise((r) => setTimeout(r, 150));
    await a.remove();
    await b.remove();
  } catch {
    // best-effort
  }
}

// A real tag or a real cancel can't happen this soon after the sheet opens (it alone
// takes ~1s to appear); anything earlier is a replay.
const REPLAY_WINDOW_MS = 800;

// Check if NFC is available on this device
export async function isNfcAvailable(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) {
    return false;
  }

  try {
    const { CapacitorNfc } = await import("@capgo/capacitor-nfc");
    const { status } = await CapacitorNfc.getStatus();
    return status === "NFC_OK";
  } catch (error) {
    console.error("NFC check failed:", error);
    return false;
  }
}

// Start NFC scan session
export async function startNfcScan(
  onTagRead: (payload: ColdStickPayload | null, rawData: string) => void,
  onError: (error: string) => void
): Promise<() => void> {
  if (!Capacitor.isNativePlatform()) {
    onError("NFC is only available on native devices");
    return () => {};
  }

  try {
    const { CapacitorNfc } = await import("@capgo/capacitor-nfc");

    // Clear any stale listeners first.
    await (CapacitorNfc as any).removeAllListeners();

    // Leftover events from a previous session replay onto the next listener the
    // instant it attaches (a phantom read of the last wallet, or an instant
    // "cancelled"). Drain them first...
    await drainRetained(CapacitorNfc);

    // Fire each result at most once, so a cancel/timeout can't race a real read.
    let settled = false;

    // ...and, as a backstop, ignore anything that fires in the first moment after
    // we start. A real tag read can never complete that fast (the iOS sheet alone
    // takes ~1s), but a retained replay fires within a few ms of attaching.
    const scanStartedAt = Date.now();
    const listener = await CapacitorNfc.addListener("nfcEvent", async (event: NfcEvent) => {
      if (Date.now() - scanStartedAt < REPLAY_WINDOW_MS) return; // stale replay, drop it
      if (settled) return;
      settled = true;
      try {
        const records = event.tag.ndefMessage;
        if (records && records.length > 0) {
          const text = decodeTextRecord(records[0].payload);
          onTagRead(parseNfcPayload(text), text);
        } else {
          onTagRead(null, "");
        }
      } catch (err) {
        console.error("Error parsing NFC tag:", err);
        onError("Failed to read NFC tag data");
      } finally {
        // We run with invalidateAfterFirstRead:false (see startScanning below), so
        // the session does NOT auto-close after a read, close it ourselves.
        try {
          await CapacitorNfc.stopScanning();
        } catch {
          // already closed
        }
      }
    });

    // When the iOS sheet is cancelled or times out, the plugin invalidates the
    // session and fires nfcStateChange (never nfcEvent). Without handling it the
    // UI hangs forever on the "Scanning…" spinner. Treat it as "scan ended" so the
    // caller can reset back to a usable screen.
    const stateListener = await CapacitorNfc.addListener("nfcStateChange", () => {
      if (Date.now() - scanStartedAt < REPLAY_WINDOW_MS) return; // stale replay
      if (settled) return;
      settled = true;
      onError("Scan cancelled");
    });

    // invalidateAfterFirstRead:false is REQUIRED here: the plugin's real read path
    // (connect → readNDEF → emit) lives in its didDetect(tags:) delegate, and iOS
    // only calls that when invalidateAfterFirstRead is false. With the default
    // (true) the scan session never drives that handler, so the sheet opens and
    // nothing is ever read. This matches the (working) write path.
    await CapacitorNfc.startScanning({
      alertMessage: "Hold your ColdStick near the top of your phone",
      invalidateAfterFirstRead: false,
    } as any);

    return async () => {
      await listener.remove();
      await stateListener.remove();
      try {
        await CapacitorNfc.stopScanning();
      } catch {
        // session may already be closed
      }
    };
  } catch (error: any) {
    onError(error.message || "Failed to start NFC scan");
    return () => {};
  }
}

// Write data to NFC tag
export async function writeNfcTag(
  payload: ColdStickPayload,
  onSuccess: () => void,
  onError: (error: string) => void
): Promise<() => void> {
  if (!Capacitor.isNativePlatform()) {
    onError("NFC is only available on native devices");
    return () => {};
  }

  try {
    const { CapacitorNfc } = await import("@capgo/capacitor-nfc");

    const record = createTextRecord(JSON.stringify(payload));

    // Clear stale listeners so a leftover read-listener can't fire a false
    // "no NDEF message" while we're writing, then drop any event a previous session
    // left behind (a replayed tag event would try to write with no tag present).
    await (CapacitorNfc as any).removeAllListeners();
    await drainRetained(CapacitorNfc);

    // Report at most once: a write can't both succeed and be cancelled.
    let settled = false;
    const startedAt = Date.now();
    const finish = async (ok: boolean, message = "") => {
      if (settled) return;
      settled = true;
      if (ok) onSuccess(); else onError(message);
      try { await CapacitorNfc.stopScanning(); } catch { /* already closed */ }
    };

    // The tag must be discovered before it can be written to
    const listener = await CapacitorNfc.addListener("nfcEvent", async () => {
      if (settled || Date.now() - startedAt < REPLAY_WINDOW_MS) return;
      try {
        await CapacitorNfc.write({ records: [record] });
        await finish(true);
      } catch (err: any) {
        console.error("Error writing NFC tag:", err);
        const msg = String(err?.message || "");
        await finish(false, /capacity/i.test(msg)
          ? "This sticker is too small for a wallet. Use an NTAG215 or NTAG216 sticker."
          : msg || "Failed to write to NFC tag");
      }
    });

    // Sheet cancelled or timed out: without this the screen spun forever.
    const stateListener = await CapacitorNfc.addListener("nfcStateChange", () => {
      if (Date.now() - startedAt < REPLAY_WINDOW_MS) return;
      finish(false, "Write cancelled");
    });

    // NDEF session (needs only the NDEF entitlement, which is present). Keeps the
    // session open (invalidateAfterFirstRead:false) so we can write. NOTE: the
    // plugin's NDEF path bails on a *blank* sticker, so the sticker must already
    // hold an NDEF message (pre-format it once, then this overwrites it).
    await CapacitorNfc.startScanning({
      alertMessage: "Hold your NFC sticker near the top of your phone to write",
      invalidateAfterFirstRead: false,
    } as any);

    return async () => {
      await listener.remove();
      await stateListener.remove();
      try { await CapacitorNfc.stopScanning(); } catch { /* already closed */ }
    };
  } catch (error: any) {
    onError(error.message || "Failed to start NFC write session");
    return () => {};
  }
}

// Make NFC tag read-only (optional security feature)
export async function lockNfcTag(
  onSuccess: () => void,
  onError: (error: string) => void
): Promise<void> {
  if (!Capacitor.isNativePlatform()) {
    onError("NFC is only available on native devices");
    return;
  }

  try {
    const { CapacitorNfc } = await import("@capgo/capacitor-nfc");

    // Note: This makes the tag permanently read-only!
    await CapacitorNfc.makeReadOnly();
    onSuccess();
  } catch (error: any) {
    onError(error.message || "Failed to lock NFC tag");
  }
}

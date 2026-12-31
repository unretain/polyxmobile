"use client";

import { Capacitor } from "@capacitor/core";

/**
 * Pick a photo and return it as a square JPEG data URL (center-cropped, `size` px).
 * In the iOS / Android app this is the system photo picker (PHPicker on iOS) via
 * @capacitor/camera; builds without the plugin and the browser fall back to a
 * file input. Resolves null when the user cancels.
 */
export async function pickPhoto(size = 256): Promise<string | null> {
  let src: string | null = null;
  if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("Camera")) {
    try {
      const { Camera, CameraResultType, CameraSource } = await import("@capacitor/camera");
      const photo = await Camera.getPhoto({
        source: CameraSource.Photos,
        resultType: CameraResultType.DataUrl,
        quality: 90,
        width: size * 2,
        correctOrientation: true,
      });
      src = photo.dataUrl ?? null;
    } catch {
      return null; // cancelled or denied
    }
  } else {
    src = await pickWithInput();
  }
  return src ? squareJpeg(src, size) : null;
}

function pickWithInput(): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    };
    // Cancel fires on modern browsers; otherwise the promise just never resolves.
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}

function squareJpeg(src: string, size: number): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(img.width, img.height);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return resolve(null);
      ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

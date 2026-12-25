"use client";

import { useEffect, useState } from "react";
import { getTrackedWallets, type TrackedWallet } from "@/stores/pulseStore";

/** The tracked-wallet list, re-read whenever it changes (in this tab or another). */
export function useTrackedWallets(): TrackedWallet[] {
  const [list, setList] = useState<TrackedWallet[]>([]);
  useEffect(() => {
    const read = () => setList(getTrackedWallets());
    read();
    window.addEventListener("polyx:tracked", read);
    window.addEventListener("storage", read);
    return () => {
      window.removeEventListener("polyx:tracked", read);
      window.removeEventListener("storage", read);
    };
  }, []);
  return list;
}

/** Shrink a picked photo to a 96px square JPEG data URL, small enough for localStorage. */
export function shrinkImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const size = 96;
      const c = document.createElement("canvas");
      c.width = size;
      c.height = size;
      const g = c.getContext("2d");
      if (!g) { URL.revokeObjectURL(url); return reject(new Error("no canvas")); }
      const side = Math.min(img.width, img.height);
      g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.8));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("bad image")); };
    img.src = url;
  });
}

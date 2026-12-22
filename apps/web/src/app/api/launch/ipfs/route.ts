import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const PINATA_JWT = process.env.PINATA_JWT || "";
const PINATA_UPLOAD = "https://uploads.pinata.cloud/v3/files";
// Written into the coin's on-chain metadata, so every wallet and explorer follows
// it. Not ipfs.io: it now refuses plain HTTP (429, service-worker gateway only).
// Pinata's gateway is where these files are pinned, so it always has them.
const IPFS_GATEWAY = process.env.IPFS_PUBLIC_GATEWAY || "https://gateway.pinata.cloud/ipfs";

/**
 * POST /api/launch/ipfs, pins a token's image and metadata to IPFS and returns
 * the metadata URI that pump.fun's create instruction needs.
 *
 * This used to proxy pump.fun's own uploader. That endpoint is retired (it 404s
 * now, and PumpPortal's docs say to bring your own IPFS), so we pin through
 * Pinata: image first, then a metadata JSON document pointing at it.
 */
async function pinFile(file: Blob, filename: string): Promise<string> {
  const form = new FormData();
  form.set("network", "public");
  form.set("file", file, filename);
  const r = await fetch(PINATA_UPLOAD, {
    method: "POST",
    headers: { Authorization: `Bearer ${PINATA_JWT}` },
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  if (!r.ok) {
    console.error("[launch/ipfs] pinata upload failed:", r.status, text.slice(0, 200));
    throw new Error("pin failed");
  }
  const cid = JSON.parse(text)?.data?.cid;
  if (!cid) throw new Error("no cid returned");
  return cid;
}

export async function POST(req: NextRequest) {
  if (!PINATA_JWT) {
    return NextResponse.json(
      { error: "Launching is not configured yet. (No IPFS key set.)" },
      { status: 501 }
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "multipart form expected" }, { status: 400 });
  }

  const file = form.get("file");
  const name = String(form.get("name") || "").trim();
  const symbol = String(form.get("symbol") || "").trim();
  if (!(file instanceof File) || !name || !symbol) {
    return NextResponse.json({ error: "image, name and symbol are required" }, { status: 400 });
  }
  if (!file.type.startsWith("image/") || file.size > MAX_IMAGE_BYTES) {
    return NextResponse.json({ error: "image must be an image file under 5MB" }, { status: 400 });
  }

  try {
    const imageCid = await pinFile(file, file.name || "image");

    // pump.fun reads these keys off the metadata document.
    const metadata: Record<string, string> = {
      name: name.slice(0, 32),
      symbol: symbol.slice(0, 13),
      image: `${IPFS_GATEWAY}/${imageCid}`,
      description: String(form.get("description") || "").slice(0, 500),
    };
    for (const k of ["twitter", "telegram", "website"] as const) {
      const v = String(form.get(k) || "").trim();
      if (v) metadata[k] = v.slice(0, 200);
    }

    const metaCid = await pinFile(
      new Blob([JSON.stringify(metadata)], { type: "application/json" }),
      "metadata.json"
    );

    return NextResponse.json({ metadataUri: `${IPFS_GATEWAY}/${metaCid}` });
  } catch (e) {
    console.error("[launch/ipfs] error:", e);
    return NextResponse.json({ error: "metadata upload failed, try again" }, { status: 502 });
  }
}

/** GET /api/launch/ipfs, so the launch page can say up front whether it works. */
export async function GET() {
  return NextResponse.json({ configured: !!PINATA_JWT });
}

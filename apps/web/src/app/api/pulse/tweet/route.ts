/**
 * Tweet preview for the pulse rows' bird icon.
 *
 * A coin's metadata "twitter" field is whatever the deployer typed: a single tweet,
 * a profile, a community, or junk. Each is handled separately.
 *
 * PRIMARY SOURCE is Twitter's syndication endpoint (cdn.syndication.twimg.com), the
 * one embedded tweets use. It needs no key and returns structured JSON — text,
 * author, avatar, media, and the QUOTED TWEET inline. That last part is why it
 * replaced oEmbed here: oEmbed exposes a quote only as a trailing t.co link, so
 * showing it meant a HEAD to unwrap the link plus a second oEmbed — three round
 * trips, ~1.5-2.3s. This is one call at ~120-450ms. oEmbed stays as a fallback.
 *
 * Nothing third-party is returned as markup; the client renders plain fields.
 */
import { NextRequest, NextResponse } from "next/server";
import { gzipped } from "@/lib/gzip";
import { fetchTweet, parseTwitterUrl, profileInfo, profileLatest, type Preview } from "@/lib/tweetPreview";

async function getHandler(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get("url") || "";
  try {
    new URL(raw);
  } catch {
    return NextResponse.json({ error: "bad url" }, { status: 400 });
  }
  // Hosts we will act on. The url comes from on-chain token metadata, i.e. from anyone
  // who can pay to deploy a coin — without this it's an open proxy.
  const parsed = parseTwitterUrl(raw);
  if (!parsed) {
    return NextResponse.json({ error: "not a twitter url" }, { status: 400 });
  }
  const { target, handle, id } = parsed;

  // Profile (or community/search) link — no single tweet to show.
  if (!id) {
    if (!handle) {
      return NextResponse.json({ kind: "link", url: target.toString() } as Preview, {
        headers: { "Cache-Control": "public, max-age=3600" },
      });
    }
    const [info, latest] = await Promise.all([profileInfo(handle), profileLatest(handle)]);
    return NextResponse.json(
      { kind: "profile", url: target.toString(), latest, avatar: latest?.avatar, ...(info || {}), handle: info?.handle || handle } as Preview,
      { headers: { "Cache-Control": `public, max-age=${info || latest ? 900 : 300}` } }
    );
  }

  try {
    const got = await fetchTweet(id, target.toString(), handle);
    if (!got) throw new Error("no tweet");
    // Tweets are immutable enough to cache hard; this is hovered a lot. The bare
    // oEmbed fallback (no images) is only cached briefly so a retry can get them.
    return NextResponse.json(got.preview, { headers: { "Cache-Control": `public, max-age=${got.rich ? 86400 : 120}` } });
  } catch {
    // Deleted, protected, or both sources being slow — degrade to a plain link
    // rather than showing an error inside a hover card.
    const fallback: Preview = handle
      ? { kind: "profile", handle, url: target.toString() }
      : { kind: "link", url: target.toString() };
    return NextResponse.json(fallback, { headers: { "Cache-Control": "public, max-age=60" } });
  }
}

export const GET = gzipped(getHandler);

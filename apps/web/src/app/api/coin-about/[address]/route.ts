/**
 * A coin's About text from its launch tweet (lib/coinAbout.ts), for coins with no
 * description of their own. The coin's name, ticker and X link are looked up the
 * way the token page does: the live feed record, then /api/tokens' sources
 * (the feed's token route, DexScreener) with DexScreener socials.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { fallbackTokenInfo, dexSocials } from "@/lib/fallback";
import { MAJORS } from "@/lib/majors";
import { gzipped } from "@/lib/gzip";
import { coinAbout, peekCoinAbout } from "@/lib/coinAbout";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function answer(about: string | null) {
  return NextResponse.json(
    { about },
    { headers: { "Cache-Control": `public, max-age=${about ? 3600 : 300}` } }
  );
}

async function getHandler(
  _req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;
  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid token address" }, { status: 400 });
  }
  if (MAJORS.some((m) => m.address === address)) return answer(null);

  const hit = peekCoinAbout(address);
  if (hit) return answer(hit.about);

  let token: any = await feedFetch(`/api/feed/token/${address}`);
  if (!token?.address) token = await feedFetch(`/api/tokens/${encodeURIComponent(address)}`);
  if (!token?.address) token = await fallbackTokenInfo(address).catch(() => null);
  if (!token) return answer(null);
  // A real description always wins; the page shows that instead.
  if (typeof token.description === "string" && token.description.trim()) return answer(null);

  let twitter: string | undefined = token.twitter || undefined;
  if (!twitter && !token.telegram && !token.website) twitter = (await dexSocials(address)).twitter;

  const about = await coinAbout({ address, name: token.name, symbol: token.symbol, twitter });
  return answer(about);
}

export const GET = gzipped(getHandler);

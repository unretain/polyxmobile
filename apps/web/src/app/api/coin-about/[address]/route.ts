/**
 * A coin's About text from its launch tweet (lib/coinAbout.ts), for coins with no
 * description of their own. The coin's name, ticker and X link are looked up the
 * way the token page does: the live feed record, then /api/tokens' sources
 * (the feed's token route, DexScreener) with DexScreener socials. Majors have no
 * launch tweet: theirs is the opening of CoinGecko's description.
 */
import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { fallbackTokenInfo, dexSocials } from "@/lib/fallback";
import { MAJORS } from "@/lib/majors";
import { gzipped } from "@/lib/gzip";
import { coinAbout, peekCoinAbout } from "@/lib/coinAbout";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const majorCache = new Map<string, { at: number; about: string | null }>();

/** The first two or three sentences of CoinGecko's description, cached a day. */
async function majorAbout(cg: string): Promise<string | null> {
  const hit = majorCache.get(cg);
  if (hit && Date.now() - hit.at < (hit.about ? 86_400_000 : 600_000)) return hit.about;
  let about: string | null = null;
  try {
    const r = await fetch(
      `https://api.coingecko.com/api/v3/coins/${cg}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`,
      { signal: AbortSignal.timeout(6000) }
    );
    const text: string = r.ok ? (await r.json())?.description?.en || "" : "";
    const plain = text.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (plain) {
      const sentences = plain.match(/[^.!?]+[.!?]+(\s|$)/g) || [plain];
      let out = "";
      for (const s of sentences) { if (out && (out + s).length > 420) break; out += s; }
      about = out.trim() || null;
    }
  } catch { /* retried after ten minutes */ }
  majorCache.set(cg, { at: Date.now(), about });
  return about;
}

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
  const major = MAJORS.find((m) => m.address === address);
  if (major) return answer(await majorAbout(major.cg));

  const hit = peekCoinAbout(address);
  if (hit) return answer(hit.about);

  let token: any = await feedFetch(`/api/feed/token/${address}`);
  if (!token?.address) token = await feedFetch(`/api/tokens/${encodeURIComponent(address)}`);
  if (!token?.address) token = await fallbackTokenInfo(address).catch(() => null);
  if (!token) return answer(null);
  // A real description always wins; the page shows that instead.
  if (typeof token.description === "string" && token.description.trim()) return answer(null);

  let twitter: string | undefined = token.twitter || undefined;
  let website: string | undefined = token.website || undefined;
  if (!twitter && !token.telegram && !website) ({ twitter, website } = await dexSocials(address));

  const about = await coinAbout({ address, name: token.name, symbol: token.symbol, twitter, website });
  return answer(about);
}

export const GET = gzipped(getHandler);

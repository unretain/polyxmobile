import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { fallbackTokenInfo, dexSocials } from "@/lib/fallback";
import { gzipped } from "@/lib/gzip";
import { jupToken } from "@/lib/geckoTrades";
import { onchainToken } from "@/lib/onchainToken";

/** Fill a missing logo and fix decimals from Jupiter's token list; socials from DexScreener. */
async function enrich(token: any, address: string) {
  if (!token || typeof token !== "object") return token;
  const noSocials = !token.twitter && !token.telegram && !token.website;
  const [jup, soc] = await Promise.all([jupToken(address), noSocials ? dexSocials(address) : null]);
  if (soc) token = { ...token, ...soc };
  if (!jup) return token;
  return {
    ...token,
    logoUri: token.logoUri || jup.icon || undefined,
    decimals: Number.isFinite(jup.decimals) ? jup.decimals : token.decimals,
    name: token.name || jup.name,
    symbol: token.symbol || jup.symbol,
  };
}

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function getHandler(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;

  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid token address" }, { status: 400 });
  }

  const feed = await feedFetch(`/api/tokens/${encodeURIComponent(address)}`);
  if (feed) {
    return NextResponse.json(await enrich(feed, address), {
      headers: { "Cache-Control": "public, max-age=10" },
    });
  }

  try {
    const token = await fallbackTokenInfo(address);
    if (token) {
      return NextResponse.json(await enrich(token, address), {
        headers: { "Cache-Control": "public, max-age=10" },
      });
    }
  } catch (error) {
    console.error(`[tokens/${address}] Fallback also failed:`, error);
  }

  // No data source knows it: read it from the chain.
  const chain = await onchainToken(address);
  if (chain) {
    return NextResponse.json(chain, { headers: { "Cache-Control": "public, max-age=10" } });
  }
  return NextResponse.json({ error: "Token not found" }, { status: 404 });
}

export const GET = gzipped(getHandler);

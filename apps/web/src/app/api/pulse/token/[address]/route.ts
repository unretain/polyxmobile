/**
 * Single token from the shared API gRPC feed. A coin the feed doesn't have is read
 * from the chain (name, logo, supply, price from candles); 404 only if it isn't a mint.
 */

import { NextRequest, NextResponse } from "next/server";
import { feedFetch } from "@/lib/feed";
import { MAJORS } from "@/lib/majors";
import { majorPrices } from "@/lib/majorPrices";
import { gzipped } from "@/lib/gzip";
import { onchainToken } from "@/lib/onchainToken";

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function getHandler(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { address } = await params;
  if (!address || !SOLANA_ADDRESS_REGEX.test(address)) {
    return NextResponse.json({ error: "Invalid token address" }, { status: 400 });
  }

  // Majors (SOL, Wormhole ETH, cbBTC, JUP...) never pass through the pump feed, so
  // wallets holding them showed a bare mint and $0. Answer with the major itself.
  const major = MAJORS.find((m) => m.address === address);
  if (major) {
    const prices = await majorPrices();
    const row = prices?.[major.cg];
    const solUsd = prices?.solana?.usd || 0;
    const price = row?.usd ?? 0;
    return NextResponse.json(
      {
        address,
        symbol: major.symbol,
        name: major.name,
        logoUri: major.logo,
        decimals: major.decimals,
        price,
        priceSol: solUsd > 0 ? price / solUsd : 0,
        priceChange24h: row?.usd_24h_change ?? null,
        marketCap: row?.usd_market_cap ?? 0,
        marketCapSol: solUsd > 0 ? (row?.usd_market_cap ?? 0) / solUsd : 0,
        volume24h: row?.usd_24h_vol ?? 0,
        major: true,
      },
      { headers: { "Cache-Control": "public, max-age=30" } }
    );
  }

  const feed = await feedFetch(`/api/feed/token/${address}`);
  if (feed && feed.address) {
    return NextResponse.json(feed, { headers: { "Cache-Control": "public, max-age=2" } });
  }

  const chain = await onchainToken(address);
  if (chain) {
    return NextResponse.json(chain, { headers: { "Cache-Control": "public, max-age=5" } });
  }
  return NextResponse.json({ error: "Token not found" }, { status: 404 });
}

export const GET = gzipped(getHandler);

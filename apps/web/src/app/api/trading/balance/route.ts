import { NextResponse } from "next/server";
import { MAJORS } from "@/lib/majors";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getJupiterService, SOL_MINT } from "@/lib/jupiter";
import { TradeStatus } from "@prisma/client";
import { dexQuotes, type DexQuote } from "@/lib/fallback";

// GET /api/trading/balance?address=<pubkey>
// A wallet balance is public on-chain data. Session-based (custodial) users get
// their wallet from the DB; client-side wallets (mobile / demo) pass ?address=.
// SOL/USD with graceful degradation: live gRPC feed -> DB cache -> Binance.
// The wallet widget must never die just because one price source is down
// (locally there is no DB at all, and that 500'd the whole endpoint).
async function getSolPriceUsd(): Promise<number | null> {
  try {
    const { feedFetch } = await import("@/lib/feed");
    const s = await feedFetch("/api/feed/status");
    if (s?.solPrice > 0) return s.solPrice;
  } catch {}
  try {
    const priceCache = await prisma.priceCache.findUnique({ where: { symbol: "SOL" } });
    if (priceCache?.priceUsd) return priceCache.priceUsd;
  } catch {}
  try {
    const r = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT", {
      signal: AbortSignal.timeout(4000),
      next: { revalidate: 30 },
    });
    const j = await r.json();
    const p = parseFloat(j?.price);
    if (p > 0) return p;
  } catch {}
  return null;
}

export async function GET(req: Request) {
  try {
    // auth() needs the DB adapter; a client-side wallet request must survive without it.
    const session = await auth().catch(() => null);
    const addressParam = new URL(req.url).searchParams.get("address");

    let walletAddress: string | null = addressParam;
    if (!walletAddress && session?.user?.id) {
      const user = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: { walletAddress: true },
      });
      walletAddress = user?.walletAddress ?? null;
    }

    if (!walletAddress) {
      return NextResponse.json({ error: "No wallet address" }, { status: 400 });
    }

    // Fetch balance data from RPC
    const jupiter = getJupiterService();
    const [solBalance, tokenAccounts] = await Promise.all([
      jupiter.getSolBalance(walletAddress),
      jupiter.getTokenAccounts(walletAddress),
    ]);

    // Format SOL balance
    const solUiBalance = solBalance / 1e9; // Convert lamports to SOL

    // Format token balances
    let tokensWithBalance = tokenAccounts
      .filter((t) => Number(t.balance) > 0)
      .map((t) => ({
        mint: t.mint,
        balance: t.balance,
        uiBalance: Number(t.balance) / Math.pow(10, t.decimals),
        decimals: t.decimals,
      }));

    // FALLBACK: If RPC returns no tokens, calculate from trade history.
    // Only for custodial (session) users, client-side wallets rely on the RPC read.
    if (tokensWithBalance.length === 0 && session?.user?.id) {
      const trades = await prisma.trade.findMany({
        where: { userId: session.user.id, status: TradeStatus.SUCCESS },
        orderBy: { confirmedAt: "asc" },
      });

      const tokenBalances = new Map<string, { balance: number; symbol: string }>();
      for (const trade of trades) {
        const isBuy = trade.inputMint === SOL_MINT;
        const tokenMint = isBuy ? trade.outputMint : trade.inputMint;
        const tokenSymbol = isBuy ? trade.outputSymbol : trade.inputSymbol;
        const tokenAmount = isBuy ? Number(trade.amountOut) / 1e6 : Number(trade.amountIn) / 1e6;
        const current = tokenBalances.get(tokenMint) || { balance: 0, symbol: tokenSymbol };
        current.balance += isBuy ? tokenAmount : -tokenAmount;
        tokenBalances.set(tokenMint, current);
      }

      tokensWithBalance = Array.from(tokenBalances.entries())
        .filter(([, data]) => data.balance > 0.000001)
        .map(([mint, data]) => ({
          mint,
          balance: Math.floor(data.balance * 1e6).toString(),
          uiBalance: data.balance,
          decimals: 6,
        }));
    }

    const solPriceUsd = await getSolPriceUsd();

    // Prices from Jupiter; names, logos and the prices Jupiter lacks from DexScreener.
    let prices = new Map<string, number>();
    let quotes = new Map<string, DexQuote | null>();
    const tokenMints = tokensWithBalance.map((t) => t.mint);
    if (tokenMints.length > 0) {
      [prices, quotes] = await Promise.all([
        getJupiterService().getTokenPrices(tokenMints).catch(() => new Map<string, number>()),
        dexQuotes(tokenMints).catch(() => new Map<string, DexQuote | null>()),
      ]);
    }

    // A coin with no price anywhere and no pool (airdropped spam, dead mints) isn't
    // a holding: it stays out of the list instead of showing as a bare address.
    const tokens = tokensWithBalance.flatMap((t) => {
      const major = MAJORS.find((m) => m.address === t.mint);
      const q = quotes.get(t.mint);
      const priceUsd = prices.get(t.mint) || q?.price || null;
      if (!priceUsd && !major && quotes.get(t.mint) === null) return [];
      return [{
        ...t,
        // Name the majors (Wormhole ETH, cbBTC, JUP...) so pickers don't show a bare mint.
        symbol: major?.symbol || q?.symbol || undefined,
        name: q?.name || undefined,
        logoUri: q?.logoUri,
        priceChange24h: q?.priceChange24h ?? null,
        priceUsd,
        valueUsd: priceUsd ? t.uiBalance * priceUsd : null,
      }];
    });

    // Calculate total value
    const solValueUsd = solPriceUsd ? solUiBalance * solPriceUsd : null;
    const tokensValueUsd = tokens.reduce((sum, t) => sum + (t.valueUsd || 0), 0);
    const totalValueUsd = solValueUsd !== null ? solValueUsd + tokensValueUsd : null;

    return NextResponse.json({
      walletAddress,
      sol: {
        mint: SOL_MINT,
        balance: solBalance.toString(),
        uiBalance: solUiBalance,
        decimals: 9,
        priceUsd: solPriceUsd,
        valueUsd: solValueUsd,
      },
      tokens,
      totalValueUsd,
    });
  } catch (error) {
    console.error("Balance error:", error);
    return NextResponse.json({ error: "Failed to get balance" }, { status: 500 });
  }
}

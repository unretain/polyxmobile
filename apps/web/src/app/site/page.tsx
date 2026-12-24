import type { Metadata } from "next";
import { SiteHome } from "@/components/site/SiteHome";

// Served at the root of polyx.trade (middleware rewrites / to /site there).
export const metadata: Metadata = {
  title: "[polyx] - Trade Solana memecoins",
  description: "Trade Solana memecoins on iPhone, Android and the web.",
};

export default function SitePage() {
  return <SiteHome />;
}

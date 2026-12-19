// Majors on the home page. Prices and candles come from CoinGecko's free API,
// keyed by `cg`; `address` is the Solana mint the row opens (wrapped BTC/ETH).
const cg = (p: string) => `https://assets.coingecko.com/coins/images/${p}`;

export const MAJORS = [
  { cg: "solana", decimals: 9, address: "So11111111111111111111111111111111111111112", symbol: "SOL", name: "Solana", logo: "/solana-logo.png" },
  { cg: "bitcoin", decimals: 8, address: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", symbol: "BTC", name: "Bitcoin", logo: cg("1/small/bitcoin.png") },
  { cg: "ethereum", decimals: 8, address: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", symbol: "ETH", name: "Ethereum", logo: cg("279/small/ethereum.png") },
  { cg: "jupiter-exchange-solana", decimals: 6, address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", symbol: "JUP", name: "Jupiter", logo: cg("34188/small/jup.png") },
  { cg: "bonk", decimals: 5, address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: "BONK", name: "Bonk", logo: cg("28600/small/bonk.jpg") },
  { cg: "dogwifcoin", decimals: 6, address: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", symbol: "WIF", name: "dogwifhat", logo: cg("33566/small/dogwifhat.jpg") },
  { cg: "jito-governance-token", decimals: 9, address: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", symbol: "JTO", name: "Jito", logo: cg("33228/small/jto.png") },
  { cg: "pyth-network", decimals: 6, address: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", symbol: "PYTH", name: "Pyth", logo: cg("31924/small/pyth.png") },
  { cg: "raydium", decimals: 6, address: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", symbol: "RAY", name: "Raydium", logo: cg("13928/small/PSigc4ie_400x400.jpg") },
] as const;

export type Major = (typeof MAJORS)[number];

export interface MajorQuote {
  symbol: string;
  price: number | null;
  change24h: number | null;
  marketCap: number | null;
  volume24h: number | null;
}

/** Chart ranges for majors, as CoinGecko OHLC `days` (30m bars at 1D, 4h at 1W/1M, 4d at 1Y). */
export const MAJOR_RANGES = [
  { value: "1d", label: "1D", days: 1 },
  { value: "1w", label: "1W", days: 7 },
  { value: "1m", label: "1M", days: 30 },
  { value: "1y", label: "1Y", days: 365 },
] as const;
export type MajorRange = (typeof MAJOR_RANGES)[number]["value"];

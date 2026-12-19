// Majors on the home page. Prices and candles come from CoinGecko's free API,
// keyed by `cg`; `address` is the Solana mint the row opens (wrapped BTC/ETH).
const cg = (p: string) => `https://assets.coingecko.com/coins/images/${p}`;

export const MAJORS = [
  { cg: "solana", address: "So11111111111111111111111111111111111111112", symbol: "SOL", name: "Solana", logo: "/solana-logo.png" },
  { cg: "bitcoin", address: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", symbol: "BTC", name: "Bitcoin", logo: cg("1/small/bitcoin.png") },
  { cg: "ethereum", address: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", symbol: "ETH", name: "Ethereum", logo: cg("279/small/ethereum.png") },
  { cg: "jupiter-exchange-solana", address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", symbol: "JUP", name: "Jupiter", logo: cg("34188/small/jup.png") },
  { cg: "bonk", address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: "BONK", name: "Bonk", logo: cg("28600/small/bonk.jpg") },
  { cg: "dogwifcoin", address: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", symbol: "WIF", name: "dogwifhat", logo: cg("33566/small/dogwifhat.jpg") },
  { cg: "jito-governance-token", address: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", symbol: "JTO", name: "Jito", logo: cg("33228/small/jto.png") },
  { cg: "pyth-network", address: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", symbol: "PYTH", name: "Pyth", logo: cg("31924/small/pyth.png") },
  { cg: "raydium", address: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", symbol: "RAY", name: "Raydium", logo: cg("13928/small/PSigc4ie_400x400.jpg") },
] as const;

export type Major = (typeof MAJORS)[number];

export interface MajorQuote {
  symbol: string;
  price: number | null;
  change24h: number | null;
}

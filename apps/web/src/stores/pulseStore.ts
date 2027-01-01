import { create } from "zustand";
import { persist } from "zustand/middleware";
import { io, Socket } from "socket.io-client";

const WS_URL = process.env.NEXT_PUBLIC_WS_URL || "http://localhost:3001";
let _pulseSocket: Socket | null = null;

// ---- Wallet tracking --------------------------------------------------------
// The tracked list lives in localStorage; the server matches trades against it
// and pushes "wallet:trade" events down this same socket.
export interface TrackedWallet {
  address: string;
  label?: string;
  /** Shown in their chart bubble: an emoji, or a small photo (data URL, kept on this device). */
  emoji?: string;
  image?: string;
  /** Toast / notify on their trades. Default on. */
  notify?: boolean;
}
const TRACKED_KEY = "polyx-tracked-wallets";

export function getTrackedWallets(): TrackedWallet[] {
  try {
    const raw = localStorage.getItem(TRACKED_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

export function saveTrackedWallets(list: TrackedWallet[]): void {
  try { localStorage.setItem(TRACKED_KEY, JSON.stringify(list.slice(0, 25))); } catch {}
  syncTrackedWallets();
  if (typeof window !== "undefined") window.dispatchEvent(new Event("polyx:tracked"));
}

/** Add or update one tracked wallet (merged into its existing entry). */
export function upsertTrackedWallet(w: TrackedWallet): void {
  const list = getTrackedWallets();
  const i = list.findIndex((x) => x.address === w.address);
  if (i >= 0) list[i] = { ...list[i], ...w };
  else list.unshift({ notify: true, ...w });
  saveTrackedWallets(list);
}

export function untrackWallet(address: string): void {
  saveTrackedWallets(getTrackedWallets().filter((w) => w.address !== address));
}

/** Push the current tracked list to the server (called on connect + on change). */
export function syncTrackedWallets(): void {
  if (!_pulseSocket) return;
  _pulseSocket.emit("wallets:track", getTrackedWallets().map((w) => w.address));
}

export interface OHLCV {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PulseToken {
  address: string;
  symbol: string;
  name: string;
  logoUri?: string;
  price: number;
  priceChange24h: number;
  volume24h: number;
  liquidity: number;
  marketCap: number;
  txCount: number;
  createdAt: number;
  source?: string;
  description?: string;
  twitter?: string;
  telegram?: string;
  website?: string;
  complete?: boolean;
  replyCount?: number;
  ohlcv: OHLCV[];
  // Curve-based bonding progress (% of curve tokens sold, price-independent)
  progress?: number;
  marketCapSol?: number;
  // Gas fees (network + priority + tips) summed across every txn on the coin.
  feesPaidSol?: number;
  buys?: number;
  sells?: number;
  // Live migration-target market cap in USD (fixed curve point × SOL price)
  migrationMc?: number;
  launchpad?: "polyx";
  creatorFeeBps?: number;
  destination?: string;
}

interface PulseStore {
  // New pairs (just launched on pump.fun/meteora)
  newPairs: PulseToken[];
  // Graduating (about to complete bonding curve - "Final Stretch")
  graduatingPairs: PulseToken[];
  // Graduated/Migrated (completed bonding curve, on Raydium/PumpSwap)
  graduatedPairs: PulseToken[];

  isLoading: boolean;
  error: string | null;
  lastUpdate: number;
  sources: string[];
  isRealtime: boolean;

  // Actions
  fetchNewPairs: () => Promise<void>;
  fetchGraduatingPairs: () => Promise<void>;
  fetchGraduatedPairs: () => Promise<void>;
  fetchAllPairs: () => Promise<void>;
  fetchTokenOHLCV: (address: string) => Promise<OHLCV[]>;
  updateTokenOHLCV: (address: string, ohlcv: OHLCV[]) => void;
  getTokenByAddress: (address: string) => PulseToken | undefined;

  // Real-time actions
  connectRealtime: () => void;
  disconnectRealtime: () => void;
  addNewPair: (token: PulseToken) => void;
  addGraduatingPair: (token: PulseToken) => void;
  addMigratedPair: (token: PulseToken) => void;
}

// API calls go through Next.js proxy routes which use RPC polling

/**
 * Normalise an API token for the store.
 *
 * SPREADS the payload first, deliberately. This used to list every field by hand and
 * silently dropped the ones it did not know about, feesPaidSol, buys and sells among
 * them. That is not a cosmetic loss: the pulse filters treat a missing metric as
 * UNKNOWN and keep the row (an absent column must not silently empty a list), so a
 * fee/buys/sells bound could never exclude anything, no matter how correct the API
 * was. Spreading means a new server field arrives intact instead of vanishing here.
 */
export const mapTokenData = (token: any): PulseToken => ({
  ...token,
  address: token.address,
  symbol: token.symbol,
  name: token.name,
  logoUri: token.logoUri || token.image_uri,
  price: token.price || 0,
  priceChange24h: token.priceChange24h || 0,
  volume24h: token.volume24h || 0,
  liquidity: token.liquidity || 0,
  marketCap: token.marketCap || 0,
  txCount: token.txCount || token.replyCount || 0,
  createdAt: token.createdAt || Date.now(),
  source: token.source,
  description: token.description,
  twitter: token.twitter,
  telegram: token.telegram,
  website: token.website,
  complete: token.complete,
  replyCount: token.replyCount,
  progress: typeof token.progress === "number" ? token.progress : undefined,
  marketCapSol: token.marketCapSol,
  migrationMc: token.migrationMc,
  // Metrics the filters bound on. Explicit so they are never undefined-by-omission
  // again: undefined means "unknown" to the filter and is kept unconditionally.
  feesPaidSol: Number(token.feesPaidSol) || 0,
  buys: Number(token.buys) || 0,
  sells: Number(token.sells) || 0,
  ohlcv: [],
});

const MAX_PAIRS = 100; // Maximum pairs to keep in each list

// Filter out stale/invalid tokens from persisted data
const filterValidTokens = (tokens: PulseToken[]): PulseToken[] => {
  const now = Date.now();
  const twentyFourHoursAgo = now - 24 * 60 * 60 * 1000;

  return tokens
    .map((t) => {
      // Clean up invalid image URLs (image.pump.fun doesn't exist)
      if (t.logoUri && t.logoUri.includes("image.pump.fun")) {
        return { ...t, logoUri: undefined };
      }
      return t;
    })
    .filter((t) => {
      // Must have valid address and symbol
      if (!t.address || !t.symbol || t.symbol === "???") return false;
      // Must be from last 24 hours (new tokens only)
      if (t.createdAt < twentyFourHoursAgo) return false;
      // Must be from pump.fun/pumpportal/moralis source (not trending like SOL, TRUMP)
      if (t.source && !["pump.fun", "pumpportal", "meteora", "moralis"].includes(t.source)) return false;
      // Filter out known established tokens that shouldn't be in Pulse
      const establishedSymbols = ["SOL", "TRUMP", "BONK", "WIF", "JUP", "USDC", "USDT", "RAY", "ORCA", "KAZOO"];
      if (establishedSymbols.includes(t.symbol.toUpperCase())) return false;
      return true;
    });
};

export const usePulseStore = create<PulseStore>()(
  persist(
    (set, get) => ({
      newPairs: [],
      graduatingPairs: [],
      graduatedPairs: [],
      isLoading: false,
      error: null,
      lastUpdate: 0,
      sources: [],
      isRealtime: false,

  fetchNewPairs: async () => {
    try {
      const response = await fetch(`/api/pulse/new-pairs?limit=50&source=all`);
      if (!response.ok) throw new Error(`API error: ${response.status}`);
      const data = await response.json();

      const tokens = (data.data || []).map(mapTokenData);
      set({
        newPairs: tokens,
        sources: data.sources || ["grpc"],
        isRealtime: data.realtime || false,
      });
    } catch (error) {
      console.error("Failed to fetch new pairs:", error);
    }
  },

  fetchGraduatingPairs: async () => {
    try {
      const response = await fetch(`/api/pulse/graduating`);
      if (!response.ok) throw new Error(`API error: ${response.status}`);
      const data = await response.json();

      const tokens = (data.data || []).map(mapTokenData);
      // Sort by progress (highest first) - tokens closest to graduation
      tokens.sort((a: PulseToken, b: PulseToken) => (b.marketCap || 0) - (a.marketCap || 0));
      set({ graduatingPairs: tokens });
    } catch (error) {
      console.error("Failed to fetch graduating pairs:", error);
    }
  },

  fetchGraduatedPairs: async () => {
    try {
      const response = await fetch(`/api/pulse/graduated`);
      if (!response.ok) throw new Error(`API error: ${response.status}`);
      const data = await response.json();

      const tokens = (data.data || []).map(mapTokenData);
      // Sort by most recent graduation
      tokens.sort((a: PulseToken, b: PulseToken) => (b.createdAt || 0) - (a.createdAt || 0));
      set({ graduatedPairs: tokens });
    } catch (error) {
      console.error("Failed to fetch graduated pairs:", error);
    }
  },

  fetchAllPairs: async () => {
    set({ isLoading: true, error: null });
    try {
      await Promise.all([
        get().fetchNewPairs(),
        get().fetchGraduatingPairs(),
        get().fetchGraduatedPairs(),
      ]);
      set({ isLoading: false, lastUpdate: Date.now() });
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : "Failed to fetch pairs",
        isLoading: false,
      });
    }
  },

  fetchTokenOHLCV: async (address: string) => {
    try {
      // Use Next.js proxy route with 1-minute candles (protects internal API key)
      const response = await fetch(`/api/pulse/ohlcv/${address}?timeframe=1min`);

      if (!response.ok) {
        throw new Error(`API error: ${response.status}`);
      }

      const result = await response.json();
      // The pulse endpoint returns { address, timeframe, data, timestamp, source }
      const ohlcv: OHLCV[] = result.data || [];
      return ohlcv;
    } catch (error) {
      console.error(`Failed to fetch OHLCV for ${address}:`, error);
      return [];
    }
  },

  updateTokenOHLCV: (address: string, ohlcv: OHLCV[]) => {
    const { newPairs, graduatingPairs, graduatedPairs } = get();

    const updateList = (list: PulseToken[]) =>
      list.map((token) =>
        token.address === address ? { ...token, ohlcv } : token
      );

    set({
      newPairs: updateList(newPairs),
      graduatingPairs: updateList(graduatingPairs),
      graduatedPairs: updateList(graduatedPairs),
    });
  },

  // Get a token by address from any of the lists
  getTokenByAddress: (address: string) => {
    const { newPairs, graduatingPairs, graduatedPairs } = get();
    return (
      newPairs.find((t) => t.address === address) ||
      graduatingPairs.find((t) => t.address === address) ||
      graduatedPairs.find((t) => t.address === address)
    );
  },

  // Connect to the ONE live stream: the API's WebSocket broadcast. Every user
  // gets the same `pulse:snapshot` (built from the single server-side gRPC feed)
  // pushed ~1x/sec, no per-client polling.
  connectRealtime: () => {
    if (_pulseSocket) return;
    // Instant first paint from HTTP snapshot, then the socket takes over.
    get().fetchAllPairs();

    // WebSocket FIRST now that HTTP/3 is disabled at Cloudflare. WS is proven clean
    // through CF; it's the *polling* long-poll that intermittently resets for clients
    // (ERR_CONNECTION_RESET). Going straight to WS skips the flaky polling handshake.
    // tryAllTransports keeps polling as a genuine fallback if WS ever fails to open, so
    // the connection is never left dead.
    const socket = io(WS_URL, { transports: ["websocket", "polling"], tryAllTransports: true, reconnection: true, reconnectionDelay: 1000 });
    _pulseSocket = socket;

    socket.on("connect", () => {
      socket.emit("subscribe:pulse");
      syncTrackedWallets(); // re-send the tracked list on every (re)connect
      set({ isRealtime: true });
    });

    // Tracked-wallet activity → app-wide event (WalletTradeToasts listens).
    socket.on("wallet:trade", (t: any) => {
      try {
        window.dispatchEvent(new CustomEvent("polyx:wallet-trade", { detail: t }));
      } catch { /* non-browser */ }
    });

    const applySnapshot = (snap: any) => {
      if (!snap) return;
      const st = get();
      const nn = (snap.newPairs || []).map(mapTokenData);
      const ng = (snap.graduating || []).map(mapTokenData);
      const nd = (snap.graduated || []).map(mapTokenData);
      // The server now marks a snapshot `authoritative` when its lists are
      // ClickHouse-backed (or the live feed is connected). On those we REPLACE, so an
      // empty list actually empties, previously "keep what we had if the snapshot is
      // empty" meant the migrated list could never clear after an API restart, because
      // graduatedTokens is empty for up to 30 min after boot and the socket pushed
      // `graduated: []` every second. Non-authoritative snapshots still can't wipe us.
      //
      // Migrated coins stay until newer migrations push them out: the live list only
      // holds what migrated since the API last started, so replacing wiped the list
      // (and the ClickHouse page loaded on open) after every restart. Live rows update
      // the coins they carry; the rest are kept, newest migration first.
      const live = new Set(nd.map((t: PulseToken) => t.address));
      const migrated = [...nd, ...st.graduatedPairs.filter((t) => !live.has(t.address))]
        .sort((a: any, b: any) => (b.graduatedAt || b.createdAt || 0) - (a.graduatedAt || a.createdAt || 0))
        .slice(0, MAX_PAIRS);
      set({
        // An empty list is a restarting feed, never a real empty board.
        newPairs: nn.length ? nn : st.newPairs,
        graduatingPairs: ng.length ? ng : st.graduatingPairs,
        graduatedPairs: migrated,
        lastUpdate: Date.now(),
      });
    };
    socket.on("pulse:snapshot", applySnapshot);
    socket.on("pulse:new", (token: any) => {
      if (token) get().addNewPair(mapTokenData(token));
    });

    socket.on("disconnect", () => set({ isRealtime: false }));
    // If the socket can't connect, fall back to light polling.
    socket.on("connect_error", () => {
      if (!(window as any).__pulsePollingInterval) {
        (window as any).__pulsePollingInterval = setInterval(() => get().fetchAllPairs(), 5000);
      }
    });
  },

  disconnectRealtime: () => {
    // Intentionally does NOT tear the socket down. Home and Pulse both call this
    // on unmount, so navigating between them was disconnect -> redial -> wait for
    // the next snapshot on every page switch, the single biggest reason moving
    // around the app felt slow. One app-wide socket costs the server one extra
    // room member; keeping it means the store still has live lists the instant
    // the next page mounts. (connectRealtime is already idempotent.)
    const interval = (window as any).__pulsePollingInterval;
    if (interval) {
      clearInterval(interval);
      (window as any).__pulsePollingInterval = null;
    }
    set({ isRealtime: false });
  },

  // Add a new pair to the top of the list
  addNewPair: (token: PulseToken) => {
    const { newPairs } = get();

    // Check if token already exists
    if (newPairs.some((t) => t.address === token.address)) {
      return;
    }

    // Add to top, keep max size
    set({
      newPairs: [token, ...newPairs].slice(0, MAX_PAIRS),
      lastUpdate: Date.now(),
    });
  },

  // Add a graduating pair (near $69k market cap)
  addGraduatingPair: (token: PulseToken) => {
    const { newPairs, graduatingPairs } = get();

    // Check if token already exists in graduating
    if (graduatingPairs.some((t) => t.address === token.address)) {
      // Update existing token with new market cap
      set({
        graduatingPairs: graduatingPairs.map((t) =>
          t.address === token.address ? { ...t, marketCap: token.marketCap } : t
        ),
      });
      return;
    }

    // Remove from new pairs if present
    const updatedNewPairs = newPairs.filter((t) => t.address !== token.address);

    // Add to graduating, sorted by market cap (highest first)
    const updatedGraduating = [token, ...graduatingPairs]
      .sort((a, b) => b.marketCap - a.marketCap)
      .slice(0, MAX_PAIRS);

    set({
      newPairs: updatedNewPairs,
      graduatingPairs: updatedGraduating,
      lastUpdate: Date.now(),
    });
  },

  // Add a migrated pair
  addMigratedPair: (token: PulseToken) => {
    const { graduatedPairs } = get();

    if (graduatedPairs.some((t) => t.address === token.address)) {
      return;
    }

    set({
      graduatedPairs: [token, ...graduatedPairs].slice(0, MAX_PAIRS),
    });
  },
    }),
    {
      // v2 name intentionally abandons any previously-cached "pulse-store" data.
      name: "pulse-store-v2",
      // Do NOT persist the live token lists, new pairs is a realtime feed and
      // must always come fresh from the server (ClickHouse). Persisting it made
      // stale hours-old tokens rehydrate from localStorage on page load.
      partialize: () => ({}),
    }
  )
);

// ---------------------------------------------------------------------------
// Shared realtime socket accessor.
// Other views (e.g. a token page) must NOT open their own socket to the box -
// every NEW connection handshake to the origin tends to get reset, while an
// already-established WebSocket survives. So they reuse THIS one connection and
// subscribe their own rooms on it (subscribe:token). Returns the singleton,
// connecting it (idempotently) if it isn't up yet.
// ---------------------------------------------------------------------------
export function ensureRealtimeSocket(): Socket {
  if (!_pulseSocket) usePulseStore.getState().connectRealtime();
  return _pulseSocket!;
}

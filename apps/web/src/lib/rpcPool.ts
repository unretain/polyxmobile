/**
 * Server-side Solana RPC pool: every configured provider stitched into one.
 *
 * Each free tier on its own refuses a burst: they limit requests per second
 * (Alchemy 25+, Helius ~10, QuickNode ~15, Tatum ~3). The pool gives each endpoint a per-second
 * budget, spreads calls round-robin over the ones with budget left, and when one
 * answers 429 / 5xx / times out it sits out briefly (doubling, up to 30s) while
 * the call retries on another.
 *
 * Keys only come from env, never the client:
 *   HELIUS_API_KEY, ALCHEMY_RPC_URL, QUICKNODE_RPC_URL, CHAINSTACK_RPC_URL, ONFINALITY_API_KEY, TATUM_API_KEY,
 *   SOLANA_RPC_POOL (extra comma-separated URLs), plus keyless publicnode.
 * publicnode keeps only ~2 days of history, so it's skipped for history methods.
 */

type Endpoint = {
  name: string;
  url: string;
  headers: Record<string, string>;
  max: number; // requests per second
  archive: boolean;
  inFlight: number;
  stamps: number[]; // start times in the last second
  coolUntil: number;
  strikes: number;
};

const HISTORY = new Set(["getSignaturesForAddress", "getTransaction", "getBlock", "getConfirmedSignaturesForAddress2"]);

let pool: Endpoint[] | null = null;

function build(): Endpoint[] {
  const e: Omit<Endpoint, "inFlight" | "coolUntil" | "strikes" | "stamps">[] = [];
  const env = process.env;
  if (env.HELIUS_API_KEY) e.push({ name: "helius", url: `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`, headers: {}, max: 8, archive: true });
  if (env.ALCHEMY_RPC_URL) e.push({ name: "alchemy", url: env.ALCHEMY_RPC_URL, headers: {}, max: 20, archive: true });
  if (env.QUICKNODE_RPC_URL) e.push({ name: "quicknode", url: env.QUICKNODE_RPC_URL, headers: {}, max: 10, archive: true });
  if (env.ONFINALITY_API_KEY) e.push({ name: "onfinality", url: `https://solana.api.onfinality.io/rpc?apikey=${env.ONFINALITY_API_KEY}`, headers: {}, max: 4, archive: true });
  if (env.TATUM_API_KEY) e.push({ name: "tatum", url: "https://solana-mainnet.gateway.tatum.io", headers: { "x-api-key": env.TATUM_API_KEY }, max: 2, archive: true });
  // The server's main RPC, unless it's the rate-limited default or an IP-whitelisted one.
  const main = env.SOLANA_RPC_URL || "";
  if (main.startsWith("https://") && !/mainnet-beta\.solana\.com|corvus-labs|helius-rpc|quiknode|onfinality|alchemy|chainstack/.test(main) && !(main.includes("tatum") && env.TATUM_API_KEY)) {
    e.push({ name: "main", url: main, headers: env.SOLANA_RPC_KEY ? { "x-api-key": env.SOLANA_RPC_KEY } : {}, max: 4, archive: true });
  }
  for (const [i, u] of (env.SOLANA_RPC_POOL || "").split(",").map((s) => s.trim()).filter(Boolean).entries()) {
    e.push({ name: `extra${i}`, url: u, headers: {}, max: 6, archive: true });
  }
  // Chainstack's free plan has no archive: live reads only.
  if (env.CHAINSTACK_RPC_URL) e.push({ name: "chainstack", url: env.CHAINSTACK_RPC_URL, headers: {}, max: 15, archive: false });
  e.push({ name: "publicnode", url: "https://solana-rpc.publicnode.com", headers: {}, max: 5, archive: false });
  return e.map((x) => ({ ...x, inFlight: 0, coolUntil: 0, strikes: 0, stamps: [] }));
}

function endpoints(): Endpoint[] {
  if (!pool) pool = build();
  return pool;
}

let rr = 0;
const waiters: (() => void)[] = [];

function pick(archive: boolean, avoid: string | null): Endpoint | null {
  const list = endpoints();
  const now = Date.now();
  let fallback: Endpoint | null = null;
  for (let k = 0; k < list.length; k++) {
    const ep = list[(rr + k) % list.length];
    if ((archive && !ep.archive) || ep.coolUntil > now) continue;
    while (ep.stamps.length && now - ep.stamps[0] >= 1000) ep.stamps.shift();
    if (ep.stamps.length >= ep.max) continue;
    // Prefer a different endpoint than the one that just failed this call.
    if (ep.name === avoid) { fallback = fallback || ep; continue; }
    rr = (rr + k + 1) % list.length;
    return ep;
  }
  return fallback;
}

function release(ep: Endpoint) {
  ep.inFlight--;
  const w = waiters.shift();
  if (w) w();
}

async function acquire(archive: boolean, avoid: string | null, deadline: number): Promise<Endpoint | null> {
  for (;;) {
    const ep = pick(archive, avoid);
    if (ep) { ep.inFlight++; ep.stamps.push(Date.now()); return ep; }
    if (Date.now() > deadline) return null;
    // Wait for budget to free up, or a cooldown to end.
    await new Promise<void>((res) => {
      const t = setTimeout(res, 60);
      waiters.push(() => { clearTimeout(t); res(); });
    });
  }
}

function strike(ep: Endpoint) {
  ep.strikes = Math.min(ep.strikes + 1, 6);
  ep.coolUntil = Date.now() + Math.min(30_000, 500 * 2 ** (ep.strikes - 1));
}

/**
 * Send a raw JSON-RPC body (single or batch) through the pool. Returns the
 * provider's response text and status. Retries on another endpoint on 429/5xx.
 */
export async function rpcRaw(body: string, method?: string, timeoutMs = 20_000): Promise<{ status: number; text: string }> {
  const archive = !!method && HISTORY.has(method);
  let avoid: string | null = null;
  const deadline = Date.now() + timeoutMs;
  let last = { status: 503, text: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "No RPC available" } }) };
  for (let attempt = 0; attempt < 8; attempt++) {
    const ep = await acquire(archive, avoid, deadline);
    if (!ep) break;
    try {
      const r = await fetch(ep.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...ep.headers },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(Math.max(1000, Math.min(10_000, deadline - Date.now()))),
      });
      const text = await r.text();
      if (r.status === 429 || r.status >= 500 || /"code":\s*-32(029|005|429)/.test(text.slice(0, 300))) {
        strike(ep);
        avoid = ep.name;
        last = { status: r.status, text };
        continue;
      }
      ep.strikes = 0;
      return { status: r.status, text };
    } catch {
      strike(ep);
      avoid = ep.name;
    } finally {
      release(ep);
    }
  }
  return last;
}

/** One JSON-RPC call through the pool; resolves to `result`, throws on an RPC error. */
export async function rpcCall<T = unknown>(method: string, params: unknown[] = [], timeoutMs?: number): Promise<T> {
  const { text } = await rpcRaw(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), method, timeoutMs);
  const j = JSON.parse(text);
  if (j?.error) throw new Error(j.error.message || "RPC error");
  return j.result as T;
}

/** Endpoint names and live state, for a health check (no URLs or keys). */
export function rpcPoolStatus() {
  const now = Date.now();
  return endpoints().map((e) => ({ name: e.name, inFlight: e.inFlight, max: e.max, cooling: Math.max(0, e.coolUntil - now), archive: e.archive }));
}

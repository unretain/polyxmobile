// Last good upstream answer per key, held in this server process.
//
// Free APIs (CoinGecko) rate-limit and time out now and then. Letting Next bake
// a route at build time, or cache whatever came back, meant one bad minute could
// serve blanks. Here a fresh value is reused for `ttlMs`; after that we refetch,
// and if the refetch fails the last good value is served instead of nothing.

const store = new Map<string, { at: number; value: unknown }>();

export async function cachedUpstream<T>(
  key: string,
  ttlMs: number,
  load: () => Promise<T | null>
): Promise<T | null> {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  try {
    const value = await load();
    if (value !== null) {
      store.set(key, { at: Date.now(), value });
      return value;
    }
  } catch {}
  return (hit?.value as T | undefined) ?? null;
}

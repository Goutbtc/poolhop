// Server-side CoinGecko client. The API key is read from the environment
// (COINGECKO_API_KEY) by the server only — it is never sent to the browser
// and never committed. Without a key, every call returns a structured
// "waiting" result so panels degrade honestly instead of showing fake data.

export const COINGECKO_BASE = "https://pro-api.coingecko.com/api/v3";
export const NETWORK = "solana";

// Planned Solana onchain endpoints (verify tier per endpoint once the
// complimentary Analyst key arrives; degrade per panel if tier-blocked).
export const ENDPOINTS = Object.freeze({
  poolsMegafilter: () => `/onchain/pools/megafilter`,
  newPools: () => `/onchain/networks/${NETWORK}/new_pools`,
  trendingPools: () => `/onchain/networks/${NETWORK}/trending_pools`,
  topPools: () => `/onchain/networks/${NETWORK}/pools`,
  tokenPools: (address) => `/onchain/networks/${NETWORK}/tokens/${address}/pools`,
  tokenInfo: (address) => `/onchain/networks/${NETWORK}/tokens/${address}/info`,
  tokenData: (address) => `/onchain/networks/${NETWORK}/tokens/${address}`,
  liquidityEvents: (pool) => `/onchain/networks/${NETWORK}/pools/${pool}/liquidity_events`,
  poolOhlcv: (pool, timeframe = "hour") =>
    `/onchain/networks/${NETWORK}/pools/${pool}/ohlcv/${timeframe}`,
  holdersChart: (address, days = 7) =>
    `/onchain/networks/${NETWORK}/tokens/${address}/holders_chart?days=${days}`,
  categories: () => `/onchain/categories`,
  keyUsage: () => `/key`,
});

export class CoinGeckoClient {
  constructor({ apiKey = process.env.COINGECKO_API_KEY ?? null, fetchImpl = fetch, cacheMs = 60_000, timeoutMs = 15_000, maxCacheEntries = 500 } = {}) {
    this.apiKey = apiKey || null;
    this.fetchImpl = fetchImpl;
    this.cacheMs = cacheMs;
    this.cache = new Map();
    this.timeoutMs = timeoutMs;
    this.maxCacheEntries = maxCacheEntries;
    // Estimated credits spent by this client: 1 per real API call.
    // Cache hits are free and do not count.
    this.callsMade = 0;
  }

  get connected() {
    return Boolean(this.apiKey);
  }

  status() {
    return {
      connected: this.connected,
      state: this.connected ? "key-configured" : "waiting-for-key",
      message: this.connected
        ? "CoinGecko API key configured server-side."
        : "Live CoinGecko data connects when the API key arrives. No sample data is shown in the meantime.",
    };
  }

  // Returns { ok, status, data?, error?, asOf } — never throws for panel use.
  async get(pathname) {
    if (!this.connected) {
      return { ok: false, status: "waiting-for-key", asOf: null, error: this.status().message };
    }
    const hit = this.cache.get(pathname);
    if (hit && Date.now() - hit.at < this.cacheMs) return hit.result;
    this.callsMade += 1;
    let result;
    try {
      const res = await this.fetchImpl(`${COINGECKO_BASE}${pathname}`, {
        headers: { "x-cg-pro-api-key": this.apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        // Per-panel degradation: caller shows the reason, other panels stay live.
        result = {
          ok: false,
          status: res.status === 429 ? "rate-limited" : "upstream-error",
          httpStatus: res.status,
          asOf: null,
          error: `CoinGecko API returned HTTP ${res.status} for this panel.`,
        };
      } else {
        const data = await res.json();
        result = { ok: true, status: "live", data, asOf: new Date().toISOString() };
      }
    } catch (err) {
      result = { ok: false, status: "network-error", asOf: null, error: String(err?.message ?? err) };
    }
    // Cache failures too (negative cache, same TTL): a bad token address
    // retried in a loop must not cost fresh credits every time. With
    // cacheMs 0 (capture client) entries are never fresh, so captures
    // and fast scans still always hit the API.
    if (this.cacheMs > 0) {
      const now = Date.now();
      // Drop expired entries instead of retaining response bodies until
      // count-based eviction eventually reaches them.
      for (const [key, entry] of this.cache) {
        if (now - entry.at >= this.cacheMs) this.cache.delete(key);
      }
      this.cache.set(pathname, { at: now, result });
      // Bounded cache: arbitrary token lookups must not grow memory forever.
      while (this.cache.size > this.maxCacheEntries) {
        this.cache.delete(this.cache.keys().next().value);
      }
    }
    return result;
  }
}

// HTTP guardrails for the public server: security headers, per-IP rate
// limiting for routes that spend CoinGecko credits, and a tiny keyed
// payload cache for snapshot-derived views. Zero dependencies, in-memory
// only — a restart resets the buckets, which is fine for abuse damping
// (the credit budget itself is tracked separately in fast-scan state).

// One header set for every response (JSON, static, SVG, SSE).
// CSP notes, verified against the shipped page:
// - scripts: only /app.js and /lib/*.mjs modules, no inline script or
//   inline event handlers exist, so script-src stays 'self'.
// - styles: app.js renders inline style attributes (badge colours, bar
//   widths), so style-src needs 'unsafe-inline'.
// - images: share cards are blob: URLs drawn to canvas; favicon and the
//   embedded font are data: URIs.
// - connect: fetch + EventSource are same-origin only.
export const SECURITY_HEADERS = Object.freeze({
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
});

// Client IP for rate limiting. Behind Railway's edge the socket address
// is the proxy, so every visitor would share one bucket; the first
// X-Forwarded-For entry is the original client. It can be spoofed by a
// direct caller, which is why the server also keeps a generous global
// bucket as a credit backstop — this is abuse damping, not auth.
export function clientIp(req) {
  const forwarded = req?.headers?.["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  if (first && /^[0-9a-fA-F:.]{3,45}$/.test(first)) return first;
  return req?.socket?.remoteAddress ?? "unknown";
}

// Token bucket per key: `limit` burst, refilling evenly over windowMs.
// check(key) consumes one token when allowed. retryAfterSeconds tells
// the client when one token will be available again.
export function createRateLimiter({ limit = 30, windowMs = 60_000, maxKeys = 10_000, now = Date.now } = {}) {
  const buckets = new Map();
  const refillPerMs = limit / windowMs;
  return {
    check(key) {
      const t = now();
      let bucket = buckets.get(key);
      if (!bucket) {
        // Bound memory: drop the oldest bucket rather than grow forever
        // under spoofed-IP churn.
        if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
        bucket = { tokens: limit, at: t };
        buckets.set(key, bucket);
      }
      bucket.tokens = Math.min(limit, bucket.tokens + (t - bucket.at) * refillPerMs);
      bucket.at = t;
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return { ok: true, retryAfterSeconds: 0 };
      }
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerMs / 1000)) };
    },
    get size() {
      return buckets.size;
    },
  };
}

// Keyed single-entry payload cache: rebuilds only when the key changes.
// Used for feed/boards maths keyed by snapshot signature + fast-scan
// timestamp, so a new capture or scan invalidates immediately while
// repeat polls between captures reuse the computed views.
export function createPayloadCache() {
  let entry = { key: null, value: null };
  return {
    get(key, build) {
      if (entry.key !== key) entry = { key, value: build() };
      return entry.value;
    },
  };
}

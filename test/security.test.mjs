// Regression tests for the 2026-12-13 security-audit fixes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SECURITY_HEADERS, clientIp, createRateLimiter, createPayloadCache } from "../src/lib/httpguard.mjs";
import { CoinGeckoClient } from "../src/lib/coingecko.mjs";
import { SseHub } from "../src/lib/sse.mjs";
import { appendSnapshot, readLatestSnapshot } from "../src/lib/snapshot.mjs";
import { fixtureSnapshot, fixturePool } from "./fixtures/snapshots.mjs";

test("rate limiter allows burst, then 429s with retry-after, then refills", () => {
  let t = 1_000_000;
  const limiter = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => t });
  assert.equal(limiter.check("1.2.3.4").ok, true);
  assert.equal(limiter.check("1.2.3.4").ok, true);
  assert.equal(limiter.check("1.2.3.4").ok, true);
  const denied = limiter.check("1.2.3.4");
  assert.equal(denied.ok, false);
  assert.ok(denied.retryAfterSeconds >= 1 && denied.retryAfterSeconds <= 20);
  // A different IP has its own bucket (shared-NAT judges unaffected).
  assert.equal(limiter.check("5.6.7.8").ok, true);
  // After the window, tokens have refilled.
  t += 60_000;
  assert.equal(limiter.check("1.2.3.4").ok, true);
});

test("rate limiter memory is bounded under key churn", () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, maxKeys: 5 });
  for (let i = 0; i < 50; i++) limiter.check(`10.0.0.${i}`);
  assert.ok(limiter.size <= 5);
});

test("clientIp prefers first X-Forwarded-For entry, falls back to socket", () => {
  assert.equal(clientIp({ headers: { "x-forwarded-for": "1.2.3.4, 10.0.0.1" }, socket: { remoteAddress: "10.0.0.1" } }), "1.2.3.4");
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: "10.0.0.1" } }), "10.0.0.1");
  assert.equal(clientIp({ headers: { "x-forwarded-for": "not an ip!!" }, socket: { remoteAddress: "10.0.0.1" } }), "10.0.0.1");
  assert.equal(clientIp({}), "unknown");
});

test("security headers cover CSP, framing, sniffing, referrer", () => {
  const csp = SECURITY_HEADERS["content-security-policy"];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  assert.match(csp, /img-src 'self' blob: data:/); // share-card blob images
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(SECURITY_HEADERS["x-frame-options"], "DENY");
  assert.equal(SECURITY_HEADERS["x-content-type-options"], "nosniff");
  assert.equal(SECURITY_HEADERS["referrer-policy"], "no-referrer");
});

test("payload cache rebuilds only when the key changes", () => {
  const cache = createPayloadCache();
  let builds = 0;
  const build = () => ({ n: ++builds });
  assert.equal(cache.get("snap1|scan1|0", build).n, 1);
  assert.equal(cache.get("snap1|scan1|0", build).n, 1); // repeat poll: reused
  assert.equal(cache.get("snap2|scan1|0", build).n, 2); // new capture invalidates
  assert.equal(cache.get("snap2|scan2|3", build).n, 3); // fast scan invalidates
});

test("failed CoinGecko lookups are negative-cached, capture client is not", async () => {
  let calls = 0;
  const failing = async () => { calls += 1; return { ok: false, status: 404, json: async () => ({}) }; };
  const client = new CoinGeckoClient({ apiKey: "test", cacheMs: 60_000, fetchImpl: failing });
  const first = await client.get("/bad/address");
  const second = await client.get("/bad/address");
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.equal(calls, 1); // repeat cost no fresh credit
  assert.equal(client.callsMade, 1);

  // cacheMs 0 (captures/fast scans) must always hit the API.
  calls = 0;
  const captureClient = new CoinGeckoClient({ apiKey: "test", cacheMs: 0, fetchImpl: failing });
  await captureClient.get("/x");
  await captureClient.get("/x");
  assert.equal(calls, 2);
});

test("SSE hub caps per IP and frees the slot on remove", () => {
  const hub = new SseHub({ maxClients: 200, maxPerIp: 2, heartbeatMs: 60_000 });
  const fake = () => ({ write() {} });
  const a = fake(), b = fake(), c = fake(), d = fake();
  assert.equal(hub.add(a, "1.1.1.1"), true);
  assert.equal(hub.add(b, "1.1.1.1"), true);
  assert.equal(hub.add(c, "1.1.1.1"), false); // third from same IP refused
  assert.equal(hub.canAdd("1.1.1.1"), false);
  assert.equal(hub.add(d, "2.2.2.2"), true); // other visitors unaffected
  hub.remove(a);
  assert.equal(hub.canAdd("1.1.1.1"), true); // slot freed
  for (const res of [b, d]) hub.remove(res);
});

test("atomic snapshot write leaves no temp file and refuses overwrite", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "poolhop-atomic-"));
  const snap = fixtureSnapshot({ pools: [fixturePool()] });
  const file = await appendSnapshot(dir, snap);
  assert.ok(file.endsWith(".json"));
  assert.deepEqual(await readdir(dir), [path.basename(file)]); // no .tmp left
  await assert.rejects(() => appendSnapshot(dir, snap), /EEXIST/);
  assert.deepEqual(await readdir(dir), [path.basename(file)]); // still clean
  const latest = await readLatestSnapshot(dir);
  assert.equal(latest.capturedAt, snap.capturedAt);
});

test("DEX CSV export uses the shared formula-guarded toCsv", async () => {
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const dexSection = app.slice(app.indexOf("[data-csv='dex']"));
  assert.match(dexSection, /const csv = toCsv\(rows\);/);
  assert.doesNotMatch(dexSection, /rows\.map\(\(r\) => r\.map/); // old unguarded builder gone
});

test("server wires headers, credit guard, feed cache and error boundary", async () => {
  const server = await readFile(new URL("../server/index.mjs", import.meta.url), "utf8");
  assert.match(server, /\.\.\.SECURITY_HEADERS/);
  assert.ok((server.match(/guardCreditRoute\(req, res\)/g) ?? []).length >= 3); // trail, ohlcv, proxy
  assert.match(server, /derivedViews\(snapshots\)/);
  assert.match(server, /handleRequest\(req, res\)\.catch/);
  assert.match(server, /status: "internal-error"/);
  assert.doesNotMatch(server, /err\.stack/); // no stack traces to clients
});

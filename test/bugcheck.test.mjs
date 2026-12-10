// Regression tests from the 2026-12-10 hard bug check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CoinGeckoClient } from "../src/lib/coingecko.mjs";
import { fetchSnapshotData } from "../src/lib/capture.mjs";
import { validateSnapshot, readLatestSnapshot } from "../src/lib/snapshot.mjs";
import { detectMigrations } from "../src/lib/detector.mjs";
import { ohlcvFromApi } from "../src/lib/ohlcv.mjs";
import { liquidityDigest, dexFlow } from "../src/lib/insights.mjs";

const snap = (capturedAt, pools, liquidityEvents = []) => ({
  schemaVersion: 1, capturedAt, network: "solana", cohort: "x",
  source: "coingecko-api", pools, liquidityEvents,
});
const pool = (address, dex, tokenAddress, reserveUsd, extra = {}) => ({
  address, dex, tokenAddress, tokenSymbol: "TOK", reserveUsd, ...extra,
});

test("empty-pools snapshot is invalid (capture must not poison the store)", () => {
  assert.equal(validateSnapshot(snap("2026-12-10T00:00:00Z", [])).ok, false);
});

test("readLatestSnapshot skips a corrupt newest file", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "poolhop-"));
  const good = snap("2026-12-10T00:00:00Z", [pool("A", "raydium", "T", 100)]);
  await writeFile(path.join(dir, "2026-12-10T00-00-00-000Z__x.json"), JSON.stringify(good));
  await writeFile(path.join(dir, "2026-12-10T01-00-00-000Z__x.json"), "{corrupt");
  const latest = await readLatestSnapshot(dir);
  assert.equal(latest.capturedAt, "2026-12-10T00:00:00Z");
});

test("liquidity event repeated across captures fires once", () => {
  const le = { poolAddress: "P1", tokenAddress: "T", kind: "add", amountUsd: 50000, at: "2026-12-10T00:05:00Z", txHash: "abc" };
  const prev = snap("2026-12-10T00:00:00Z", [pool("P1", "pumpswap", "T", 100000)], [le]);
  const curr = snap("2026-12-10T00:15:00Z", [pool("P1", "pumpswap", "T", 150000)], [le, le]);
  const events = detectMigrations(prev, curr);
  assert.equal(events.filter((e) => e.kind === "large-liquidity-add").length, 0);
  const fresh = detectMigrations(snap("2026-12-10T00:00:00Z", [pool("P1", "pumpswap", "T", 100000)]), curr);
  assert.equal(fresh.filter((e) => e.kind === "large-liquidity-add").length, 1);
});

test("new-pool fromDex is the primary prior DEX, flow does not double-count", () => {
  const prev = snap("2026-12-10T00:00:00Z", [
    pool("P1", "pump-fun", "T", 90000), pool("P2", "raydium", "T", 10000),
  ]);
  const curr = snap("2026-12-10T00:15:00Z", [
    pool("P1", "pump-fun", "T", 90000), pool("P2", "raydium", "T", 10000),
    pool("P3", "meteora", "T", 50000),
  ]);
  const events = detectMigrations(prev, curr);
  assert.equal(events.length, 1);
  assert.equal(events[0].fromDex, "pump-fun");
  const flow = dexFlow(events);
  assert.equal(flow.edges.length, 1);
  assert.equal(flow.edges[0].reserveUsd, 50000);
});

test("capture stops liquidity attempts on 429 and counts calls", async () => {
  let calls = 0;
  const body = { data: Array.from({ length: 20 }, (_, i) => ({
    id: `solana_P${i}`,
    attributes: { address: `P${i}`, name: "TOK / SOL", reserve_in_usd: String(100000 - i) },
    relationships: { dex: { data: { id: "orca" } }, base_token: { data: { id: "solana_T" } } },
  })) };
  const client = {
    connected: true,
    async get(pathname) {
      calls += 1;
      if (pathname.includes("liquidity_events")) {
        return { ok: false, status: "rate-limited", httpStatus: 429, error: "HTTP 429" };
      }
      return { ok: true, status: "live", data: body };
    },
  };
  const out = await fetchSnapshotData(client, { pages: 1, liqPools: 12, warn: () => {} });
  assert.equal(out.apiCalls, 4); // 3 cohorts x1 page + 1 liquidity attempt, then stop
  assert.equal(calls, 4);
});

test("client cache is bounded and fetch has a timeout signal", async () => {
  let sawSignal = false;
  const client = new CoinGeckoClient({
    apiKey: "test", cacheMs: 60000, maxCacheEntries: 3,
    fetchImpl: async (url, opts) => {
      sawSignal = Boolean(opts.signal);
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  for (let i = 0; i < 10; i++) await client.get(`/x/${i}`);
  assert.equal(sawSignal, true);
  assert.ok(client.cache.size <= 3);
});

test("ohlcv drops corrupt rows and dedupes timestamps", () => {
  const { candles } = ohlcvFromApi({ data: { attributes: { ohlcv_list: [
    [100, 1, 2, 0.5, 1.5, 10],
    [100, 1, 2, 0.5, 1.6, 11],
    [200, 1, 0.5, 2, 1, 10], // high < low
    [300, -1, 2, 0.5, 1, 10], // negative price
    [400, 1, 2, 0.5, 1.2, -5], // negative volume -> null
  ] } } });
  assert.equal(candles.length, 2);
  assert.equal(candles[0].c, 1.6);
  assert.equal(candles[1].v, null);
});

test("digest does not count future-dated pools as created in last 24h", () => {
  const s = snap("2026-12-10T12:00:00Z", [
    pool("P1", "raydium", "T", 1000, { createdAt: "2026-12-11T12:00:00Z" }),
    pool("P2", "raydium", "U", 1000, { createdAt: "2026-12-10T11:00:00Z" }),
  ]);
  assert.equal(liquidityDigest([s], []).newPools24h, 1);
});

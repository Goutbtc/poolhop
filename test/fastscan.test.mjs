import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  detectFastEvents, mergeEvents, moveKey, guardrailMode, effectiveFastMinutes,
  decideCaptureAction, fetchFastScan, loadFastState, saveFastState,
  liveUpdatesEnabled, resolveFastScanDir, FAST_SCAN_CREDITS,
} from "../src/lib/fastscan.mjs";
import { SseHub } from "../src/lib/sse.mjs";
import { pollDelayMs, sseReconnectDelayMs, FALLBACK_POLL_INTERVAL_MS } from "../src/lib/live.mjs";

const pool = (address, dex, tokenAddress, reserveUsd, extra = {}) => ({
  address, dex, tokenAddress, tokenSymbol: "TOK", reserveUsd, ...extra,
});
const baseline = {
  capturedAt: "2026-12-10T12:00:00Z",
  pools: [pool("poolA", "pump-fun", "token1", 50_000)],
  liquidityEvents: [],
};

test("fast scan detects a new pool for a known token, labelled quick scan", () => {
  const events = detectFastEvents({
    baseline,
    scanPools: [pool("poolB", "raydium", "token1", 20_000)],
    scannedAt: "2026-12-10T12:02:00Z",
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "new-pool-for-known-token");
  assert.equal(events[0].source, "fast-scan");
  assert.equal(events[0].fromDex, "pump-fun");
  assert.equal(events[0].toDex, "raydium");
});

test("fast scan detects a graduation flip", () => {
  const events = detectFastEvents({
    baseline: { ...baseline, pools: [pool("poolA", "pump-fun", "token1", 50_000, { launchpad: { completed: false, migratedPoolAddress: null } })] },
    scanPools: [
      pool("poolA", "pump-fun", "token1", 5_000, { launchpad: { completed: true, migratedPoolAddress: "poolB" } }),
      pool("poolB", "pumpswap", "token1", 45_000),
    ],
    scannedAt: "2026-12-10T12:02:00Z",
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "launchpad-graduation");
  assert.equal(events[0].toDex, "pumpswap");
});

test("dedupe: same move never fires twice, full record wins the merge", () => {
  const scanPools = [pool("poolB", "raydium", "token1", 20_000)];
  const first = detectFastEvents({ baseline, scanPools, scannedAt: "2026-12-10T12:02:00Z" });
  assert.equal(first.length, 1);
  // Second scan, same pool, known key + prior sighting: no refire.
  const second = detectFastEvents({
    baseline,
    priorFastPools: scanPools,
    scanPools,
    knownMoveKeys: new Set(first.map(moveKey)),
    scannedAt: "2026-12-10T12:04:00Z",
  });
  assert.equal(second.length, 0);
  // Full snapshot later detects the same move: merge drops the fast copy.
  const fullEvent = { ...first[0], source: undefined, detectedAt: "2026-12-10T12:15:00Z" };
  const merged = mergeEvents([fullEvent], first);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].detectedAt, "2026-12-10T12:15:00Z");
  // Before the full record catches up, the fast event shows.
  assert.equal(mergeEvents([], first).length, 1);
});

test("fast scan: no baseline or empty scan means no events, no crash", () => {
  assert.deepEqual(detectFastEvents({ baseline: null, scanPools: [pool("p", "orca", "t", 1)], scannedAt: "2026-12-10T12:02:00Z" }), []);
  assert.deepEqual(detectFastEvents({ baseline, scanPools: [], scannedAt: "2026-12-10T12:02:00Z" }), []);
  assert.deepEqual(detectFastEvents({ baseline, scanPools: null, scannedAt: "2026-12-10T12:02:00Z" }), []);
});

test("fast scan thresholds still apply (shell pools do not fire)", () => {
  const events = detectFastEvents({
    baseline,
    scanPools: [pool("poolTiny", "raydium", "token1", 500)],
    scannedAt: "2026-12-10T12:02:00Z",
  });
  assert.equal(events.length, 0);
});

test("fetchFastScan: 4 calls, 429 surfaces with status and spent calls", async () => {
  let calls = 0;
  const okClient = {
    connected: true,
    get: async () => { calls += 1; return { ok: true, data: { data: [] } }; },
  };
  const { pools, apiCalls } = await fetchFastScan(okClient);
  assert.equal(apiCalls, FAST_SCAN_CREDITS);
  assert.equal(calls, 4);
  assert.deepEqual(pools, []);

  let n = 0;
  const limitedClient = {
    connected: true,
    get: async () => {
      n += 1;
      return n < 3 ? { ok: true, data: { data: [] } }
        : { ok: false, status: "rate-limited", error: "CoinGecko API returned HTTP 429 for this panel." };
    },
  };
  await assert.rejects(fetchFastScan(limitedClient), (err) => {
    assert.equal(err.status, "rate-limited");
    assert.equal(err.apiCalls, 3);
    return true;
  });
});

test("guardrail: normal -> slow at 70% -> off at 85%", () => {
  assert.equal(guardrailMode({ creditsUsed: 0 }).mode, "normal");
  assert.equal(guardrailMode({ creditsUsed: 349_999 }).mode, "normal");
  assert.equal(guardrailMode({ creditsUsed: 350_000 }).mode, "slow");
  assert.equal(guardrailMode({ creditsUsed: 424_999 }).mode, "slow");
  assert.equal(guardrailMode({ creditsUsed: 425_000 }).mode, "off");
  assert.equal(effectiveFastMinutes({ configuredMinutes: 2, mode: "normal" }), 2);
  assert.equal(effectiveFastMinutes({ configuredMinutes: 2, mode: "slow" }), 5);
  assert.equal(effectiveFastMinutes({ configuredMinutes: 2, mode: "off" }), 0);
});

test("scheduler: full wins, overlap never runs, pause and restart respected", () => {
  const now = Date.parse("2026-12-10T12:15:00Z");
  const base = {
    nowMs: now, running: false, pausedUntilMs: 0,
    lastFullAtMs: Date.parse("2026-12-10T12:00:00Z"), fullIntervalMinutes: 15,
    lastFastAtMs: Date.parse("2026-12-10T12:13:00Z"), fastIntervalMinutes: 2,
  };
  assert.equal(decideCaptureAction(base), "full"); // both due: full wins
  assert.equal(decideCaptureAction({ ...base, running: true }), "none");
  assert.equal(decideCaptureAction({ ...base, pausedUntilMs: now + 60_000 }), "none");
  // Restart 1 minute after a fast scan: not due again yet.
  assert.equal(decideCaptureAction({
    ...base,
    lastFullAtMs: Date.parse("2026-12-10T12:14:00Z"),
    lastFastAtMs: Date.parse("2026-12-10T12:14:00Z"),
  }), "none");
  // Fast due between full captures.
  assert.equal(decideCaptureAction({
    ...base, lastFullAtMs: Date.parse("2026-12-10T12:10:00Z"),
  }), "fast");
  // Guardrail off / flag off: fast interval 0 never fires.
  assert.equal(decideCaptureAction({
    ...base, lastFullAtMs: Date.parse("2026-12-10T12:10:00Z"), fastIntervalMinutes: 0,
  }), "none");
  // First boot, nothing captured: full first.
  assert.equal(decideCaptureAction({ ...base, lastFullAtMs: null, lastFastAtMs: null }), "full");
});

test("fast state: round-trip, corrupt file reads as empty", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "poolhop-fast-"));
  const state = {
    lastScanAt: "2026-12-10T12:02:00Z",
    seenPools: [pool("poolB", "raydium", "token1", 20_000)],
    events: [{ kind: "new-pool-for-known-token", tokenAddress: "token1", detectedAt: "2026-12-10T12:02:00Z", evidence: [{ poolAddress: "poolB" }] }],
    creditsUsed: 123,
  };
  await saveFastState(dir, state);
  const loaded = await loadFastState(dir);
  assert.equal(loaded.lastScanAt, state.lastScanAt);
  assert.equal(loaded.creditsUsed, 123);
  assert.equal(loaded.events.length, 1);

  await writeFile(path.join(dir, "state.json"), "{corrupt");
  const recovered = await loadFastState(dir);
  assert.equal(recovered.lastScanAt, null);
  assert.deepEqual(recovered.events, []);
});

test("feature flag and fast-scan dir resolution", () => {
  assert.equal(liveUpdatesEnabled({}), true);
  assert.equal(liveUpdatesEnabled({ POOLHOP_LIVE_UPDATES: "0" }), false);
  assert.equal(liveUpdatesEnabled({ POOLHOP_LIVE_UPDATES: "off" }), false);
  assert.equal(liveUpdatesEnabled({ POOLHOP_LIVE_UPDATES: "1" }), true);
  assert.equal(
    resolveFastScanDir("/data/snapshots", {}),
    path.join("/data", "fastscan")
  );
});

test("SSE hub: broadcast, dead-client cleanup, capacity, heartbeat stop", async () => {
  const hub = new SseHub({ maxClients: 2, heartbeatMs: 10 });
  const frames = [];
  const good = { write: (f) => frames.push(f) };
  const dead = { write: () => { throw new Error("gone"); } };
  assert.equal(hub.add(good), true);
  assert.equal(hub.add(dead), true);
  assert.equal(hub.add({ write: () => {} }), false); // at capacity
  hub.broadcast("update", { reason: "fast-scan" });
  assert.equal(frames.length, 1);
  assert.match(frames[0], /event: update/);
  assert.equal(hub.size, 1); // dead client dropped
  await new Promise((r) => setTimeout(r, 35));
  assert.ok(frames.some((f) => f.includes("heartbeat")));
  hub.remove(good);
  assert.equal(hub.size, 0);
  assert.equal(hub.timer, null); // no leaked interval
});

test("browser cadence: SSE fallback poll and reconnect backoff", () => {
  assert.equal(pollDelayMs(0, { sseConnected: true }), FALLBACK_POLL_INTERVAL_MS);
  assert.equal(pollDelayMs(0), 60_000);
  assert.equal(pollDelayMs(3, { sseConnected: true }), 240_000);
  assert.equal(sseReconnectDelayMs(1), 1_000);
  assert.equal(sseReconnectDelayMs(2), 2_000);
  assert.equal(sseReconnectDelayMs(20), 60_000);
});

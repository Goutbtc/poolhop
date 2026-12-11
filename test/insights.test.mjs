import { test } from "node:test";
import assert from "node:assert/strict";
import { liquidityDigest, dexFlow, fragmentationBoard, graduationWatch, marketBoard } from "../src/lib/insights.mjs";

const pool = (address, dex, token, reserve, extra = {}) => ({
  address, dex, tokenAddress: token, tokenSymbol: token,
  reserveUsd: reserve, volume24hUsd: 1000, fdvUsd: null,
  createdAt: "2026-12-01T00:00:00Z", txns24h: 50, launchpad: null, ...extra,
});
const snap = (pools, at = "2026-12-10T12:00:00Z") => ({
  schemaVersion: 1, capturedAt: at, network: "solana",
  cohort: "solana-top+trending+new", source: "coingecko-api",
  pools, liquidityEvents: [],
});

test("digest computes from snapshot, baseline labelled", () => {
  const d = liquidityDigest([snap([pool("P1", "raydium", "AAA", 100000), pool("P2", "pump-fun", "BBB", 5000)])], []);
  assert.equal(d.status, "live");
  assert.equal(d.baselineOnly, true);
  assert.equal(d.trackedReserveUsd, 105000);
  assert.equal(d.dexCount, 2);
  assert.equal(d.eventsDetected, 0);
  assert.equal(d.biggestMove, null);
});

test("digest counts today's moves on the WAT day only", () => {
  const events = [
    { kind: "new-pool-for-known-token", tokenSymbol: "AAA", tokenAddress: "T1", fromDex: "pump-fun", toDex: "pumpswap", reserveUsd: 20000, detectedAt: "2026-12-10T08:00:00Z" },
    { kind: "large-liquidity-add", tokenSymbol: "BBB", tokenAddress: "T2", fromDex: null, toDex: "raydium", amountUsd: 90000, detectedAt: "2026-12-09T08:00:00Z" },
  ];
  const d = liquidityDigest([snap([pool("P1", "raydium", "AAA", 100000)])], events);
  assert.equal(d.eventsDetected, 2);
  assert.equal(d.eventsToday, 1);
  assert.equal(d.biggestMoveToday.tokenSymbol, "AAA");
  assert.equal(d.biggestMove.tokenSymbol, "BBB");
});

test("digest with no snapshots waits honestly", () => {
  assert.equal(liquidityDigest([], []).status, "waiting-for-live-data");
});

test("dexFlow only routes events with both sides", () => {
  const flow = dexFlow([
    { kind: "new-pool-for-known-token", fromDex: "pump-fun", toDex: "pumpswap", reserveUsd: 20000 },
    { kind: "large-liquidity-add", fromDex: null, toDex: "raydium", amountUsd: 30000 },
  ]);
  assert.equal(flow.routedEvents, 1);
  assert.equal(flow.singleSidedEvents, 1);
  assert.equal(flow.sameDexEvents, 0);
  assert.deepEqual(flow.edges, [{ from: "pump-fun", to: "pumpswap", events: 1, reserveUsd: 20000, knownReserveEvents: 1, suspiciousEvents: 0 }]);
});

test("dexFlow counts extra pools on the same DEX separately, never as routes", () => {
  const flow = dexFlow([
    { kind: "new-pool-for-known-token", fromDex: "pumpswap", toDex: "pumpswap", reserveUsd: 12449 },
  ]);
  assert.equal(flow.routedEvents, 0);
  assert.equal(flow.sameDexEvents, 1);
  assert.equal(flow.singleSidedEvents, 0);
  assert.deepEqual(flow.edges, []);
});

test("fragmentation board ranks split tokens above dust", () => {
  const board = fragmentationBoard([snap([
    pool("P1", "raydium", "AAA", 40000), pool("P2", "orca", "AAA", 35000), pool("P3", "meteora", "AAA", 25000),
    pool("P4", "raydium", "BBB", 100), pool("P5", "orca", "BBB", 100),
  ])]);
  assert.equal(board.tokens.length, 1);
  assert.equal(board.tokens[0].tokenSymbol, "AAA");
  assert.ok(board.tokens[0].effectivePools > 2.5);
});

test("graduation watch lists launchpad pools by reserve", () => {
  const watch = graduationWatch([snap([
    pool("P1", "pump-fun", "AAA", 8000), pool("P2", "raydium", "BBB", 999999), pool("P3", "pump-fun", "CCC", 20000),
  ])]);
  assert.equal(watch.totalLaunchpadPools, 2);
  assert.equal(watch.pools[0].tokenSymbol, "CCC");
  assert.ok(watch.pools[0].ageHours > 0);
});

test("market board carries cohort tags and real totals", () => {
  const board = marketBoard([snap([
    pool("P1", "raydium", "AAA", 100000, { sourceCohorts: ["top", "trending"], priceUsd: 0.5, priceChangePct: { h24: 12 } }),
    pool("P2", "pump-fun", "BBB", 5000, { sourceCohorts: ["new"] }),
  ])]);
  assert.equal(board.status, "live");
  assert.equal(board.poolCount, 2);
  assert.equal(board.volume24hUsd, 2000);
  assert.equal(board.txns24h, 100);
  assert.deepEqual(board.pools[0].cohorts, ["top", "trending"]);
  assert.equal(board.pools[0].priceChangePct.h24, 12);
  assert.equal(board.pools[1].priceUsd, null);
});

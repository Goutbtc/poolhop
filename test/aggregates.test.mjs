import { test } from "node:test";
import assert from "node:assert/strict";
import { dexShareBoard, zombieLiquidity, classifyPool, ZOMBIE_THRESHOLDS } from "../src/lib/aggregates.mjs";
import { fixtureSnapshot, fixturePool } from "./fixtures/snapshots.mjs";

// All figures below are synthetic test fixtures, never rendered in the UI.

test("no snapshots => waiting status and null shares, never invented zeros", () => {
  const board = dexShareBoard([]);
  assert.equal(board.status, "waiting-for-live-data");
  assert.equal(board.totalReserveUsd, null);
  assert.deepEqual(board.dexes, []);
  const zombie = zombieLiquidity([]);
  assert.equal(zombie.status, "waiting-for-live-data");
  assert.equal(zombie.zombieShare, null);
});

test("dex shares sum to 1 over known reserve; unknown reserve excluded and counted", () => {
  const snap = fixtureSnapshot({
    pools: [
      fixturePool({ address: "P1", dex: "raydium", reserveUsd: 75_000 }),
      fixturePool({ address: "P2", dex: "meteora", reserveUsd: 25_000 }),
      fixturePool({ address: "P3", dex: "orca", reserveUsd: null }),
    ],
  });
  const board = dexShareBoard([snap]);
  assert.equal(board.status, "live");
  assert.equal(board.totalReserveUsd, 100_000);
  assert.equal(board.unknownReservePools, 1);
  const ray = board.dexes.find((d) => d.dex === "raydium");
  assert.equal(ray.share, 0.75);
  const orca = board.dexes.find((d) => d.dex === "orca");
  assert.equal(orca.share, null);
  assert.equal(orca.reserveUsd, null);
  const sum = board.dexes.reduce((a, d) => a + (d.share ?? 0), 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
});

test("duplicate pool addresses in one snapshot are counted once", () => {
  const snap = fixtureSnapshot({
    pools: [fixturePool({ address: "P1" }), fixturePool({ address: "P1" })],
  });
  assert.equal(dexShareBoard([snap]).totalReserveUsd, 50_000);
});

test("24h/7d changes use dated baselines and flag partial windows", () => {
  const old = fixtureSnapshot({
    capturedAt: "2026-12-02T10:00:00.000Z",
    pools: [
      fixturePool({ address: "P1", dex: "raydium", reserveUsd: 50_000 }),
      fixturePool({ address: "P2", dex: "meteora", reserveUsd: 50_000 }),
    ],
  });
  const curr = fixtureSnapshot({
    capturedAt: "2026-12-10T10:00:00.000Z",
    pools: [
      fixturePool({ address: "P1", dex: "raydium", reserveUsd: 75_000 }),
      fixturePool({ address: "P2", dex: "meteora", reserveUsd: 25_000 }),
    ],
  });
  const board = dexShareBoard([curr, old]); // order must not matter
  assert.equal(board.windows.d7.complete, true);
  assert.equal(board.windows.d7.baselineAt, old.capturedAt);
  // Only an 8-day-old baseline exists, so the 24h window is partial.
  assert.equal(board.windows.h24.complete, false);
  const ray = board.dexes.find((d) => d.dex === "raydium");
  assert.equal(ray.d7.reserveChangeUsd, 25_000);
  assert.equal(ray.d7.reserveChangePct, 50);
  assert.ok(Math.abs(ray.d7.shareChangePp - 25) < 1e-9);
});

test("migration wins/losses count detected events inside each window only", () => {
  const curr = fixtureSnapshot({
    capturedAt: "2026-12-10T10:00:00.000Z",
    pools: [fixturePool({ address: "P1", dex: "raydium" }), fixturePool({ address: "P2", dex: "meteora" })],
  });
  const events = [
    { kind: "new-pool-for-known-token", fromDex: "raydium", toDex: "meteora", detectedAt: "2026-12-10T09:00:00.000Z" },
    { kind: "launchpad-graduation", fromDex: "pump-fun", toDex: "raydium", detectedAt: "2026-12-05T09:00:00.000Z" },
    { kind: "new-pool-for-known-token", fromDex: "meteora", toDex: "raydium", detectedAt: "2026-11-20T09:00:00.000Z" },
  ];
  const board = dexShareBoard([curr], events);
  const ray = board.dexes.find((d) => d.dex === "raydium");
  const met = board.dexes.find((d) => d.dex === "meteora");
  assert.equal(met.h24.migrationWins, 1);
  assert.equal(ray.h24.migrationLosses, 1);
  assert.equal(ray.d7.migrationWins, 1); // graduation 5 days ago
  assert.equal(ray.d7.migrationLosses, 1); // the November event is outside 7d
  assert.equal(board.windows.h24.migrationEvents, 1);
  assert.equal(board.windows.d7.migrationEvents, 2);
});

test("extra pool on the same DEX is a win only, not also a loss", () => {
  const curr = fixtureSnapshot({
    capturedAt: "2026-12-10T10:00:00.000Z",
    pools: [fixturePool({ address: "P1", dex: "pumpswap" })],
  });
  const board = dexShareBoard([curr], [
    { kind: "new-pool-for-known-token", fromDex: "pumpswap", toDex: "pumpswap", detectedAt: "2026-12-10T09:00:00.000Z" },
  ]);
  const swap = board.dexes.find((d) => d.dex === "pumpswap");
  assert.equal(swap.h24.migrationWins, 1);
  assert.equal(swap.h24.migrationLosses, 0);
});

test("zombie classification needs both near-zero volume and txns", () => {
  const at = "2026-12-10T10:00:00.000Z";
  const base = { createdAt: "2026-12-01T10:00:00.000Z" };
  assert.equal(classifyPool(fixturePool({ ...base, volume24hUsd: 50, txns24h: 2 }), at), "zombie");
  assert.equal(classifyPool(fixturePool({ ...base, volume24hUsd: ZOMBIE_THRESHOLDS.maxVolume24hUsd, txns24h: ZOMBIE_THRESHOLDS.maxTxns24h }), at), "zombie");
  assert.equal(classifyPool(fixturePool({ ...base, volume24hUsd: 50, txns24h: 500 }), at), "active");
  assert.equal(classifyPool(fixturePool({ ...base, volume24hUsd: 50_000, txns24h: 2 }), at), "active");
  assert.equal(classifyPool(fixturePool({ ...base, volume24hUsd: null, txns24h: 2 }), at), "unclassified");
  assert.equal(classifyPool(fixturePool({ ...base, volume24hUsd: 50, txns24h: null }), at), "unclassified");
  assert.equal(classifyPool(fixturePool({ ...base, reserveUsd: null, volume24hUsd: 50, txns24h: 2 }), at), "unclassified");
  assert.equal(
    classifyPool(fixturePool({ createdAt: "2026-12-10T09:00:00.000Z", volume24hUsd: 0, txns24h: 0 }), at),
    "too-young"
  );
});

test("zombie share is over classified reserve; unclassified reported separately", () => {
  const snap = fixtureSnapshot({
    pools: [
      fixturePool({ address: "P1", dex: "raydium", reserveUsd: 30_000, volume24hUsd: 10, txns24h: 1 }),
      fixturePool({ address: "P2", dex: "raydium", reserveUsd: 70_000, volume24hUsd: 9_000, txns24h: 300 }),
      fixturePool({ address: "P3", dex: "meteora", reserveUsd: 1_000_000, volume24hUsd: null, txns24h: null }),
    ],
  });
  const z = zombieLiquidity([snap]);
  assert.equal(z.status, "live");
  assert.equal(z.zombieShare, 0.3); // 30k / (30k+70k); the 1M unclassified is excluded
  assert.equal(z.unclassifiedPools, 1);
  assert.equal(z.unclassifiedReserveUsd, 1_000_000);
  const met = z.byDex.find((d) => d.dex === "meteora");
  assert.equal(met.zombieShare, null);
  assert.equal(met.unclassifiedReserveUsd, 1_000_000);
});

test("snapshot with no classified pools => insufficient-data, null share", () => {
  const snap = fixtureSnapshot({
    pools: [fixturePool({ volume24hUsd: null, txns24h: null })],
  });
  const z = zombieLiquidity([snap]);
  assert.equal(z.status, "insufficient-data");
  assert.equal(z.zombieShare, null);
});

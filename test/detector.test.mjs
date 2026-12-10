import { test } from "node:test";
import assert from "node:assert/strict";
import { detectMigrations, DETECTOR_THRESHOLDS } from "../src/lib/detector.mjs";
import { fixtureSnapshot, fixturePool } from "./fixtures/snapshots.mjs";

test("launchpad graduation fires when completion flips and destination appears", () => {
  const prev = fixtureSnapshot({ pools: [fixturePool({ dex: "pump-fun", launchpad: { completed: false, migratedPoolAddress: null } })] });
  const curr = fixtureSnapshot({
    capturedAt: "2026-12-10T10:30:00.000Z",
    pools: [
      fixturePool({ dex: "pump-fun", launchpad: { completed: true, migratedPoolAddress: "FixturePool22222222222222222222222222222222" } }),
      fixturePool({ address: "FixturePool22222222222222222222222222222222", dex: "raydium" }),
    ],
  });
  const events = detectMigrations(prev, curr);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "launchpad-graduation");
  assert.equal(events[0].label, "detected");
  assert.equal(events[0].toDex, "raydium");
  assert.equal(events[0].evidence.length, 2);
});

test("new pool for known token fires above thresholds", () => {
  const prev = fixtureSnapshot({ pools: [fixturePool({ reserveUsd: 100_000 })] });
  const curr = fixtureSnapshot({
    pools: [fixturePool({ reserveUsd: 100_000 }), fixturePool({ address: "FixturePool33333333333333333333333333333333", dex: "meteora", reserveUsd: 20_000 })],
  });
  const events = detectMigrations(prev, curr);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "new-pool-for-known-token");
  assert.equal(events[0].toDex, "meteora");
});

test("shell pool below reserve threshold does not fire (precision over recall)", () => {
  const prev = fixtureSnapshot({ pools: [fixturePool({ reserveUsd: 100_000 })] });
  const curr = fixtureSnapshot({
    pools: [fixturePool({ reserveUsd: 100_000 }), fixturePool({ address: "FixturePool44444444444444444444444444444444", dex: "orca", reserveUsd: DETECTOR_THRESHOLDS.minNewPoolReserveUsd - 1 })],
  });
  assert.equal(detectMigrations(prev, curr).length, 0);
});

test("new pool for unknown token does not fire", () => {
  const prev = fixtureSnapshot({ pools: [fixturePool()] });
  const curr = fixtureSnapshot({
    pools: [fixturePool(), fixturePool({ address: "FixturePool55555555555555555555555555555555", tokenAddress: "OtherFixtureToken11111111111111111111111111", reserveUsd: 90_000 })],
  });
  assert.equal(detectMigrations(prev, curr).length, 0);
});

test("large liquidity remove fires with tx evidence; small event does not", () => {
  const curr = fixtureSnapshot({
    pools: [fixturePool()],
    liquidityEvents: [
      { poolAddress: "FixturePool11111111111111111111111111111111", tokenAddress: "FixtureToken1111111111111111111111111111111", kind: "remove", amountUsd: 40_000, at: "2026-12-10T10:20:00.000Z", txHash: "FixtureTx111" },
      { poolAddress: "FixturePool11111111111111111111111111111111", tokenAddress: "FixtureToken1111111111111111111111111111111", kind: "add", amountUsd: 100, at: "2026-12-10T10:21:00.000Z", txHash: null },
    ],
  });
  const events = detectMigrations(fixtureSnapshot({ pools: [fixturePool()] }), curr);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "large-liquidity-remove");
  assert.ok(events[0].evidence.some((e) => e.txHash === "FixtureTx111"));
});

test("no change between snapshots produces no events", () => {
  const snap = fixtureSnapshot({ pools: [fixturePool()] });
  assert.equal(detectMigrations(snap, fixtureSnapshot({ pools: [fixturePool()] })).length, 0);
});

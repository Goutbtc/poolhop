import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateSnapshot, appendSnapshot, readLatestSnapshot, readSnapshotHistory } from "../src/lib/snapshot.mjs";
import { fixtureSnapshot, fixturePool } from "./fixtures/snapshots.mjs";

test("valid fixture snapshot passes validation", () => {
  assert.equal(validateSnapshot(fixtureSnapshot({ pools: [fixturePool()] })).ok, true);
});

test("invalid snapshot is rejected with reasons", () => {
  const r = validateSnapshot({ schemaVersion: 2, network: "ethereum", pools: "nope" });
  assert.equal(r.ok, false);
  assert.ok(r.errors.length >= 3);
});

test("append-only store writes once and refuses overwrite", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "poolhop-snap-"));
  const snap = fixtureSnapshot({ pools: [fixturePool()] });
  const file = await appendSnapshot(dir, snap);
  assert.ok(file.endsWith(".json"));
  await assert.rejects(() => appendSnapshot(dir, snap), /EEXIST/);
  const latest = await readLatestSnapshot(dir);
  assert.equal(latest.capturedAt, snap.capturedAt);
});

test("history reader bounds retained snapshots but keeps count, baseline and old events", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "poolhop-hist-"));
  // 10 daily captures; a qualifying new pool appears on day 2 (outside
  // the retained window) and must still surface as a detected event.
  for (let day = 0; day < 10; day++) {
    const pools = [fixturePool()];
    if (day >= 1) {
      pools.push(fixturePool({
        address: "FixturePool22222222222222222222222222222222",
        dex: "orca",
        reserveUsd: 20_000,
      }));
    }
    await appendSnapshot(dir, fixtureSnapshot({
      capturedAt: new Date(Date.UTC(2026, 11, 1 + day, 10)).toISOString(),
      pools,
    }));
  }
  const history = await readSnapshotHistory(dir, { windowSize: 3 });
  assert.equal(history.totalCount, 10);
  assert.equal(history.window.length, 3);
  assert.equal(history.latest.capturedAt, "2026-12-10T10:00:00.000Z");
  // Window (Dec 8-10) + the Dec 3 snapshot closest to 7 days before latest.
  assert.equal(history.snapshots.length, 4);
  assert.equal(history.snapshots[0].capturedAt, "2026-12-03T10:00:00.000Z");
  assert.ok(history.events.some((e) => e.kind === "new-pool-for-known-token"));
  const capped = await readSnapshotHistory(dir, { windowSize: 3, maxEvents: 0 });
  assert.equal(capped.events.length, 0);
});

test("history reader on empty dir reports waiting state", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "poolhop-hist-empty-"));
  const history = await readSnapshotHistory(dir);
  assert.deepEqual(
    { total: history.totalCount, latest: history.latest, snaps: history.snapshots.length },
    { total: 0, latest: null, snaps: 0 },
  );
});

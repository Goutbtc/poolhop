import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateSnapshot, appendSnapshot, readLatestSnapshot } from "../src/lib/snapshot.mjs";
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

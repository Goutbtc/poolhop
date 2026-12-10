import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { captureDue, resolveSnapshotDir } from "../src/lib/capture.mjs";

test("captureDue: no snapshot yet means capture now", () => {
  assert.equal(captureDue(null, Date.now(), 15), true);
});

test("captureDue: fresh snapshot is not duplicated on restart", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  assert.equal(captureDue("2026-12-10T11:55:00Z", now, 15), false);
  assert.equal(captureDue("2026-12-10T11:45:00Z", now, 15), true);
  assert.equal(captureDue("2026-12-10T11:30:00Z", now, 15), true);
});

test("captureDue: schedule off means never due", () => {
  assert.equal(captureDue(null, Date.now(), 0), false);
  assert.equal(captureDue(null, Date.now(), undefined), false);
});

test("resolveSnapshotDir: default, absolute volume path, relative path", () => {
  const root = "/app";
  assert.equal(resolveSnapshotDir(root, {}), path.join(root, "data", "snapshots"));
  assert.equal(
    resolveSnapshotDir(root, { POOLHOP_DATA_DIR: "/data/snapshots" }),
    "/data/snapshots"
  );
  assert.equal(
    resolveSnapshotDir(root, { POOLHOP_DATA_DIR: "var/snaps" }),
    path.join(root, "var", "snaps")
  );
});

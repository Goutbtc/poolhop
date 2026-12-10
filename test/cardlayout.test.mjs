import { test } from "node:test";
import assert from "node:assert/strict";
import { dumbbellLayout, isSameDexRoute, routeDescription } from "../src/lib/cardlayout.mjs";
import { formatUsd } from "../src/lib/sharecard.mjs";

// Rough rendered width of a 10.5px mono label; used only to prove the two
// end-anchored labels keep clear of each other.
const labelWidth = (text) => text.length * 6.4;

test("RUMORS card figures: labels anchored to opposite ends, no overlap", () => {
  // Real detected event, 2026-12-10: reserve $12,449.33, share 0.3108…
  const reserve = 12449.3323;
  const before = reserve / 0.3108488170439543;
  const after = before + reserve;
  assert.equal(formatUsd(before), "$40.0k");
  assert.equal(formatUsd(after), "$52.5k");
  const layout = dumbbellLayout(before, after);
  assert.equal(layout.beforeLabel.anchor, "start");
  assert.equal(layout.afterLabel.anchor, "end");
  const beforeRight = layout.beforeLabel.x + labelWidth(`${formatUsd(before)} before`);
  const afterLeft = layout.afterLabel.x - labelWidth(`${formatUsd(after)} after`);
  assert.ok(beforeRight < afterLeft, `labels overlap: ${beforeRight} >= ${afterLeft}`);
  assert.ok(layout.beforeX < layout.afterX);
});

test("dumbbell labels never collide across value ratios", () => {
  const cases = [
    [40_000, 52_500],        // close together (the reported bug)
    [10_000, 10_100],        // near-equal
    [1_000_000, 1_010_000],  // near-equal, large
    [500, 5_000_000],        // after >> before
    [5_000_000, 500],        // before >> after
    [999_990_000, 999_999_999], // longest formatted figures
    [10_000, 20_000],
  ];
  for (const [before, after] of cases) {
    const layout = dumbbellLayout(before, after);
    const beforeRight = layout.beforeLabel.x + labelWidth(`${formatUsd(before)} before`);
    const afterLeft = layout.afterLabel.x - labelWidth(`${formatUsd(after)} after`);
    assert.ok(beforeRight < afterLeft, `${before} -> ${after}: labels overlap`);
    assert.ok(layout.beforeX >= layout.trackStart && layout.beforeX <= layout.trackEnd);
    assert.ok(layout.afterX >= layout.trackStart && layout.afterX <= layout.trackEnd);
  }
});

test("dumbbell refuses non-positive or non-finite figures", () => {
  for (const [before, after] of [[0, 100], [100, 0], [-5, 100], [NaN, 100], [100, Infinity], [null, 100]]) {
    assert.equal(dumbbellLayout(before, after), null);
  }
});

test("same-DEX route reads as another pool, not a hop", () => {
  assert.equal(isSameDexRoute("pumpswap", "pumpswap"), true);
  assert.equal(isSameDexRoute("pump-fun", "pumpswap"), false);
  assert.equal(isSameDexRoute(null, "pumpswap"), false);
  assert.equal(routeDescription("pumpswap", "pumpswap"), "Another pool on pumpswap");
  assert.equal(routeDescription("pump-fun", "pumpswap"), "pump-fun → pumpswap");
  assert.equal(routeDescription(null, "raydium"), "raydium");
  assert.equal(routeDescription("raydium", null), "raydium");
  assert.equal(routeDescription(null, null), null);
});

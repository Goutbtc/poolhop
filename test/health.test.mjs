import { test } from "node:test";
import assert from "node:assert/strict";
import { liquidityHealthScore } from "../src/lib/health.mjs";

const fullInput = {
  pools: [{ reserveUsd: 90_000 }, { reserveUsd: 10_000 }],
  fdvUsd: 500_000,
  volume24hUsd: 40_000,
  buyers24h: 300,
  sellers24h: 200,
  holderCountChange7dPct: 14,
  top10HolderShare: 0.25,
  gtScore: 82,
  mintAuthorityOff: true,
  freezeAuthorityOff: true,
  honeypot: false,
  developerHoldingShare: 0.02,
};

test("full input scores all five components, not partial", () => {
  const r = liquidityHealthScore(fullInput);
  assert.equal(r.partial, false);
  assert.ok(r.score > 50 && r.score <= 100, `score ${r.score}`);
  assert.equal(r.components.length, 5);
  assert.ok(r.components.every((c) => c.status === "scored" && c.points != null));
});

test("missing inputs are labelled no data and score is partial + renormalised", () => {
  const r = liquidityHealthScore({ pools: [{ reserveUsd: 50_000 }], fdvUsd: 250_000 });
  assert.equal(r.partial, true);
  assert.match(r.label, /partial/);
  const noData = r.components.filter((c) => c.status === "no data");
  assert.deepEqual(noData.map((c) => c.key).sort(), ["activity", "holders", "safety"]);
  assert.ok(noData.every((c) => c.points === null));
  assert.ok(r.score != null && r.score >= 0 && r.score <= 100);
});

test("empty input yields null score, never an invented number", () => {
  const r = liquidityHealthScore({});
  assert.equal(r.score, null);
  assert.equal(r.label, "insufficient data");
});

test("fragmented thin pools score lower on consolidation than one deep pool", () => {
  const consolidated = liquidityHealthScore({ pools: [{ reserveUsd: 100_000 }] });
  const fragmented = liquidityHealthScore({
    pools: Array.from({ length: 10 }, () => ({ reserveUsd: 10_000 })),
  });
  const c = (r) => r.components.find((x) => x.key === "consolidation").points;
  assert.ok(c(consolidated) > c(fragmented));
});

test("danger flags drag safety down", () => {
  const safe = liquidityHealthScore({ gtScore: 90, mintAuthorityOff: true, freezeAuthorityOff: true, honeypot: false, developerHoldingShare: 0 });
  const risky = liquidityHealthScore({ gtScore: 20, mintAuthorityOff: false, freezeAuthorityOff: false, honeypot: true, developerHoldingShare: 0.3 });
  const s = (r) => r.components.find((x) => x.key === "safety").points;
  assert.ok(s(safe) > s(risky));
});

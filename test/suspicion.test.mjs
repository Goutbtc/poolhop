import { test } from "node:test";
import assert from "node:assert/strict";
import { suspicionOf, isSuspicious, summarizeSuspicious, SUSPICION_THRESHOLDS } from "../src/lib/suspicion.mjs";
import { dexShareBoard, zombieLiquidity, classifyPool } from "../src/lib/aggregates.mjs";
import { liquidityDigest, marketBoard, dexFlow } from "../src/lib/insights.mjs";
import { detectMigrations } from "../src/lib/detector.mjs";
import { migrationShareCardSvg, recapShareCardSvg, healthShareCardSvg } from "../src/lib/sharecard.mjs";
import { trailFromApi } from "../src/lib/transform.mjs";

// The real 2026-12-11 fake: $903.8M claimed reserve, $299 volume, 2 txns.
const FAKE_BCH = {
  address: "6osoDhRmPbE27EN6fS63QVpfyiXJew1KCzpt3ZmTXJ2R", dex: "raydium-clmm",
  tokenAddress: "FakeBchToken111111111111111111111111111111", tokenSymbol: "BCH",
  reserveUsd: 903_800_000, volume24hUsd: 299, txns24h: 2,
  createdAt: "2026-12-11T11:38:00Z", launchpad: null,
};
// Quietest legit >=$1M pool in the 2026-12-11 snapshot: ~0.5% turnover.
const QUIET_LEGIT = {
  address: "QuietPool111111111111111111111111111111111", dex: "meteora",
  tokenAddress: "QuietToken1111111111111111111111111111111", tokenSymbol: "YZY",
  reserveUsd: 38_050_000, volume24hUsd: 196_103, txns24h: 5315,
  createdAt: "2025-08-01T00:00:00Z", launchpad: null,
};
const snap = (pools, at = "2026-12-11T12:00:00Z") => ({
  schemaVersion: 1, capturedAt: at, network: "solana",
  cohort: "solana-top+trending+new", source: "coingecko-api",
  pools, liquidityEvents: [],
});

test("fake BCH pool is flagged with honest wording", () => {
  const flag = suspicionOf(FAKE_BCH);
  assert.ok(flag);
  assert.equal(flag.label, "Suspicious reserve");
  assert.match(flag.reason, /likely inflated/);
  assert.ok(!/scam/i.test(flag.reason));
});

test("legit quiet pool is not flagged", () => {
  assert.equal(suspicionOf(QUIET_LEGIT), null);
});

test("rule boundaries: reserve floor, volume share, unknown volume", () => {
  const { minReserveUsd, maxVolumeShareOfReserve } = SUSPICION_THRESHOLDS;
  // Just under the reserve floor: never flagged, however dead.
  assert.equal(suspicionOf({ reserveUsd: minReserveUsd - 1, volume24hUsd: 0 }), null);
  // At the floor with volume just under 0.1% of reserve: flagged.
  assert.ok(suspicionOf({ reserveUsd: minReserveUsd, volume24hUsd: minReserveUsd * maxVolumeShareOfReserve - 1 }));
  // Exactly 0.1% turnover: not flagged (strictly below the line).
  assert.equal(suspicionOf({ reserveUsd: minReserveUsd, volume24hUsd: minReserveUsd * maxVolumeShareOfReserve }), null);
  // Unknown volume/reserve: unknown, not suspicious.
  assert.equal(suspicionOf({ reserveUsd: 5_000_000, volume24hUsd: null }), null);
  assert.equal(suspicionOf({ reserveUsd: null, volume24hUsd: 0 }), null);
  assert.equal(isSuspicious(null), false);
});

test("digest excludes suspicious reserve and reports it", () => {
  const d = liquidityDigest([snap([FAKE_BCH, QUIET_LEGIT])], []);
  assert.equal(d.trackedReserveUsd, QUIET_LEGIT.reserveUsd);
  assert.equal(d.suspiciousPools, 1);
  assert.equal(d.suspiciousReserveUsd, FAKE_BCH.reserveUsd);
});

test("DEX share and zombie boards exclude suspicious pools", () => {
  const board = dexShareBoard([snap([FAKE_BCH, QUIET_LEGIT])], []);
  assert.equal(board.totalReserveUsd, QUIET_LEGIT.reserveUsd);
  assert.equal(board.suspiciousPools, 1);
  const clmm = board.dexes.find((d) => d.dex === "raydium-clmm");
  assert.equal(clmm.suspiciousPools, 1);
  assert.equal(clmm.share, null); // no countable reserve on that DEX
  const z = zombieLiquidity([snap([FAKE_BCH, QUIET_LEGIT])]);
  assert.equal(classifyPool(FAKE_BCH, "2026-12-11T12:00:00Z"), "suspicious");
  assert.equal(z.suspiciousPools, 1);
  assert.equal(z.classifiedReserveUsd, QUIET_LEGIT.reserveUsd);
  assert.equal(z.zombieShare, 0);
});

test("market board labels the pool and excludes it from sums", () => {
  const m = marketBoard([snap([FAKE_BCH, QUIET_LEGIT])]);
  const fake = m.pools.find((p) => p.tokenSymbol === "BCH");
  assert.equal(fake.suspicion.label, "Suspicious reserve");
  assert.equal(m.volume24hUsd, QUIET_LEGIT.volume24hUsd);
  assert.equal(m.txns24h, QUIET_LEGIT.txns24h);
});

test("detector labels events touching a suspicious pool", () => {
  const prev = snap([{ ...QUIET_LEGIT, tokenAddress: FAKE_BCH.tokenAddress, tokenSymbol: "BCH" }], "2026-12-11T11:30:00Z");
  const curr = snap([FAKE_BCH], "2026-12-11T11:45:00Z");
  const events = detectMigrations(prev, curr);
  assert.equal(events.length, 1);
  assert.equal(events[0].suspicion.label, "Suspicious reserve");
  const flow = dexFlow(events);
  assert.equal(flow.suspiciousEvents, 1);
  assert.equal(flow.edges[0].reserveUsd, null); // flagged amount sizes no ribbon
});

test("share cards carry the warning (event, recap, health)", () => {
  const ev = {
    kind: "new-pool-for-known-token", tokenSymbol: "BCH", tokenAddress: FAKE_BCH.tokenAddress,
    fromDex: "meteora", toDex: "raydium-clmm", reserveUsd: FAKE_BCH.reserveUsd,
    detectedAt: "2026-12-11T11:45:00Z", suspicion: suspicionOf(FAKE_BCH),
    evidence: [{ poolAddress: FAKE_BCH.address, dex: "raydium-clmm" }],
  };
  assert.match(migrationShareCardSvg(ev), /Suspicious reserve/);
  const digest = liquidityDigest([snap([FAKE_BCH, QUIET_LEGIT])], [ev]);
  const recap = recapShareCardSvg(digest, [ev]);
  assert.match(recap, /suspicious pool\(s\) excluded/);
  assert.match(recap, /\$38\.05M/); // honest total, not $941.85M
  const health = healthShareCardSvg({
    tokenSymbol: "BCH", tokenAddress: FAKE_BCH.tokenAddress, asOf: "2026-12-11T12:00:00Z",
    health: { score: 42, partial: true, suspiciousPoolCount: 1, components: [] },
  });
  assert.match(health, /suspicious-reserve pool\(s\) excluded/);
});

test("token trail labels pool, excludes it from total, notes health", () => {
  const item = (pool) => ({
    id: `solana_${pool.address}`,
    attributes: {
      address: pool.address, name: `${pool.tokenSymbol} / USDT`,
      reserve_in_usd: pool.reserveUsd, volume_usd: { h24: pool.volume24hUsd },
      transactions: { h24: { buys: 1, sells: 1 } }, pool_created_at: pool.createdAt,
    },
    relationships: {
      dex: { data: { id: pool.dex } },
      base_token: { data: { id: `solana_${pool.tokenAddress}` } },
      quote_token: { data: { id: "solana_Quote111" } },
    },
  });
  const legit = { ...QUIET_LEGIT, tokenAddress: FAKE_BCH.tokenAddress, tokenSymbol: "BCH" };
  const trail = trailFromApi(FAKE_BCH.tokenAddress, {
    poolsBody: { data: [item(legit), item(FAKE_BCH)] },
  }, "2026-12-11T12:00:00Z");
  assert.equal(trail.token.totalReserveUsd, legit.reserveUsd);
  assert.equal(trail.token.suspiciousPools, 1);
  const fakeRow = trail.pools.find((p) => p.address === FAKE_BCH.address);
  assert.equal(fakeRow.suspicion.label, "Suspicious reserve");
  assert.equal(fakeRow.shareOfTokenReserve, null);
  assert.match(trail.health.label, /suspicious-reserve pool\(s\) excluded/);
  assert.match(trail.verdict, /suspicious reserve/);
});

test("summarizeSuspicious is honest when nothing is flagged", () => {
  assert.deepEqual(summarizeSuspicious([QUIET_LEGIT]), { suspiciousPools: 0, suspiciousReserveUsd: null });
});

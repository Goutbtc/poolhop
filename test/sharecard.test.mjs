import { test } from "node:test";
import assert from "node:assert/strict";
import {
  migrationShareCardSvg,
  healthShareCardSvg,
  recapShareCardSvg,
  shareCardFilename,
  formatUsd,
} from "../src/lib/sharecard.mjs";
import { liquidityHealthScore } from "../src/lib/health.mjs";

// Fixture events/scores only — synthetic, never rendered in the UI as real.

const fixtureEvent = {
  kind: "launchpad-graduation",
  label: "detected",
  tokenAddress: "FixtureToken1111111111111111111111111111111",
  tokenSymbol: "FIXTURE",
  detectedAt: "2026-12-10T10:00:00.000Z",
  fromDex: "pump-fun",
  toDex: "raydium",
  reserveUsd: 125_000,
  evidence: [
    { poolAddress: "FixturePool11111111111111111111111111111111", dex: "pump-fun" },
    { poolAddress: "FixturePool22222222222222222222222222222222", dex: "raydium" },
  ],
};

test("migration card carries token, route, reserve, attribution and WAT as-of", () => {
  const svg = migrationShareCardSvg(fixtureEvent);
  assert.match(svg, /^<svg /);
  assert.match(svg, /width="1200" height="630"/);
  assert.match(svg, /FIXTURE/);
  assert.match(svg, /pump-fun {2}→ {2}raydium/);
  assert.match(svg, /Pool reserve: \$125\.0k/);
  assert.match(svg, /Data: CoinGecko API · as of 10 Dec 2026, 11:00 WAT/);
  assert.match(svg, /detected/i);
});

test("same-DEX event card says another pool, not pumpswap to pumpswap", () => {
  const svg = migrationShareCardSvg({
    ...fixtureEvent,
    kind: "new-pool-for-known-token",
    fromDex: "pumpswap",
    toDex: "pumpswap",
    reserveUsd: 12_449,
  });
  assert.match(svg, /Another pool on pumpswap/);
  assert.doesNotMatch(svg, /pumpswap\s+→\s+pumpswap/);
});

test("missing figures are omitted, never shown as $0", () => {
  const svg = migrationShareCardSvg({
    ...fixtureEvent,
    kind: "new-pool-for-known-token",
    reserveUsd: null,
    amountUsd: undefined,
  });
  assert.doesNotMatch(svg, /\$0/);
  assert.doesNotMatch(svg, /Pool reserve/);
});

test("large remove card shows the amount removed", () => {
  const svg = migrationShareCardSvg({
    ...fixtureEvent,
    kind: "large-liquidity-remove",
    amountUsd: 40_000,
    reserveUsd: null,
  });
  assert.match(svg, /Liquidity removed: \$40\.0k/);
});

test("card refuses to build without a real event, token, or timestamp", () => {
  assert.throws(() => migrationShareCardSvg(null), /detected event/);
  assert.throws(() => migrationShareCardSvg({ ...fixtureEvent, detectedAt: null }), /as-of/);
  assert.throws(
    () => migrationShareCardSvg({ ...fixtureEvent, tokenSymbol: null, tokenAddress: null }),
    /token/
  );
});

test("token symbols are XML-escaped (no markup injection into the card)", () => {
  const svg = migrationShareCardSvg({ ...fixtureEvent, tokenSymbol: '<script>"x"</script>' });
  assert.doesNotMatch(svg, /<script>/);
  assert.match(svg, /&lt;script&gt;/);
});

test("health card shows score, partial label, and no-data components", () => {
  const health = liquidityHealthScore({ pools: [{ reserveUsd: 50_000 }], fdvUsd: 250_000 });
  assert.equal(health.partial, true);
  const svg = healthShareCardSvg({
    tokenSymbol: "FIXTURE",
    health,
    asOf: "2026-12-10T10:00:00.000Z",
  });
  assert.match(svg, /Liquidity Health Score: [\d.]+ \/ 100/);
  assert.match(svg, /Partial score/);
  assert.match(svg, /no data/);
  assert.match(svg, /Data: CoinGecko API/);
});

test("health card refuses an insufficient-data (null) score", () => {
  const health = liquidityHealthScore({});
  assert.equal(health.score, null);
  assert.throws(
    () => healthShareCardSvg({ tokenSymbol: "FIXTURE", health, asOf: "2026-12-10T10:00:00.000Z" }),
    /insufficient data/
  );
});

test("filename is dated and slugged; formatUsd never invents a value", () => {
  assert.equal(
    shareCardFilename("migration", "FIX TURE!", "2026-12-10T10:00:00.000Z"),
    "poolhop-migration-fix-ture-2026-12-10.png"
  );
  assert.equal(formatUsd(null), null);
  assert.equal(formatUsd(Number.NaN), null);
  assert.equal(formatUsd(2_500_000), "$2.50M");
});

test("formatUsd scales M to B to T at the right boundaries", () => {
  assert.equal(formatUsd(2_840_000), "$2.84M");
  assert.equal(formatUsd(999_900_000), "$999.90M");
  assert.equal(formatUsd(999_990_000), "$999.99M");
  assert.equal(formatUsd(1_000_000_000), "$1.00B");
  assert.equal(formatUsd(1_044_820_000), "$1.04B");
  assert.equal(formatUsd(1_500_000_000_000), "$1.50T");
  assert.equal(formatUsd(-1_044_820_000), "$-1.04B");
  assert.equal(formatUsd(0), "$0");
  assert.equal(formatUsd(9_999), "$9,999");
  assert.equal(formatUsd(52_500), "$52.5k");
});

test("every card type carries the fancy frame: watermark, floating badge, lettering, no external refs", () => {
  const health = liquidityHealthScore({ pools: [{ reserveUsd: 50_000 }], fdvUsd: 250_000 });
  const cards = [
    migrationShareCardSvg(fixtureEvent),
    healthShareCardSvg({ tokenSymbol: "FIXTURE", health, asOf: "2026-12-10T10:00:00.000Z" }),
    recapShareCardSvg({
      status: "live", asOf: "2026-12-10T11:00:00Z", trackedReserveUsd: 118_000_000,
      poolCount: 287, dexCount: 13, zombieShare: 0, eventsToday: 2, newPools24h: 157,
    }, []),
  ];
  for (const svg of cards) {
    assert.match(svg, />POOLHOP</); // watermark wordmark
    assert.match(svg, /CoinGecko <tspan/); // floating badge label
    assert.match(svg, /ONCHAIN DATA/);
    assert.match(svg, /COINGECKO API/); // edge lettering
    assert.match(svg, /url\(#ph-accent\)/);
    assert.match(svg, /Data: CoinGecko API/); // footer attribution stays
    assert.match(svg, /not financial advice/);
    assert.doesNotMatch(svg, /<image|href=|https?:\/\/(?!www\.w3\.org)/); // offline-safe (xmlns aside)
  }
});

test("very long token names shrink and truncate instead of overflowing", () => {
  const long = "SUPERLONGTOKENNAMETHATKEEPSGOINGANDGOING123456789";
  const svg = migrationShareCardSvg({ ...fixtureEvent, tokenSymbol: long });
  assert.doesNotMatch(svg, new RegExp(long));
  assert.match(svg, /…/);
  assert.match(svg, /font-size="32" font-weight="700" letter-spacing="-1"/);
});

test("typography is embedded subset fonts, identical offline, no external font URLs", () => {
  const svg = migrationShareCardSvg(fixtureEvent);
  assert.match(svg, /@font-face\{font-family:'PoolHop Display';src:url\(data:font\/woff2;base64,/);
  assert.match(svg, /@font-face\{font-family:'PoolHop Mono';src:url\(data:font\/woff2;base64,[A-Za-z0-9+/=]+\) format\('woff2'\);font-weight:500;\}/);
  assert.match(svg, /@font-face\{font-family:'PoolHop Mono';src:url\(data:font\/woff2;base64,[A-Za-z0-9+/=]+\) format\('woff2'\);font-weight:600;\}/);
  assert.match(svg, /font-family="'PoolHop Display'/); // headlines / wordmark
  assert.match(svg, /font-family="'PoolHop Mono'/); // figures / labels
  assert.doesNotMatch(svg, /url\(https?:/); // no external font fetch
  assert.ok(svg.length < 60_000, `card SVG stays lean (${svg.length} bytes)`);
});

test("recap card says plainly when nothing moved today", () => {
  const svg = recapShareCardSvg({
    status: "live", asOf: "2026-12-10T11:00:00Z", trackedReserveUsd: 118_000_000,
    poolCount: 287, dexCount: 13, zombieShare: 0, eventsDetected: 3,
    eventsToday: 0, biggestMoveToday: null, baselineOnly: false, newPools24h: 157,
  }, []);
  assert.match(svg, /Detected moves today: none yet/);
  assert.match(svg, /No biggest hop to show/);
  assert.match(svg, /Data: CoinGecko API/);
});

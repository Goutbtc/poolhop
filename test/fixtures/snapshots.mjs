// TEST FIXTURES ONLY — synthetic shapes for unit tests.
// These are not market data and are never rendered in the UI.

export const FIXTURE_TOKEN = "FixtureToken1111111111111111111111111111111";

export function fixtureSnapshot(overrides = {}) {
  return {
    schemaVersion: 1,
    capturedAt: "2026-12-10T10:00:00.000Z",
    network: "solana",
    cohort: "megafilter-newest",
    source: "coingecko-api",
    pools: [],
    liquidityEvents: [],
    ...overrides,
  };
}

export function fixturePool(overrides = {}) {
  return {
    address: "FixturePool11111111111111111111111111111111",
    dex: "raydium",
    tokenAddress: FIXTURE_TOKEN,
    tokenSymbol: "FIXTURE",
    reserveUsd: 50_000,
    volume24hUsd: 5_000,
    fdvUsd: 500_000,
    createdAt: "2026-12-09T10:00:00.000Z",
    txns24h: 120,
    launchpad: null,
    ...overrides,
  };
}

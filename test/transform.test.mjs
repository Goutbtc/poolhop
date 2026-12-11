// Transform tests use synthetic API-shaped fixtures (test-only, never
// rendered) matching the field names verified live on 2026-12-10.
import { test } from "node:test";
import assert from "node:assert/strict";
import { poolFromApi, mergeCohortPools, liquidityEventFromApi, trailFromApi } from "../src/lib/transform.mjs";

const poolItem = (address, dex, reserve) => ({
  id: `solana_${address}`,
  type: "pool",
  attributes: {
    address,
    name: "ABC / SOL",
    pool_created_at: "2026-12-01T00:00:00Z",
    fdv_usd: "1000000",
    market_cap_usd: null,
    reserve_in_usd: String(reserve),
    volume_usd: { h24: "5000", h1: "300", h6: "1800" },
    base_token_price_usd: "0.00123",
    price_change_percentage: { m5: "1.5", h1: "-2.5", h6: "10", h24: "25.5" },
    transactions: { h24: { buys: 10, sells: 6, buyers: 8, sellers: 5, unique_traders: 11 }, h1: { buys: 2, sells: 1 } },
  },
  relationships: {
    base_token: { data: { id: "solana_TokenAddr111", type: "token" } },
    quote_token: { data: { id: "solana_So111", type: "token" } },
    dex: { data: { id: dex, type: "dex" } },
  },
});

test("poolFromApi maps verified fields, unknowns stay null", () => {
  const p = poolFromApi(poolItem("Pool1", "raydium", 42000), "top");
  assert.equal(p.address, "Pool1");
  assert.equal(p.dex, "raydium");
  assert.equal(p.tokenAddress, "TokenAddr111");
  assert.equal(p.tokenSymbol, "ABC");
  assert.equal(p.reserveUsd, 42000);
  assert.equal(p.volume24hUsd, 5000);
  assert.equal(p.txns24h, 16);
  assert.equal(p.quoteSymbol, "SOL");
  assert.equal(p.priceUsd, 0.00123);
  assert.deepEqual(p.priceChangePct, { m5: 1.5, h1: -2.5, h6: 10, h24: 25.5 });
  assert.equal(p.volume1hUsd, 300);
  assert.equal(p.txns1h, 3);
  assert.equal(p.uniqueTraders24h, 11);
  assert.equal(p.marketCapUsd, null);
  assert.equal(p.launchpad, null);
  assert.deepEqual(p.sourceCohorts, ["top"]);
});

test("mergeCohortPools dedupes by address and accumulates cohort tags", () => {
  const pools = mergeCohortPools([
    { tag: "top", body: { data: [poolItem("Pool1", "raydium", 100), poolItem("Pool2", "orca", 50)] } },
    { tag: "trending", body: { data: [poolItem("Pool1", "raydium", 100)] } },
  ]);
  assert.equal(pools.length, 2);
  assert.deepEqual(pools[0].sourceCohorts, ["top", "trending"]);
});

test("liquidityEventFromApi maps kind, amount, tx", () => {
  const ev = liquidityEventFromApi(
    { attributes: { kind: "remove", volume_in_usd: "30000.5", block_timestamp: "2026-12-10T00:00:00Z", tx_hash: "Tx1", base_token_address: "TokenAddr111" } },
    { address: "Pool1", dex: "raydium", tokenSymbol: "ABC" }
  );
  assert.equal(ev.kind, "remove");
  assert.equal(ev.amountUsd, 30000.5);
  assert.equal(ev.txHash, "Tx1");
  assert.equal(ev.poolAddress, "Pool1");
});

test("trailFromApi scores health with partial labelling when inputs missing", () => {
  const trail = trailFromApi("TokenAddr111", {
    poolsBody: { data: [poolItem("Pool1", "raydium", 90000), poolItem("Pool2", "orca", 10000)] },
    infoBody: {
      data: {
        attributes: {
          name: "ABC Token", symbol: "ABC", gt_score: 80,
          holders: { count: 1000, distribution_percentage: { top_10: "25.0" } },
          mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown",
          developer_holding_percentage: "1.0",
          launchpad_details: { graduation_percentage: 100, completed: true, completed_at: "2026-12-02T00:00:00Z", migrated_destination_pool_address: "Pool1" },
        },
      },
    },
    dataBody: { data: { attributes: { symbol: "ABC", fdv_usd: "1000000", total_reserve_in_usd: "100000", volume_usd: { h24: "20000" } } } },
  }, "2026-12-10T12:00:00Z");
  assert.equal(trail.ok, true);
  assert.equal(trail.pools.length, 2);
  assert.equal(trail.fragmentation.label, "consolidated");
  assert.equal(typeof trail.health.score, "number");
  assert.equal(trail.health.partial, true); // holder trend missing
  assert.match(trail.verdict, /consolidated/);
  assert.match(trail.verdict, /graduation completed/i);
  assert.equal(trail.token.launchpad.migratedPoolAddress, "Pool1");
});

test("trailFromApi with no bodies is honest, not invented", () => {
  const trail = trailFromApi("TokenAddr111", {}, "2026-12-10T12:00:00Z");
  assert.equal(trail.ok, false);
  assert.equal(trail.health.score, null);
  assert.equal(trail.verdict, null);
  assert.equal(trail.panels.pools, "unavailable");
});

// Snapshot capture, shared by scripts/capture-snapshot.mjs (one-off runs)
// and the server's optional in-process scheduler (hosting). A separate
// cron service cannot share a Railway volume with the web service — a
// volume attaches to one service — so on Railway the web process captures
// on an interval instead, writing to the volume it already owns.

import path from "node:path";
import { ENDPOINTS } from "./coingecko.mjs";
import { mergeCohortPools, liquidityEventFromApi } from "./transform.mjs";
import { appendSnapshot } from "./snapshot.mjs";

export const CAPTURE_COHORTS = [
  { tag: "top", path: (page) => `${ENDPOINTS.topPools()}?page=${page}` },
  { tag: "trending", path: (page) => `${ENDPOINTS.trendingPools()}?page=${page}` },
  { tag: "new", path: (page) => `${ENDPOINTS.newPools()}?page=${page}` },
];

// Where snapshots live. POOLHOP_DATA_DIR points at the persistent volume
// on a host (e.g. /data/snapshots on Railway); locally it defaults to
// data/snapshots/ inside the entry folder. Relative values resolve
// against the entry root so behaviour does not depend on the cwd.
export function resolveSnapshotDir(entryRoot, env = process.env) {
  const configured = env.POOLHOP_DATA_DIR?.trim();
  if (!configured) return path.join(entryRoot, "data", "snapshots");
  return path.isAbsolute(configured) ? configured : path.join(entryRoot, configured);
}

// Should a scheduled capture run now? Yes when there is no snapshot yet,
// or the latest one is at least one interval old. This makes restarts
// and redeploys safe: a fresh snapshot is never duplicated just because
// the process restarted.
export function captureDue(latestCapturedAt, nowMs, intervalMinutes) {
  if (!intervalMinutes || intervalMinutes <= 0) return false;
  if (!latestCapturedAt) return true;
  const latestMs = Date.parse(latestCapturedAt);
  if (Number.isNaN(latestMs)) return true;
  return nowMs - latestMs >= intervalMinutes * 60_000;
}

export async function fetchSnapshotData(client, { pages = 5, liqPools = 12, warn = console.warn } = {}) {
  if (!client.connected) {
    throw new Error("COINGECKO_API_KEY is not set, so no snapshot can be captured.");
  }
  const taggedBodies = [];
  let apiCalls = 0;
  for (const cohort of CAPTURE_COHORTS) {
    for (let page = 1; page <= pages; page++) {
      apiCalls += 1;
      const result = await client.get(cohort.path(page));
      if (!result.ok) throw new Error(`${cohort.tag} page ${page}: ${result.error}`);
      taggedBodies.push({ tag: cohort.tag, body: result.data });
    }
  }
  const pools = mergeCohortPools(taggedBodies);
  const liquidityEvents = [];
  // Liquidity events are only tracked for some DEXes (verified 2026-12-10:
  // pumpswap returns events; several major AMMs return HTTP 400 "not
  // tracked for this network or DEX"). Try largest pools first and keep
  // going until enough pools answered, skipping untracked DEXes.
  const largest = [...pools]
    .filter((p) => p.reserveUsd != null)
    .sort((a, b) => b.reserveUsd - a.reserveUsd)
    .slice(0, liqPools * 4);
  let answered = 0;
  for (const pool of largest) {
    if (answered >= liqPools) break;
    apiCalls += 1;
    const result = await client.get(ENDPOINTS.liquidityEvents(pool.address));
    if (!result.ok) {
      warn(`liquidity events skipped for ${pool.address} (${pool.dex}): ${result.error}`);
      // Rate limit / network failure: stop spending calls immediately.
      // A 400 "not tracked" for one DEX is expected and only skips that pool.
      if (result.status === "rate-limited" || result.status === "network-error") break;
      continue;
    }
    answered += 1;
    for (const item of result.data?.data ?? []) {
      liquidityEvents.push(liquidityEventFromApi(item, pool));
    }
  }
  return { pools, liquidityEvents, apiCalls };
}

export async function captureSnapshot(client, snapshotDir, options = {}) {
  const { pools, liquidityEvents, apiCalls } = await fetchSnapshotData(client, options);
  if (!pools.length) throw new Error("Capture returned zero pools; refusing to write an empty snapshot.");
  const snapshot = {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    network: "solana",
    cohort: "solana-top+trending+new",
    source: "coingecko-api",
    pools,
    liquidityEvents,
  };
  const file = await appendSnapshot(snapshotDir, snapshot);
  return { file, snapshot, apiCalls };
}

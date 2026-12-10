// Capture one timestamped Solana pool snapshot from the CoinGecko API.
//
// Judges / hosting (key in environment):
//   COINGECKO_API_KEY=... npm run capture
//   (or put the key in a local .env — see .env.example; .env is gitignored)
//
// Local run through a credential helper that prints {status, body} JSON
// (the key never enters this process or any file):
//   for each page, save helper output as <tag>-<page>.json in a folder,
//   plus optional liq-<poolAddress>.json liquidity-event outputs, then:
//   node scripts/capture-snapshot.mjs --from-dir <folder>
//
// Cohorts: top-by-reserve + trending + new pools, several pages each,
// deduped by pool address. Liquidity events are fetched for the largest
// pools so large adds/removes can be detected. Snapshots are append-only.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient } from "../src/lib/coingecko.mjs";
import { mergeCohortPools, liquidityEventFromApi } from "../src/lib/transform.mjs";
import { appendSnapshot } from "../src/lib/snapshot.mjs";
import { captureSnapshot, resolveSnapshotDir } from "../src/lib/capture.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const entryRoot = path.join(root, "..");

// Minimal .env loader, same as the server (real env vars win).
try {
  for (const rawLine of readFileSync(path.join(root, "..", ".env"), "utf8").split("\n")) {
    const m = rawLine.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  }
} catch { /* no .env */ }

function loadFromDir(dir) {
  const taggedBodies = [];
  const liqByPool = new Map();
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const parsed = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    const body = parsed.body ?? parsed;
    if (parsed.status != null && parsed.status !== 200) {
      if (name.startsWith("liq-")) {
        console.warn(`liquidity events skipped (${name}): HTTP ${parsed.status}`);
        continue;
      }
      throw new Error(`${name}: helper returned HTTP ${parsed.status}`);
    }
    const cohortMatch = name.match(/^(top|trending|new)-\d+\.json$/);
    const liqMatch = name.match(/^liq-(.+)\.json$/);
    if (cohortMatch) taggedBodies.push({ tag: cohortMatch[1], body });
    else if (liqMatch) liqByPool.set(liqMatch[1], body);
  }
  if (!taggedBodies.length) {
    throw new Error(`no <top|trending|new>-<page>.json files found in ${dir}`);
  }
  const pools = mergeCohortPools(taggedBodies);
  const byAddress = new Map(pools.map((p) => [p.address, p]));
  const liquidityEvents = [];
  for (const [poolAddress, body] of liqByPool) {
    const pool = byAddress.get(poolAddress) ?? { address: poolAddress };
    for (const item of body?.data ?? []) {
      liquidityEvents.push(liquidityEventFromApi(item, pool));
    }
  }
  return { pools, liquidityEvents };
}

// Resolved after the .env load above, so POOLHOP_DATA_DIR works from
// .env locally and from real environment variables on a host.
const snapshotDir = resolveSnapshotDir(entryRoot);
const fromDirIndex = process.argv.indexOf("--from-dir");
let file, snapshot;
if (fromDirIndex >= 0) {
  const { pools, liquidityEvents } = loadFromDir(process.argv[fromDirIndex + 1]);
  snapshot = {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    network: "solana",
    cohort: "solana-top+trending+new",
    source: "coingecko-api",
    pools,
    liquidityEvents,
  };
  file = await appendSnapshot(snapshotDir, snapshot);
} else {
  const client = new CoinGeckoClient({ cacheMs: 0 });
  if (!client.connected) {
    throw new Error(
      "COINGECKO_API_KEY is not set. Put your own key in .env (see .env.example) " +
      "or use --from-dir with helper-fetched responses."
    );
  }
  ({ file, snapshot } = await captureSnapshot(client, snapshotDir, {
    pages: Number(process.env.POOLHOP_CAPTURE_PAGES ?? 5),
    liqPools: Number(process.env.POOLHOP_CAPTURE_LIQ_POOLS ?? 12),
  }));
}
const { pools, liquidityEvents } = snapshot;
const dexes = new Set(pools.map((p) => p.dex));
console.log(`Snapshot captured: ${file}`);
console.log(`Pools: ${pools.length} across ${dexes.size} DEXes/launchpads; liquidity events: ${liquidityEvents.length}`);
console.log(`As of: ${snapshot.capturedAt} · Data: CoinGecko API`);

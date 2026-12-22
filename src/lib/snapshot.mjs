// Snapshot schema + append-only store.
//
// A snapshot is one timestamped capture of a Solana pool cohort from the
// CoinGecko API. Snapshots are append-only during the hackathon so migration
// diffs stay auditable: a snapshot file, once written, is never overwritten.
//
// Schema (v1):
// {
//   schemaVersion: 1,
//   capturedAt: ISO-8601 string,
//   network: "solana",
//   cohort: "megafilter-newest" | "megafilter-trending" | "megafilter-top-reserve" | string,
//   source: "coingecko-api",
//   pools: [{
//     address, dex, tokenAddress, tokenSymbol|null,
//     reserveUsd|null, volume24hUsd|null, fdvUsd|null,
//     createdAt|null (ISO), txns24h|null,
//     launchpad: { completed: boolean, migratedPoolAddress: string|null } | null
//   }],
//   liquidityEvents: [{ poolAddress, tokenAddress, kind: "add"|"remove",
//                       amountUsd, at (ISO), txHash|null }]
// }

import { mkdir, writeFile, readdir, readFile, link, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { detectMigrations } from "./detector.mjs";
import { countablePools } from "./suspicion.mjs";
import { zombieLiquidity } from "./aggregates.mjs";

export const SNAPSHOT_SCHEMA_VERSION = 1;

export function validateSnapshot(s) {
  const errors = [];
  if (!s || typeof s !== "object") return { ok: false, errors: ["snapshot is not an object"] };
  if (s.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) errors.push("schemaVersion must be 1");
  if (!s.capturedAt || Number.isNaN(Date.parse(s.capturedAt))) errors.push("capturedAt must be an ISO timestamp");
  if (s.network !== "solana") errors.push('network must be "solana"');
  if (!s.cohort || typeof s.cohort !== "string") errors.push("cohort is required");
  if (s.source !== "coingecko-api") errors.push('source must be "coingecko-api"');
  if (!Array.isArray(s.pools)) errors.push("pools must be an array");
  else if (!s.pools.length) errors.push("pools must not be empty");
  else {
    s.pools.forEach((p, i) => {
      if (!p.address) errors.push(`pools[${i}].address is required`);
      if (!p.dex) errors.push(`pools[${i}].dex is required`);
      if (!p.tokenAddress) errors.push(`pools[${i}].tokenAddress is required`);
      for (const k of ["reserveUsd", "volume24hUsd", "fdvUsd"]) {
        if (p[k] != null && (typeof p[k] !== "number" || Number.isNaN(p[k]) || p[k] < 0))
          errors.push(`pools[${i}].${k} must be a non-negative number or null`);
      }
    });
  }
  if (s.liquidityEvents != null && !Array.isArray(s.liquidityEvents))
    errors.push("liquidityEvents must be an array when present");
  return { ok: errors.length === 0, errors };
}

export function snapshotFilename(snapshot) {
  const stamp = snapshot.capturedAt.replace(/[:.]/g, "-");
  return `${stamp}__${snapshot.cohort}.json`;
}

// Append-only: refuses to overwrite an existing snapshot file. The
// write is atomic — full contents land in a temp file first, then a
// hard link publishes it under the final name in one step (link fails
// with EEXIST if the snapshot already exists, preserving append-only
// semantics; a crash mid-write leaves only a temp file, never a
// truncated snapshot). Temp names never end in .json, so listings
// ignore them.
export async function appendSnapshot(dir, snapshot) {
  const { ok, errors } = validateSnapshot(snapshot);
  if (!ok) throw new Error(`Invalid snapshot: ${errors.join("; ")}`);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, snapshotFilename(snapshot));
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx" });
    await link(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return file;
}

export async function listSnapshots(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n.endsWith(".json")).sort();
}

export async function readLatestSnapshot(dir) {
  const names = await listSnapshots(dir);
  // Newest readable, valid snapshot wins; a corrupt newest file must not
  // hide the last good capture behind it.
  for (let i = names.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, names[i]), "utf8"));
      if (validateSnapshot(parsed).ok) return parsed;
    } catch { /* keep looking */ }
  }
  return null;
}

// All snapshots, oldest first. Unreadable/invalid files are skipped rather
// than crashing a panel — the append-only store should never contain any,
// but a hand-edited file must not take the boards down.
//
// NOTE: this retains every parsed snapshot in memory (~250KB heap each at
// ~290 pools). The long-running server must NOT use it once captures pass
// a few hundred — that is exactly how the Railway deployment OOM-crashed
// on 2026-12-20 (heap limit ~485MB). Server code uses readSnapshotHistory.
export async function readAllSnapshots(dir) {
  const names = await listSnapshots(dir);
  const snapshots = [];
  for (const name of names) {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, name), "utf8"));
      if (validateSnapshot(parsed).ok) snapshots.push(parsed);
    } catch {
      /* skip unreadable snapshot file */
    }
  }
  return snapshots.sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
}

// Bounded-memory history for the server. Streams snapshot files one at a
// time and retains only what the views actually need:
// - the newest `windowSize` snapshots (series sparklines cap at 200
//   points; digest/fragmentation/graduation/market/zombie boards read
//   only the latest; the 24h DEX-share baseline sits inside the window
//   at 15-minute captures),
// - the single snapshot closest to 7 days before the latest (the d7
//   DEX-share baseline), when it falls outside the window,
// - migration events detected across ALL consecutive pairs (small
//   records, capped at the newest `maxEvents`),
// - totalCount + latest, so reported counts stay honest even though
//   old snapshots are not retained.
// Peak retained memory is therefore flat no matter how many captures
// accumulate on the volume. Files are name-sorted (timestamp-prefixed),
// which is capture order for this store.
export const HISTORY_WINDOW_SNAPSHOTS = 200;
export const HISTORY_MAX_EVENTS = 2000;

export async function readSnapshotHistory(dir, {
  windowSize = HISTORY_WINDOW_SNAPSHOTS,
  maxEvents = HISTORY_MAX_EVENTS,
} = {}) {
  const names = await listSnapshots(dir);
  // Latest valid snapshot first, so the 7-day baseline target is known
  // before streaming. Scanning from the end usually reads one file.
  let latest = null;
  for (let i = names.length - 1; i >= 0 && !latest; i--) {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, names[i]), "utf8"));
      if (validateSnapshot(parsed).ok) latest = parsed;
    } catch { /* keep looking */ }
  }
  if (!latest) {
    return { snapshots: [], window: [], totalCount: 0, latest: null, events: [], series: { reserve: [], zombie: [], dexShare: {} } };
  }
  const latestMs = Date.parse(latest.capturedAt);
  const baselineTargetMs = latestMs - 7 * 24 * 3600e3;

  const window = [];
  const events = [];
  // Sparkline series points (same maths as insights.snapshotSeries),
  // accumulated while streaming so per-DEX history is not truncated to
  // the retained window. Each array is capped at the last 200 points.
  const series = { reserve: [], zombie: [], dexShare: {} };
  const capSeries = (arr) => { if (arr.length > 400) arr.splice(0, arr.length - 200); };
  let totalCount = 0;
  let prev = null;
  let first = null;
  let baseline7 = null;
  let baselineDistance = Infinity;
  for (const name of names) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(path.join(dir, name), "utf8"));
    } catch {
      continue; // skip unreadable snapshot file
    }
    if (!validateSnapshot(parsed).ok) continue;
    totalCount += 1;
    if (!first) first = parsed;
    if (prev) events.push(...detectMigrations(prev, parsed));
    prev = parsed;
    const t = Date.parse(parsed.capturedAt);
    if (t < latestMs && Math.abs(t - baselineTargetMs) < baselineDistance) {
      baselineDistance = Math.abs(t - baselineTargetMs);
      baseline7 = parsed;
    }
    window.push(parsed);
    if (window.length > windowSize) window.shift();
    const known = countablePools(parsed.pools ?? []);
    const total = known.reduce((sum, p) => sum + p.reserveUsd, 0);
    if (known.length) { series.reserve.push({ at: parsed.capturedAt, value: total }); capSeries(series.reserve); }
    const z = zombieLiquidity([parsed]);
    if (z.zombieShare != null) { series.zombie.push({ at: parsed.capturedAt, value: z.zombieShare }); capSeries(series.zombie); }
    if (total > 0) {
      const byDex = new Map();
      for (const p of known) byDex.set(p.dex, (byDex.get(p.dex) ?? 0) + p.reserveUsd);
      for (const [dex, value] of byDex) {
        (series.dexShare[dex] ??= []).push({ at: parsed.capturedAt, value: value / total });
        capSeries(series.dexShare[dex]);
      }
    }
  }
  if (totalCount === 1 && first) events.push(...detectMigrations(null, first));
  events.sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt));

  const snapshots = baseline7 && !window.includes(baseline7)
    ? [baseline7, ...window]
    : window;
  const cap = (arr) => arr.slice(-200);
  return {
    snapshots,
    window,
    totalCount,
    latest: window[window.length - 1] ?? latest,
    events: events.slice(0, maxEvents),
    series: {
      reserve: cap(series.reserve),
      zombie: cap(series.zombie),
      dexShare: Object.fromEntries(Object.entries(series.dexShare).map(([k, v]) => [k, cap(v)])),
    },
  };
}

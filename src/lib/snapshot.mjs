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

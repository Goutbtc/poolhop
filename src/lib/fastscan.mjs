// Option B tiered live updates: lean fast scans between full snapshots.
//
// A fast scan is NOT a snapshot. It fetches only new + trending pools
// (2 pages each, 4 credits, no liquidity events) and diffs them against
// the latest full snapshot plus earlier fast-scan sightings, so a
// graduation or a new pool for a known token surfaces in ~2 minutes
// instead of ~15. Fast-scan pools never enter the append-only snapshot
// store, so boards/digest maths keep using full captures only. Fast
// events are stored separately, labelled source "fast-scan", and are
// suppressed once the next full snapshot detects the same move itself
// (the full-snapshot event wins — it carries the auditable record).

import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { ENDPOINTS } from "./coingecko.mjs";
import { mergeCohortPools } from "./transform.mjs";
import { detectMigrations } from "./detector.mjs";

export const FAST_SCAN_COHORTS = [
  { tag: "new", path: (page) => `${ENDPOINTS.newPools()}?page=${page}` },
  { tag: "trending", path: (page) => `${ENDPOINTS.trendingPools()}?page=${page}` },
];
export const FAST_SCAN_PAGES = 2;
export const FAST_SCAN_CREDITS = FAST_SCAN_COHORTS.length * FAST_SCAN_PAGES; // 4
export const DEFAULT_FAST_SCAN_MINUTES = 2;
export const SLOWED_FAST_SCAN_MINUTES = 5;

// Feature flag: POOLHOP_LIVE_UPDATES=0 (or off/false/no) disables fast
// scans and SSE together, back to 15-minute captures + 60s polling.
export function liveUpdatesEnabled(env = process.env) {
  const v = String(env.POOLHOP_LIVE_UPDATES ?? "").trim().toLowerCase();
  return !["0", "off", "false", "no"].includes(v);
}

export function fastScanMinutes(env = process.env) {
  const n = Number(env.POOLHOP_FAST_SCAN_MINUTES ?? DEFAULT_FAST_SCAN_MINUTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_FAST_SCAN_MINUTES;
}

// Fast-scan state lives beside the snapshots, never inside them:
// <data>/fastscan/ next to <data>/snapshots/ (Railway volume /data).
export function resolveFastScanDir(snapshotDir, env = process.env) {
  const configured = env.POOLHOP_FASTSCAN_DIR?.trim();
  if (configured) return path.isAbsolute(configured) ? configured : path.join(path.dirname(snapshotDir), configured);
  return path.join(path.dirname(snapshotDir), "fastscan");
}

/** Identity of a move, ignoring when/how it was detected. */
export function moveKey(ev) {
  const pools = (ev?.evidence ?? []).map((e) => e.poolAddress).filter(Boolean).sort().join(",");
  return [ev?.kind ?? "", ev?.tokenAddress ?? "", pools].join("|");
}

/**
 * Merge full-snapshot events with fast-scan events. A fast event whose
 * move the full record has since detected is dropped (no double-fire);
 * the rest keep their earlier detectedAt and fast-scan label.
 */
export function mergeEvents(fullEvents, fastEvents) {
  const fullKeys = new Set((fullEvents ?? []).map(moveKey));
  const seen = new Set();
  const keptFast = [];
  for (const ev of fastEvents ?? []) {
    const key = moveKey(ev);
    if (fullKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    keptFast.push(ev);
  }
  return [...(fullEvents ?? []), ...keptFast]
    .sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt));
}

/**
 * Detect moves from one fast scan.
 * baseline: latest full snapshot (or null). priorFastPools: pools seen
 * in earlier fast scans since that baseline. scanPools: this scan.
 * knownMoveKeys: moveKeys already fired (full or fast) — never refire.
 */
export function detectFastEvents({ baseline, priorFastPools = [], scanPools = [], knownMoveKeys = new Set(), scannedAt }) {
  if (!baseline || !Array.isArray(scanPools) || !scanPools.length) return [];
  // Pseudo-snapshots for the shared detector: prev = baseline + prior
  // fast sightings; curr = prev with this scan's pools overlaid. Only
  // events touching a pool in this scan are kept.
  const prevByAddress = new Map();
  for (const p of baseline.pools ?? []) prevByAddress.set(p.address, p);
  for (const p of priorFastPools) if (!prevByAddress.has(p.address)) prevByAddress.set(p.address, p);
  const currByAddress = new Map(prevByAddress);
  for (const p of scanPools) currByAddress.set(p.address, p);
  const prev = { capturedAt: baseline.capturedAt, pools: [...prevByAddress.values()], liquidityEvents: [] };
  const curr = { capturedAt: scannedAt, pools: [...currByAddress.values()], liquidityEvents: [] };
  const scanAddresses = new Set(scanPools.map((p) => p.address));
  return detectMigrations(prev, curr)
    .filter((ev) => (ev.evidence ?? []).some((e) => scanAddresses.has(e.poolAddress)))
    .filter((ev) => !knownMoveKeys.has(moveKey(ev)))
    .map((ev) => ({ ...ev, source: "fast-scan", label: "detected" }));
}

export async function fetchFastScan(client, { pages = FAST_SCAN_PAGES } = {}) {
  if (!client.connected) throw new Error("CoinGecko key not set; fast scan cannot run.");
  const taggedBodies = [];
  let apiCalls = 0;
  for (const cohort of FAST_SCAN_COHORTS) {
    for (let page = 1; page <= pages; page++) {
      apiCalls += 1;
      const result = await client.get(cohort.path(page));
      if (!result.ok) {
        const err = new Error(`fast scan ${cohort.tag} page ${page}: ${result.error}`);
        err.status = result.status;
        err.apiCalls = apiCalls;
        throw err;
      }
      taggedBodies.push({ tag: cohort.tag, body: result.data });
    }
  }
  return { pools: mergeCohortPools(taggedBodies), apiCalls };
}

// --- Credit guardrail -------------------------------------------------
// Budget maths (LIVE-UPDATE-DESIGN.md): full capture worst 63 credits
// every 15m = 6,048/day; fast scan 4 credits every 2m = 2,880/day;
// combined worst ~8,928/day, ~192k to Dec 31 of the 500k budget.
// The guardrail watches estimated credits spent since boot against the
// budget: at 70% the fast scan slows 2m -> 5m, at 85% it switches off.
// Full captures always keep running — they are the auditable record.
export const GUARDRAIL_SLOW_AT = 0.7;
export const GUARDRAIL_OFF_AT = 0.85;
export const DEFAULT_CREDIT_BUDGET = 500_000;

export function guardrailMode({ creditsUsed, budget = DEFAULT_CREDIT_BUDGET }) {
  if (!budget || budget <= 0) return { mode: "normal", fraction: 0 };
  const fraction = Math.max(0, creditsUsed ?? 0) / budget;
  if (fraction >= GUARDRAIL_OFF_AT) return { mode: "off", fraction };
  if (fraction >= GUARDRAIL_SLOW_AT) return { mode: "slow", fraction };
  return { mode: "normal", fraction };
}

export function effectiveFastMinutes({ configuredMinutes, mode }) {
  if (mode === "off") return 0;
  if (mode === "slow") return Math.max(configuredMinutes, SLOWED_FAST_SCAN_MINUTES);
  return configuredMinutes;
}

// --- Scheduler decision (pure, so overlap/restart behaviour is tested)
export function decideCaptureAction({
  nowMs, running, pausedUntilMs = 0,
  lastFullAtMs = null, fullIntervalMinutes = 0,
  lastFastAtMs = null, fastIntervalMinutes = 0,
}) {
  if (running) return "none";
  if (nowMs < pausedUntilMs) return "none";
  const fullDue = fullIntervalMinutes > 0 &&
    (lastFullAtMs == null || nowMs - lastFullAtMs >= fullIntervalMinutes * 60_000);
  if (fullDue) return "full"; // full capture wins; fast scan skips this tick
  const fastDue = fastIntervalMinutes > 0 &&
    (lastFastAtMs == null || nowMs - lastFastAtMs >= fastIntervalMinutes * 60_000);
  return fastDue ? "fast" : "none";
}

// --- Persistent fast-scan state ---------------------------------------
// state.json: { lastScanAt, seenPools: [minimal pool records],
//               events: [fast events], creditsUsed }
// Written atomically (tmp + rename). Corrupt state reads as empty —
// dedupe then relies on the full record, worst case one repeated card
// that mergeEvents still suppresses once the full snapshot lands.
const MAX_SEEN_POOLS = 2000;
const MAX_FAST_EVENTS = 500;

export function emptyFastState() {
  return { lastScanAt: null, seenPools: [], events: [], creditsUsed: 0 };
}

export async function loadFastState(dir) {
  try {
    const parsed = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8"));
    if (!parsed || typeof parsed !== "object") return emptyFastState();
    return {
      lastScanAt: parsed.lastScanAt ?? null,
      seenPools: Array.isArray(parsed.seenPools) ? parsed.seenPools : [],
      events: Array.isArray(parsed.events) ? parsed.events : [],
      creditsUsed: Number(parsed.creditsUsed) || 0,
    };
  } catch {
    return emptyFastState();
  }
}

export async function saveFastState(dir, state) {
  await mkdir(dir, { recursive: true });
  const trimmed = {
    lastScanAt: state.lastScanAt ?? null,
    seenPools: (state.seenPools ?? []).slice(-MAX_SEEN_POOLS),
    events: (state.events ?? []).slice(-MAX_FAST_EVENTS),
    creditsUsed: Number(state.creditsUsed) || 0,
  };
  const tmp = path.join(dir, `state.json.tmp-${process.pid}`);
  await writeFile(tmp, JSON.stringify(trimmed) + "\n");
  await rename(tmp, path.join(dir, "state.json"));
  return trimmed;
}

// Minimal pool record kept between scans: enough for detector diffing,
// small enough that 2-minute scans do not bloat the volume.
export function minimalPool(p) {
  return {
    address: p.address, dex: p.dex, tokenAddress: p.tokenAddress,
    tokenSymbol: p.tokenSymbol ?? null, reserveUsd: p.reserveUsd ?? null,
    volume24hUsd: p.volume24hUsd ?? null,
    launchpad: p.launchpad ?? null,
  };
}

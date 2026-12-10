// PoolHop insights computed from real snapshots + detected events:
// "today in liquidity" digest, DEX-to-DEX flow, fragmentation leaderboard,
// and graduation watch. Original to PoolHop's spec; every figure is derived
// from captured CoinGecko data and dated. Missing inputs produce nulls and
// honest labels, never invented numbers.

import { fragmentationOf } from "./transform.mjs";
import { zombieLiquidity } from "./aggregates.mjs";

const isNum = (x) => typeof x === "number" && Number.isFinite(x);

// DEX ids that are launchpads / bonding curves rather than AMM DEXes, as
// they appear in CoinGecko pool relationships. Pools here are pre- or
// mid-graduation, which is what the watch list surfaces.
export const LAUNCHPAD_DEXES = Object.freeze([
  "pump-fun", "letsbonk", "moonshot", "boop-fun", "believe", "launchlab",
]);

function latest(snapshots) {
  const sorted = [...(snapshots ?? [])]
    .filter((s) => s && !Number.isNaN(Date.parse(s.capturedAt)))
    .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
  return { sorted, current: sorted[sorted.length - 1] ?? null };
}

// Digest strip: the day in liquidity, from the latest snapshot + events.
export function liquidityDigest(snapshots, events = []) {
  const { sorted, current } = latest(snapshots);
  if (!current) {
    return { status: "waiting-for-live-data", asOf: null, snapshotCount: 0 };
  }
  const pools = current.pools ?? [];
  const known = pools.filter((p) => isNum(p.reserveUsd));
  const trackedReserveUsd = known.reduce((s, p) => s + p.reserveUsd, 0);
  const volume24hUsd = pools.some((p) => isNum(p.volume24hUsd))
    ? pools.reduce((s, p) => s + (p.volume24hUsd ?? 0), 0)
    : null;
  const dexes = new Set(pools.map((p) => p.dex));
  const tokens = new Set(pools.map((p) => p.tokenAddress));
  const capturedMs = Date.parse(current.capturedAt);
  const newPools24h = pools.filter(
    (p) => p.createdAt && capturedMs - Date.parse(p.createdAt) <= 24 * 3600e3
  ).length;
  const zombie = zombieLiquidity(sorted);
  const byKind = {};
  for (const ev of events ?? []) byKind[ev.kind] = (byKind[ev.kind] ?? 0) + 1;
  const biggestMove = [...(events ?? [])]
    .filter((ev) => isNum(ev.amountUsd) || isNum(ev.reserveUsd))
    .sort((a, b) => (b.amountUsd ?? b.reserveUsd) - (a.amountUsd ?? a.reserveUsd))[0] ?? null;

  return {
    status: "live",
    asOf: current.capturedAt,
    cohort: current.cohort ?? null,
    snapshotCount: sorted.length,
    baselineOnly: sorted.length < 2,
    poolCount: pools.length,
    tokenCount: tokens.size,
    dexCount: dexes.size,
    trackedReserveUsd: known.length ? trackedReserveUsd : null,
    knownReservePools: known.length,
    volume24hUsd,
    newPools24h,
    zombieShare: zombie.zombieShare,
    eventsDetected: (events ?? []).length,
    eventsByKind: byKind,
    biggestMove: biggestMove
      ? {
          kind: biggestMove.kind,
          tokenSymbol: biggestMove.tokenSymbol ?? null,
          tokenAddress: biggestMove.tokenAddress,
          fromDex: biggestMove.fromDex ?? null,
          toDex: biggestMove.toDex ?? null,
          amountUsd: biggestMove.amountUsd ?? biggestMove.reserveUsd ?? null,
          detectedAt: biggestMove.detectedAt,
        }
      : null,
  };
}

// DEX-to-DEX flow edges from detected events. Only events with both a
// from and a to DEX form an edge; single-sided adds/removes are counted
// separately so the visual never implies a route that wasn't detected.
export function dexFlow(events = []) {
  const edges = new Map();
  let routed = 0;
  let singleSided = 0;
  for (const ev of events ?? []) {
    const froms = String(ev.fromDex ?? "").split(",").map((d) => d.trim()).filter(Boolean);
    const to = ev.toDex ?? null;
    if (!froms.length || !to) {
      singleSided += 1;
      continue;
    }
    routed += 1;
    for (const from of froms) {
      if (from === to) continue;
      const key = `${from}→${to}`;
      const row = edges.get(key) ?? { from, to, events: 0, reserveUsd: 0, knownReserveEvents: 0 };
      row.events += 1;
      const amount = ev.amountUsd ?? ev.reserveUsd;
      if (isNum(amount)) {
        row.reserveUsd += amount;
        row.knownReserveEvents += 1;
      }
      edges.set(key, row);
    }
  }
  return {
    status: edges.size ? "live" : "insufficient-data",
    routedEvents: routed,
    singleSidedEvents: singleSided,
    edges: [...edges.values()]
      .map((e) => ({ ...e, reserveUsd: e.knownReserveEvents ? e.reserveUsd : null }))
      .sort((a, b) => b.events - a.events || (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0)),
  };
}

// Fragmentation leaderboard: tracked tokens whose liquidity is most split
// across pools/DEXes in the latest snapshot (min. tracked reserve so dust
// shells don't top the list; threshold published in Methodology).
export const FRAGMENTATION_MIN_RESERVE_USD = 25_000;

export function fragmentationBoard(snapshots, limit = 8) {
  const { current } = latest(snapshots);
  if (!current) return { status: "waiting-for-live-data", asOf: null, tokens: [] };
  const byToken = new Map();
  for (const pool of current.pools ?? []) {
    const rows = byToken.get(pool.tokenAddress) ?? [];
    rows.push(pool);
    byToken.set(pool.tokenAddress, rows);
  }
  const tokens = [];
  for (const [tokenAddress, pools] of byToken) {
    if (pools.length < 2) continue;
    const total = pools.reduce((s, p) => s + (p.reserveUsd ?? 0), 0);
    if (total < FRAGMENTATION_MIN_RESERVE_USD) continue;
    const frag = fragmentationOf(pools, total);
    if (frag.effectivePools == null) continue;
    tokens.push({
      tokenAddress,
      tokenSymbol: pools[0].tokenSymbol ?? null,
      totalReserveUsd: total,
      ...frag,
      dexes: [...new Set(pools.map((p) => p.dex))],
    });
  }
  tokens.sort((a, b) => b.effectivePools - a.effectivePools || b.totalReserveUsd - a.totalReserveUsd);
  return {
    status: tokens.length ? "live" : "insufficient-data",
    asOf: current.capturedAt,
    minReserveUsd: FRAGMENTATION_MIN_RESERVE_USD,
    tokens: tokens.slice(0, limit),
  };
}

// Graduation watch: launchpad pools in the latest snapshot, ranked by
// reserve — the tokens closest to (or freshest from) moving house. This is
// an observation list, not a prediction: reserve/volume/age as captured.
export function graduationWatch(snapshots, limit = 8) {
  const { current } = latest(snapshots);
  if (!current) return { status: "waiting-for-live-data", asOf: null, pools: [] };
  const capturedMs = Date.parse(current.capturedAt);
  const pools = (current.pools ?? [])
    .filter((p) => LAUNCHPAD_DEXES.includes(p.dex))
    .map((p) => ({
      tokenAddress: p.tokenAddress,
      tokenSymbol: p.tokenSymbol ?? null,
      dex: p.dex,
      poolAddress: p.address,
      reserveUsd: p.reserveUsd ?? null,
      volume24hUsd: p.volume24hUsd ?? null,
      createdAt: p.createdAt ?? null,
      ageHours: p.createdAt ? Math.max(0, (capturedMs - Date.parse(p.createdAt)) / 3600e3) : null,
      explorerUrl: `https://solscan.io/account/${p.address}`,
    }))
    .sort((a, b) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1));
  return {
    status: pools.length ? "live" : "insufficient-data",
    asOf: current.capturedAt,
    launchpadDexes: LAUNCHPAD_DEXES,
    totalLaunchpadPools: pools.length,
    pools: pools.slice(0, limit),
  };
}

// Time series across snapshots for sparklines: tracked reserve, zombie
// share, and per-DEX reserve share. Points are real captures only.
export function snapshotSeries(snapshots) {
  const { sorted } = latest(snapshots);
  const reserve = [];
  const zombie = [];
  const dexShare = {};
  for (const s of sorted) {
    const pools = s.pools ?? [];
    const known = pools.filter((p) => isNum(p.reserveUsd));
    const total = known.reduce((sum, p) => sum + p.reserveUsd, 0);
    if (known.length) reserve.push({ at: s.capturedAt, value: total });
    const z = zombieLiquidity([s]);
    if (z.zombieShare != null) zombie.push({ at: s.capturedAt, value: z.zombieShare });
    if (total > 0) {
      const byDex = new Map();
      for (const p of known) byDex.set(p.dex, (byDex.get(p.dex) ?? 0) + p.reserveUsd);
      for (const [dex, value] of byDex) {
        (dexShare[dex] ??= []).push({ at: s.capturedAt, value: value / total });
      }
    }
  }
  return { reserve, zombie, dexShare };
}

export function computeInsights(snapshots, events = []) {
  return {
    digest: liquidityDigest(snapshots, events),
    flow: dexFlow(events),
    fragmentation: fragmentationBoard(snapshots),
    graduationWatch: graduationWatch(snapshots),
    series: snapshotSeries(snapshots),
  };
}

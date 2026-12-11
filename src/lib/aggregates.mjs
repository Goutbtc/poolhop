// DEX Share Board + Zombie Liquidity aggregation from snapshot inputs.
//
// Honest-data rules (same as everywhere in PoolHop):
// - Pools with unknown reserve are counted and reported, never treated as $0
//   in a share denominator.
// - A pool is only classified zombie/active when BOTH 24h volume and 24h
//   transaction count are known. Otherwise it is "unclassified" and its
//   reserve is reported separately instead of being silently included.
// - No snapshots / no classified reserve => null shares and a waiting /
//   insufficient-data status, never an invented 0%.
// - Suspicious-reserve pools (see suspicion.mjs) are excluded from every
//   reserve total/share and reported separately with their count and
//   excluded amount, never silently folded in.
import { suspicionOf } from "./suspicion.mjs";

export const ZOMBIE_THRESHOLDS = Object.freeze({
  // Near-zero activity over 24h, both conditions required.
  maxVolume24hUsd: 100,
  maxTxns24h: 5,
  // A pool younger than this (when its creation time is known) has not had
  // a full day to trade, so it is "too young to classify", not a zombie.
  minAgeHours: 24,
});

const isNum = (x) => typeof x === "number" && Number.isFinite(x);

// Dedupe by pool address (cohorts can overlap). First occurrence wins.
function dedupePools(pools) {
  const seen = new Map();
  for (const p of pools ?? []) {
    if (p?.address && !seen.has(p.address)) seen.set(p.address, p);
  }
  return [...seen.values()];
}

function dexTotals(pools) {
  const byDex = new Map();
  let totalReserveUsd = 0;
  let knownReservePools = 0;
  let unknownReservePools = 0;
  let suspiciousPools = 0;
  let suspiciousReserveUsd = 0;
  for (const pool of pools) {
    const dex = pool.dex || "unknown";
    const row = byDex.get(dex) ?? {
      dex,
      reserveUsd: 0,
      poolCount: 0,
      knownReservePools: 0,
      unknownReservePools: 0,
      suspiciousPools: 0,
      suspiciousReserveUsd: 0,
      tokens: new Set(),
    };
    row.poolCount += 1;
    if (pool.tokenAddress) row.tokens.add(pool.tokenAddress);
    if (suspicionOf(pool)) {
      // Shown and counted, but its reserve enters no total or share.
      row.suspiciousPools += 1;
      row.suspiciousReserveUsd += pool.reserveUsd;
      suspiciousPools += 1;
      suspiciousReserveUsd += pool.reserveUsd;
    } else if (isNum(pool.reserveUsd)) {
      row.reserveUsd += pool.reserveUsd;
      row.knownReservePools += 1;
      totalReserveUsd += pool.reserveUsd;
      knownReservePools += 1;
    } else {
      row.unknownReservePools += 1;
      unknownReservePools += 1;
    }
    byDex.set(dex, row);
  }
  return { byDex, totalReserveUsd, knownReservePools, unknownReservePools, suspiciousPools, suspiciousReserveUsd };
}

// Snapshot closest to `targetMs` (before the current one). It may sit on
// either side of the target; the window is only labelled complete when the
// baseline age is close to the window length (see dexShareBoard), otherwise
// the board dates the baseline it actually used.
function baselineSnapshot(sorted, currentMs, targetMs) {
  let best = null;
  let bestDistance = Infinity;
  for (const s of sorted) {
    const t = Date.parse(s.capturedAt);
    if (Number.isNaN(t) || t >= currentMs) continue;
    const distance = Math.abs(t - targetMs);
    if (distance < bestDistance) {
      best = s;
      bestDistance = distance;
    }
  }
  return best;
}

function migrationFlow(events, currentMs, windowMs) {
  const wins = new Map();
  const losses = new Map();
  let counted = 0;
  for (const ev of events ?? []) {
    const t = Date.parse(ev.detectedAt ?? ev.eventAt ?? "");
    if (Number.isNaN(t) || t > currentMs || t <= currentMs - windowMs) continue;
    counted += 1;
    if (ev.toDex) wins.set(ev.toDex, (wins.get(ev.toDex) ?? 0) + 1);
    // detector fromDex can be a comma-joined list for new-pool events.
    // An extra pool on the same DEX is a win for that venue, not also a
    // loss — skip the origin when it is the destination.
    for (const dex of String(ev.fromDex ?? "").split(",").map((d) => d.trim()).filter(Boolean)) {
      if (dex === ev.toDex) continue;
      losses.set(dex, (losses.get(dex) ?? 0) + 1);
    }
  }
  return { wins, losses, counted };
}

/**
 * @param {object[]} snapshots snapshot objects (any order)
 * @param {object[]} [events] detected migration events (detector output)
 */
export function dexShareBoard(snapshots, events = []) {
  const sorted = [...(snapshots ?? [])]
    .filter((s) => s && !Number.isNaN(Date.parse(s.capturedAt)))
    .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
  if (!sorted.length) {
    return {
      status: "waiting-for-live-data",
      asOf: null,
      cohort: null,
      totalReserveUsd: null,
      knownReservePools: 0,
      unknownReservePools: 0,
      suspiciousPools: 0,
      suspiciousReserveUsd: null,
      dexes: [],
      windows: { h24: { baselineAt: null, complete: false }, d7: { baselineAt: null, complete: false } },
    };
  }

  const current = sorted[sorted.length - 1];
  const currentMs = Date.parse(current.capturedAt);
  const pools = dedupePools(current.pools);
  const totals = dexTotals(pools);

  const windows = {};
  const baselines = {};
  for (const [key, windowMs] of [["h24", 24 * 3600e3], ["d7", 7 * 24 * 3600e3]]) {
    const base = baselineSnapshot(sorted, currentMs, currentMs - windowMs);
    baselines[key] = base ? dexTotals(dedupePools(base.pools)) : null;
    windows[key] = {
      baselineAt: base?.capturedAt ?? null,
      // Complete only when the baseline age is close to the window length
      // (within 6h or 25% of the window, whichever is larger). An 8-day-old
      // baseline is not a 24h change and must not be labelled as one.
      complete: base
        ? Math.abs(currentMs - Date.parse(base.capturedAt) - windowMs) <=
          Math.max(6 * 3600e3, windowMs * 0.25)
        : false,
      migrationEvents: migrationFlow(events, currentMs, windowMs).counted,
    };
  }
  const flow24 = migrationFlow(events, currentMs, 24 * 3600e3);
  const flow7 = migrationFlow(events, currentMs, 7 * 24 * 3600e3);

  const dexNames = new Set([
    ...totals.byDex.keys(),
    ...(baselines.h24?.byDex.keys() ?? []),
    ...(baselines.d7?.byDex.keys() ?? []),
    ...flow24.wins.keys(), ...flow24.losses.keys(),
    ...flow7.wins.keys(), ...flow7.losses.keys(),
  ]);

  const change = (key, dex, row) => {
    const base = baselines[key];
    if (!base) return { reserveChangeUsd: null, reserveChangePct: null, shareChangePp: null };
    const baseRow = base.byDex.get(dex);
    const baseReserve = baseRow?.reserveUsd ?? 0;
    const share = totals.totalReserveUsd > 0 ? row.reserveUsd / totals.totalReserveUsd : null;
    const baseShare = base.totalReserveUsd > 0 ? baseReserve / base.totalReserveUsd : null;
    return {
      reserveChangeUsd: row.reserveUsd - baseReserve,
      reserveChangePct: baseReserve > 0 ? ((row.reserveUsd - baseReserve) / baseReserve) * 100 : null,
      shareChangePp: share != null && baseShare != null ? (share - baseShare) * 100 : null,
    };
  };

  const dexes = [...dexNames].map((dex) => {
    const row = totals.byDex.get(dex) ?? {
      dex, reserveUsd: 0, poolCount: 0, knownReservePools: 0, unknownReservePools: 0,
      suspiciousPools: 0, suspiciousReserveUsd: 0, tokens: new Set(),
    };
    return {
      dex,
      reserveUsd: row.knownReservePools ? row.reserveUsd : null,
      share: totals.totalReserveUsd > 0 && row.knownReservePools
        ? row.reserveUsd / totals.totalReserveUsd
        : null,
      poolCount: row.poolCount,
      tokenCount: row.tokens.size,
      knownReservePools: row.knownReservePools,
      unknownReservePools: row.unknownReservePools,
      suspiciousPools: row.suspiciousPools,
      suspiciousReserveUsd: row.suspiciousPools ? row.suspiciousReserveUsd : null,
      h24: {
        ...change("h24", dex, row),
        migrationWins: flow24.wins.get(dex) ?? 0,
        migrationLosses: flow24.losses.get(dex) ?? 0,
      },
      d7: {
        ...change("d7", dex, row),
        migrationWins: flow7.wins.get(dex) ?? 0,
        migrationLosses: flow7.losses.get(dex) ?? 0,
      },
    };
  }).sort((a, b) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1));

  return {
    status: totals.knownReservePools ? "live" : "insufficient-data",
    asOf: current.capturedAt,
    cohort: current.cohort ?? null,
    totalReserveUsd: totals.knownReservePools ? totals.totalReserveUsd : null,
    knownReservePools: totals.knownReservePools,
    unknownReservePools: totals.unknownReservePools,
    suspiciousPools: totals.suspiciousPools,
    suspiciousReserveUsd: totals.suspiciousPools ? totals.suspiciousReserveUsd : null,
    dexes,
    windows,
  };
}

export function classifyPool(pool, capturedAt, thresholds = ZOMBIE_THRESHOLDS) {
  if (suspicionOf(pool)) return "suspicious"; // excluded from classified reserve
  if (!isNum(pool?.reserveUsd)) return "unclassified"; // unknown reserve
  if (!isNum(pool.volume24hUsd) || !isNum(pool.txns24h)) return "unclassified";
  const createdMs = pool.createdAt ? Date.parse(pool.createdAt) : NaN;
  const capturedMs = Date.parse(capturedAt ?? "");
  if (!Number.isNaN(createdMs) && !Number.isNaN(capturedMs) &&
      capturedMs - createdMs < thresholds.minAgeHours * 3600e3) {
    return "too-young";
  }
  return pool.volume24hUsd <= thresholds.maxVolume24hUsd &&
    pool.txns24h <= thresholds.maxTxns24h
    ? "zombie"
    : "active";
}

/**
 * Zombie Liquidity from the latest snapshot. Headline share is zombie
 * reserve / classified (zombie + active) reserve; unclassified and
 * too-young reserve are reported alongside, never folded in silently.
 */
export function zombieLiquidity(snapshots, thresholds = ZOMBIE_THRESHOLDS) {
  const sorted = [...(snapshots ?? [])]
    .filter((s) => s && !Number.isNaN(Date.parse(s.capturedAt)))
    .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
  if (!sorted.length) {
    return {
      status: "waiting-for-live-data",
      asOf: null,
      cohort: null,
      thresholds,
      zombieReserveUsd: null,
      classifiedReserveUsd: null,
      zombieShare: null,
      zombiePools: 0,
      activePools: 0,
      unclassifiedPools: 0,
      unclassifiedReserveUsd: null,
      tooYoungPools: 0,
      suspiciousPools: 0,
      suspiciousReserveUsd: null,
      byDex: [],
    };
  }

  const current = sorted[sorted.length - 1];
  const pools = dedupePools(current.pools);
  const byDex = new Map();
  const totals = {
    zombieReserveUsd: 0, activeReserveUsd: 0, unclassifiedReserveUsd: 0,
    zombiePools: 0, activePools: 0, unclassifiedPools: 0, tooYoungPools: 0,
    suspiciousPools: 0, suspiciousReserveUsd: 0,
    knownUnclassifiedReserve: false,
  };

  for (const pool of pools) {
    const dex = pool.dex || "unknown";
    const row = byDex.get(dex) ?? {
      dex, zombieReserveUsd: 0, activeReserveUsd: 0, unclassifiedReserveUsd: 0,
      zombiePools: 0, activePools: 0, unclassifiedPools: 0, tooYoungPools: 0,
      suspiciousPools: 0, suspiciousReserveUsd: 0,
      knownUnclassifiedReserve: false,
    };
    const cls = classifyPool(pool, current.capturedAt, thresholds);
    if (cls === "suspicious") {
      row.suspiciousPools += 1;
      row.suspiciousReserveUsd += pool.reserveUsd;
      totals.suspiciousPools += 1;
      totals.suspiciousReserveUsd += pool.reserveUsd;
    } else if (cls === "zombie" || cls === "active") {
      row[`${cls}ReserveUsd`] += pool.reserveUsd;
      row[`${cls}Pools`] += 1;
      totals[`${cls}ReserveUsd`] += pool.reserveUsd;
      totals[`${cls}Pools`] += 1;
    } else if (cls === "too-young") {
      row.tooYoungPools += 1;
      totals.tooYoungPools += 1;
    } else {
      row.unclassifiedPools += 1;
      totals.unclassifiedPools += 1;
      if (isNum(pool.reserveUsd)) {
        row.unclassifiedReserveUsd += pool.reserveUsd;
        row.knownUnclassifiedReserve = true;
        totals.unclassifiedReserveUsd += pool.reserveUsd;
        totals.knownUnclassifiedReserve = true;
      }
    }
    byDex.set(dex, row);
  }

  const classifiedReserveUsd = totals.zombieReserveUsd + totals.activeReserveUsd;
  const finish = (r) => {
    const classified = r.zombieReserveUsd + r.activeReserveUsd;
    return {
      dex: r.dex,
      zombieReserveUsd: r.zombiePools || r.activePools ? r.zombieReserveUsd : null,
      classifiedReserveUsd: r.zombiePools || r.activePools ? classified : null,
      zombieShare: classified > 0 ? r.zombieReserveUsd / classified : null,
      zombiePools: r.zombiePools,
      activePools: r.activePools,
      unclassifiedPools: r.unclassifiedPools,
      unclassifiedReserveUsd: r.knownUnclassifiedReserve ? r.unclassifiedReserveUsd : null,
      tooYoungPools: r.tooYoungPools,
      suspiciousPools: r.suspiciousPools,
      suspiciousReserveUsd: r.suspiciousPools ? r.suspiciousReserveUsd : null,
    };
  };

  return {
    status: classifiedReserveUsd > 0 ? "live" : "insufficient-data",
    asOf: current.capturedAt,
    cohort: current.cohort ?? null,
    thresholds,
    zombieReserveUsd: totals.zombiePools || totals.activePools ? totals.zombieReserveUsd : null,
    classifiedReserveUsd: totals.zombiePools || totals.activePools ? classifiedReserveUsd : null,
    zombieShare: classifiedReserveUsd > 0 ? totals.zombieReserveUsd / classifiedReserveUsd : null,
    zombiePools: totals.zombiePools,
    activePools: totals.activePools,
    unclassifiedPools: totals.unclassifiedPools,
    unclassifiedReserveUsd: totals.knownUnclassifiedReserve ? totals.unclassifiedReserveUsd : null,
    tooYoungPools: totals.tooYoungPools,
    suspiciousPools: totals.suspiciousPools,
    suspiciousReserveUsd: totals.suspiciousPools ? totals.suspiciousReserveUsd : null,
    byDex: [...byDex.values()].map(finish)
      .sort((a, b) => (b.classifiedReserveUsd ?? -1) - (a.classifiedReserveUsd ?? -1)),
  };
}

export function aggregateBoards(snapshots, events = []) {
  return {
    dexShare: dexShareBoard(snapshots, events),
    zombie: zombieLiquidity(snapshots),
  };
}

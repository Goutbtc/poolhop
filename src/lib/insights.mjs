// PoolHop insights computed from real snapshots + detected events:
// "today in liquidity" digest, DEX-to-DEX flow, fragmentation leaderboard,
// and graduation watch. Original to PoolHop's spec; every figure is derived
// from captured CoinGecko data and dated. Missing inputs produce nulls and
// honest labels, never invented numbers.

import { fragmentationOf } from "./transform.mjs";
import { zombieLiquidity } from "./aggregates.mjs";
import { suspicionOf, summarizeSuspicious, countablePools } from "./suspicion.mjs";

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
  // Suspicious-reserve pools are excluded from every digest total and
  // reported separately (count + excluded amount) in the return below.
  const known = countablePools(pools);
  const suspicious = summarizeSuspicious(pools);
  const trackedReserveUsd = known.reduce((s, p) => s + p.reserveUsd, 0);
  const volume24hUsd = known.some((p) => isNum(p.volume24hUsd))
    ? known.reduce((s, p) => s + (p.volume24hUsd ?? 0), 0)
    : null;
  const txns24h = known.some((p) => isNum(p.txns24h))
    ? known.reduce((s, p) => s + (p.txns24h ?? 0), 0)
    : null;
  const dexes = new Set(pools.map((p) => p.dex));
  const tokens = new Set(pools.map((p) => p.tokenAddress));
  const capturedMs = Date.parse(current.capturedAt);
  const newPools24h = pools.filter((p) => {
    const age = capturedMs - Date.parse(p.createdAt ?? "");
    return Number.isFinite(age) && age >= 0 && age <= 24 * 3600e3;
  }).length;
  const zombie = zombieLiquidity(sorted);
  const byKind = {};
  for (const ev of events ?? []) byKind[ev.kind] = (byKind[ev.kind] ?? 0) + 1;
  const biggestOf = (list) => [...list]
    .filter((ev) => isNum(ev.amountUsd) || isNum(ev.reserveUsd))
    .sort((a, b) => (b.amountUsd ?? b.reserveUsd) - (a.amountUsd ?? a.reserveUsd))[0] ?? null;
  const biggestMove = biggestOf(events ?? []);
  // "Today" is the WAT calendar day of the latest snapshot, so the daily
  // recap never credits yesterday's moves to today.
  const watDay = (iso) => {
    const t = Date.parse(iso ?? "");
    if (Number.isNaN(t)) return null;
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(t));
  };
  const todayKey = watDay(current.capturedAt);
  const todayEvents = (events ?? []).filter((ev) => watDay(ev.detectedAt ?? ev.eventAt) === todayKey);
  const biggestMoveToday = biggestOf(todayEvents);
  const moveShape = (move) => move ? {
    kind: move.kind,
    tokenSymbol: move.tokenSymbol ?? null,
    tokenAddress: move.tokenAddress,
    fromDex: move.fromDex ?? null,
    toDex: move.toDex ?? null,
    amountUsd: move.amountUsd ?? move.reserveUsd ?? null,
    suspicion: move.suspicion ?? null,
    detectedAt: move.detectedAt,
  } : null;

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
    suspiciousPools: suspicious.suspiciousPools,
    suspiciousReserveUsd: suspicious.suspiciousReserveUsd,
    volume24hUsd,
    txns24h,
    newPools24h,
    zombieShare: zombie.zombieShare,
    eventsDetected: (events ?? []).length,
    eventsToday: todayEvents.length,
    eventsByKind: byKind,
    biggestMove: moveShape(biggestMove),
    biggestMoveToday: moveShape(biggestMoveToday),
  };
}

// DEX-to-DEX flow edges from detected events. Only events with both a
// from and a to DEX form an edge; single-sided adds/removes and extra
// pools on the same DEX are counted separately so the visual never
// implies a route that wasn't detected.
export function dexFlow(events = []) {
  const edges = new Map();
  let routed = 0;
  let singleSided = 0;
  let sameDex = 0;
  let suspiciousEvents = 0;
  for (const ev of events ?? []) {
    const froms = String(ev.fromDex ?? "").split(",").map((d) => d.trim()).filter(Boolean);
    const to = ev.toDex ?? null;
    if (!froms.length || !to) {
      singleSided += 1;
      continue;
    }
    if (froms.length === 1 && froms[0] === to) {
      sameDex += 1;
      continue;
    }
    routed += 1;
    if (ev.suspicion) suspiciousEvents += 1;
    for (const from of froms) {
      if (from === to) continue;
      const key = `${from}→${to}`;
      const row = edges.get(key) ?? { from, to, events: 0, reserveUsd: 0, knownReserveEvents: 0, suspiciousEvents: 0 };
      row.events += 1;
      if (ev.suspicion) row.suspiciousEvents += 1;
      const amount = ev.amountUsd ?? ev.reserveUsd;
      // Flagged amounts never size a ribbon; the event still counts.
      if (isNum(amount) && !ev.suspicion) {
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
    sameDexEvents: sameDex,
    suspiciousEvents,
    edges: [...edges.values()]
      .map((e) => ({ ...e, reserveUsd: e.knownReserveEvents ? e.reserveUsd : null }))
      .sort((a, b) => b.events - a.events || (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0)),
  };
}

// Fragmentation leaderboard: tracked tokens whose liquidity is most split
// across pools/DEXes in the latest snapshot (min. tracked reserve so dust
// shells don't top the list; threshold published in Methodology).
export const FRAGMENTATION_MIN_RESERVE_USD = 25_000;

export function fragmentationBoard(snapshots, limit = 12) {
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
    const countable = countablePools(pools);
    const total = countable.reduce((s, p) => s + p.reserveUsd, 0);
    if (total < FRAGMENTATION_MIN_RESERVE_USD) continue;
    const frag = fragmentationOf(countable, total);
    if (frag.effectivePools == null) continue;
    const top = [...pools].sort((a, b) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1))[0];
    const sum = (key) => pools.some((p) => isNum(p[key]))
      ? pools.reduce((s, p) => s + (p[key] ?? 0), 0) : null;
    tokens.push({
      tokenAddress,
      tokenSymbol: top.tokenSymbol ?? pools[0].tokenSymbol ?? null,
      quoteSymbol: top.quoteSymbol ?? null,
      poolName: top.poolName ?? null,
      totalReserveUsd: total,
      volume24hUsd: sum("volume24hUsd"),
      txns24h: sum("txns24h"),
      priceUsd: top.priceUsd ?? null,
      priceChangePct: top.priceChangePct ?? null,
      fdvUsd: top.fdvUsd ?? null,
      marketCapUsd: top.marketCapUsd ?? null,
      topPoolDex: top.dex,
      topPoolAddress: top.address,
      topPoolCreatedAt: top.createdAt ?? null,
      suspiciousPools: summarizeSuspicious(pools).suspiciousPools,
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
export function graduationWatch(snapshots, limit = 12) {
  const { current } = latest(snapshots);
  if (!current) return { status: "waiting-for-live-data", asOf: null, pools: [] };
  const capturedMs = Date.parse(current.capturedAt);
  const pools = (current.pools ?? [])
    .filter((p) => LAUNCHPAD_DEXES.includes(p.dex))
    .map((p) => ({
      tokenAddress: p.tokenAddress,
      tokenSymbol: p.tokenSymbol ?? null,
      quoteSymbol: p.quoteSymbol ?? null,
      poolName: p.poolName ?? null,
      dex: p.dex,
      poolAddress: p.address,
      reserveUsd: p.reserveUsd ?? null,
      volume24hUsd: p.volume24hUsd ?? null,
      volume1hUsd: p.volume1hUsd ?? null,
      txns24h: p.txns24h ?? null,
      uniqueTraders24h: p.uniqueTraders24h ?? null,
      priceUsd: p.priceUsd ?? null,
      priceChangePct: p.priceChangePct ?? null,
      fdvUsd: p.fdvUsd ?? null,
      marketCapUsd: p.marketCapUsd ?? null,
      createdAt: p.createdAt ?? null,
      suspicion: suspicionOf(p),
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
    const known = countablePools(pools);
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
  // Cap sparkline payload: by freeze there are ~480 snapshots and this
  // rides every 60s poll. Last 200 points keep the shape, bound the bytes.
  const cap = (arr) => arr.slice(-200);
  return {
    reserve: cap(reserve), zombie: cap(zombie),
    dexShare: Object.fromEntries(Object.entries(dexShare).map(([k, v]) => [k, cap(v)])),
  };
}

// Market board: the tracked pools as a dense ranked table, DexScreener
// style, from the latest snapshot only. Cohort tags (top/trending/new)
// come from capture provenance, so the Trending/New pills filter on how
// CoinGecko itself surfaced the pool — never on an invented score.
export function marketBoard(snapshots) {
  const { current } = latest(snapshots);
  if (!current) return { status: "waiting-for-live-data", asOf: null, pools: [] };
  const capturedMs = Date.parse(current.capturedAt);
  const pools = (current.pools ?? []).map((p) => ({
    poolAddress: p.address,
    tokenAddress: p.tokenAddress,
    tokenSymbol: p.tokenSymbol ?? null,
    quoteSymbol: p.quoteSymbol ?? null,
    poolName: p.poolName ?? null,
    dex: p.dex,
    cohorts: p.sourceCohorts ?? [],
    reserveUsd: p.reserveUsd ?? null,
    volume24hUsd: p.volume24hUsd ?? null,
    volume1hUsd: p.volume1hUsd ?? null,
    volume6hUsd: p.volume6hUsd ?? null,
    txns24h: p.txns24h ?? null,
    txns1h: p.txns1h ?? null,
    uniqueTraders24h: p.uniqueTraders24h ?? null,
    priceUsd: p.priceUsd ?? null,
    priceChangePct: p.priceChangePct ?? null,
    fdvUsd: p.fdvUsd ?? null,
    marketCapUsd: p.marketCapUsd ?? null,
    createdAt: p.createdAt ?? null,
    suspicion: suspicionOf(p),
    ageHours: p.createdAt ? Math.max(0, (capturedMs - Date.parse(p.createdAt)) / 3600e3) : null,
    explorerUrl: `https://solscan.io/account/${p.address}`,
  }));
  const countable = pools.filter((p) => !p.suspicion);
  const sum = (key) => countable.some((p) => isNum(p[key]))
    ? countable.reduce((s, p) => s + (p[key] ?? 0), 0) : null;
  return {
    status: pools.length ? "live" : "insufficient-data",
    asOf: current.capturedAt,
    cohort: current.cohort ?? null,
    poolCount: pools.length,
    volume24hUsd: sum("volume24hUsd"),
    txns24h: sum("txns24h"),
    pools,
  };
}

export function computeInsights(snapshots, events = []) {
  return {
    digest: liquidityDigest(snapshots, events),
    flow: dexFlow(events),
    fragmentation: fragmentationBoard(snapshots),
    graduationWatch: graduationWatch(snapshots),
    market: marketBoard(snapshots),
    series: snapshotSeries(snapshots),
  };
}

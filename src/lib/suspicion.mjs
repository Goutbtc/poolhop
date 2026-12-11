// Suspicious-reserve guard.
//
// Why: on 2026-12-11 a brand-new BCH/USDT pool entered the cohort claiming
// $903.8M reserve against $299 of 24h volume (2 trades). CoinGecko's API
// returned that figure faithfully, but counting it took tracked reserve
// from ~$140M to $1.04B. Pools like that — huge stated reserve, almost no
// real trading — are almost certainly inflated (a fake token priced by
// nobody). PoolHop still shows them, labelled, but keeps them out of
// every total so one bad pool cannot poison the boards.
//
// Rule (published in Methodology + README): a pool is flagged
// "Suspicious reserve" when BOTH hold:
//   reserve >= $1,000,000, and
//   24h volume < 0.1% of reserve.
// Threshold check against captured data (2026-12-10/11 snapshots): among
// pools with reserve >= $1M in the latest snapshot, the quietest legit
// pool still traded ~0.5% of its reserve in 24h — 5x above the line —
// while the inflated pools sat under 0.01%. Unknown volume never flags:
// missing data is "unknown", not suspicious. The label says "likely
// inflated", never "scam": this is a sanity check, not proof.

export const SUSPICION_THRESHOLDS = Object.freeze({
  minReserveUsd: 1_000_000,
  maxVolumeShareOfReserve: 0.001, // 0.1%
});

export const SUSPICION_LABEL = "Suspicious reserve";
export const SUSPICION_REASON =
  "Reserve far above trading activity — likely inflated. Excluded from totals.";

const isNum = (x) => typeof x === "number" && Number.isFinite(x);

/**
 * Returns null for a normal pool, or the flag object every surface shows.
 * Accepts any pool-shaped object with reserveUsd / volume24hUsd.
 */
export function suspicionOf(pool, thresholds = SUSPICION_THRESHOLDS) {
  if (!pool || !isNum(pool.reserveUsd) || !isNum(pool.volume24hUsd)) return null;
  if (pool.reserveUsd < thresholds.minReserveUsd) return null;
  const share = pool.volume24hUsd / pool.reserveUsd;
  if (share >= thresholds.maxVolumeShareOfReserve) return null;
  return {
    flagged: true,
    label: SUSPICION_LABEL,
    reason: SUSPICION_REASON,
    reserveUsd: pool.reserveUsd,
    volume24hUsd: pool.volume24hUsd,
    volumeShareOfReserve: share,
  };
}

export const isSuspicious = (pool, thresholds) => suspicionOf(pool, thresholds) != null;

// Count + excluded reserve for a pool list, for honest digest/board notes.
export function summarizeSuspicious(pools, thresholds = SUSPICION_THRESHOLDS) {
  const flagged = (pools ?? []).filter((p) => isSuspicious(p, thresholds));
  return {
    suspiciousPools: flagged.length,
    suspiciousReserveUsd: flagged.length
      ? flagged.reduce((s, p) => s + p.reserveUsd, 0)
      : null,
  };
}

// Pools that may enter reserve totals (known reserve, not flagged).
export function countablePools(pools, thresholds = SUSPICION_THRESHOLDS) {
  return (pools ?? []).filter((p) => isNum(p?.reserveUsd) && !isSuspicious(p, thresholds));
}

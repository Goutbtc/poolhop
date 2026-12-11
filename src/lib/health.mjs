// Liquidity Health Score (0–100), transparent and published.
//
// Components (max points): Consolidation 25, Depth 20, Activity 20,
// Holder structure 15, Safety 20. Every component reports its raw inputs.
// Missing input => component is "no data", the total is renormalised over
// the components that do have data, and the score is labelled partial.
// Nothing is imputed silently.

const clamp01 = (x) => Math.min(1, Math.max(0, x));

function component(key, label, max, fraction, detail) {
  if (fraction == null || Number.isNaN(fraction)) {
    return { key, label, max, points: null, status: "no data", detail };
  }
  return { key, label, max, points: Math.round(clamp01(fraction) * max * 10) / 10, status: "scored", detail };
}

/**
 * Inputs (all optional; null/undefined = no data):
 * {
 *   pools: [{ reserveUsd }],            // token's tracked pools
 *   totalReserveUsd, fdvUsd,
 *   volume24hUsd, buyers24h, sellers24h,
 *   holderCountChange7dPct, top10HolderShare,   // share 0..1
 *   gtScore,                            // 0..100
 *   mintAuthorityOff, freezeAuthorityOff, honeypot, // booleans
 *   developerHoldingShare               // 0..1
 * }
 */
export function liquidityHealthScore(input = {}) {
  const pools = (input.pools ?? []).filter((p) => typeof p.reserveUsd === "number");
  const totalReserve =
    input.totalReserveUsd ?? (pools.length ? pools.reduce((a, p) => a + p.reserveUsd, 0) : null);

  // Consolidation (25): top-pool share of tracked reserve.
  let consolidation = null, consolidationDetail = "pool reserves unavailable";
  if (pools.length && totalReserve > 0) {
    const topShare = Math.max(...pools.map((p) => p.reserveUsd)) / totalReserve;
    consolidation = clamp01((topShare - 0.2) / 0.8);
    consolidationDetail = `top pool holds ${(topShare * 100).toFixed(1)}% of tracked reserve across ${pools.length} pool(s)`;
  }

  // Depth (20): reserve/FDV ratio, log-scaled between 0.1% and 20%.
  let depth = null, depthDetail = "reserve or FDV unavailable";
  if (totalReserve != null && input.fdvUsd > 0) {
    const ratio = totalReserve / input.fdvUsd;
    depth = clamp01(Math.log10(ratio / 0.001) / Math.log10(0.2 / 0.001));
    depthDetail = `reserve/FDV = ${(ratio * 100).toFixed(2)}%`;
  }

  // Activity (20): 24h turnover (volume/reserve) + buyer/seller balance.
  let activity = null, activityDetail = "volume or reserve unavailable";
  if (input.volume24hUsd != null && totalReserve > 0) {
    const turnover = input.volume24hUsd / totalReserve;
    const turnoverScore = clamp01(turnover / 0.5); // 50% daily turnover = full
    let balanceScore = null;
    if (input.buyers24h != null && input.sellers24h != null && input.buyers24h + input.sellers24h > 0) {
      balanceScore = 1 - Math.abs(input.buyers24h - input.sellers24h) / (input.buyers24h + input.sellers24h);
    }
    activity = balanceScore == null ? turnoverScore : 0.7 * turnoverScore + 0.3 * balanceScore;
    activityDetail = `24h turnover ${(turnover * 100).toFixed(1)}% of reserve` +
      (balanceScore == null ? "; buyer/seller split unavailable" : `; buyer share ${((input.buyers24h / (input.buyers24h + input.sellers24h)) * 100).toFixed(0)}%`);
  }

  // Holder structure (15): 7d holder trend + top-10 concentration penalty.
  let holders = null, holdersDetail = "holder data unavailable";
  {
    const parts = [];
    if (input.holderCountChange7dPct != null)
      parts.push(clamp01(0.5 + input.holderCountChange7dPct / 100)); // -50%..+50% maps 0..1
    if (input.top10HolderShare != null)
      parts.push(clamp01(1 - Math.max(0, input.top10HolderShare - 0.2) / 0.6));
    if (parts.length) {
      holders = parts.reduce((a, b) => a + b, 0) / parts.length;
      holdersDetail = [
        input.holderCountChange7dPct != null ? `holders ${input.holderCountChange7dPct >= 0 ? "+" : ""}${input.holderCountChange7dPct}% in 7d` : null,
        input.top10HolderShare != null ? `top 10 hold ${(input.top10HolderShare * 100).toFixed(1)}%` : null,
      ].filter(Boolean).join("; ");
    }
  }

  // Safety (20): GT score + authority/honeypot/developer flags.
  let safety = null, safetyDetail = "safety data unavailable";
  {
    const parts = [];
    const notes = [];
    if (input.gtScore != null) { parts.push(clamp01(input.gtScore / 100)); notes.push(`GT score ${input.gtScore.toFixed(1)}/100`); }
    if (input.mintAuthorityOff != null) { parts.push(input.mintAuthorityOff ? 1 : 0); notes.push(`mint authority ${input.mintAuthorityOff ? "off" : "ON"}`); }
    if (input.freezeAuthorityOff != null) { parts.push(input.freezeAuthorityOff ? 1 : 0); notes.push(`freeze authority ${input.freezeAuthorityOff ? "off" : "ON"}`); }
    if (input.honeypot != null) { parts.push(input.honeypot ? 0 : 1); notes.push(input.honeypot ? "honeypot flag" : "no honeypot flag"); }
    if (input.developerHoldingShare != null) {
      parts.push(clamp01(1 - input.developerHoldingShare / 0.2));
      notes.push(`developer holds ${(input.developerHoldingShare * 100).toFixed(1)}%`);
    }
    if (parts.length) {
      safety = parts.reduce((a, b) => a + b, 0) / parts.length;
      safetyDetail = notes.join("; ");
    }
  }

  const components = [
    component("consolidation", "Consolidation", 25, consolidation, consolidationDetail),
    component("depth", "Depth", 20, depth, depthDetail),
    component("activity", "Activity", 20, activity, activityDetail),
    component("holders", "Holder structure", 15, holders, holdersDetail),
    component("safety", "Safety", 20, safety, safetyDetail),
  ];

  const scored = components.filter((c) => c.points != null);
  const maxAvailable = scored.reduce((a, c) => a + c.max, 0);
  const earned = scored.reduce((a, c) => a + c.points, 0);
  // Partial also when a caller names missing sub-inputs inside a scored
  // component (e.g. holder trend absent but top-10 present).
  const partial = scored.length < components.length || (input.missingInputs?.length ?? 0) > 0;
  const score = maxAvailable > 0 ? Math.round((earned / maxAvailable) * 1000) / 10 : null;

  const suspiciousPoolCount = input.suspiciousPoolCount ?? 0;
  return {
    score, // 0–100, or null when nothing could be scored
    partial,
    label: (score == null ? "insufficient data" : partial ? "partial score — some inputs missing" : "full score") +
      (suspiciousPoolCount
        ? `; ${suspiciousPoolCount} suspicious-reserve pool(s) excluded from the score inputs`
        : ""),
    suspiciousPoolCount,
    components,
  };
}

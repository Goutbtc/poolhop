// Pure layout/copy helpers for event cards. Kept dependency-free so the
// browser, share-card builder, and unit tests all use the same rules.

export function isSameDexRoute(fromDex, toDex) {
  return Boolean(fromDex && toDex && fromDex === toDex);
}

// A second pool on the venue a token already trades on is not a hop
// between DEXes. Say that plainly instead of drawing "pumpswap → pumpswap".
export function routeDescription(fromDex, toDex, arrow = " → ") {
  if (isSameDexRoute(fromDex, toDex)) return `Another pool on ${toDex}`;
  if (fromDex && toDex) return `${fromDex}${arrow}${toDex}`;
  return fromDex ?? toDex ?? null;
}

// Before/after dumbbell geometry. The dots move with the figures, but the
// labels are anchored to opposite ends of the track. That separation is
// the point: when before and after are close, dot-relative labels collide
// (the RUMORS card: $40.0k before / $52.5k after overlapped). End-anchored
// labels cannot collide at any value ratio or card width, because the
// formatted figures are short and each owns its half of the track.
export function dumbbellLayout(before, after, width = 260) {
  if (!Number.isFinite(before) || !Number.isFinite(after) || before <= 0 || after <= 0) {
    return null;
  }
  const trackStart = 8;
  const trackEnd = width - 8;
  const max = Math.max(before, after);
  const x = (value) => trackStart + (value / max) * (trackEnd - trackStart);
  return {
    width,
    trackStart,
    trackEnd,
    beforeX: x(before),
    afterX: x(after),
    beforeLabel: { x: trackStart, anchor: "start" },
    afterLabel: { x: trackEnd, anchor: "end" },
  };
}

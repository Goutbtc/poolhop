// Live-update helpers, shared verbatim with the browser. Pure functions:
// no fetching, no timers, no data of their own. The countdown is only an
// estimate from the capture interval — numbers in the app change only
// when a real new snapshot arrives.

export const POLL_INTERVAL_MS = 60_000;
// With SSE connected, polling is only a safety net.
export const FALLBACK_POLL_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_CAPTURE_INTERVAL_MINUTES = 15;

/** Stable identity for a detected event (detector emits no id field). */
export function eventKey(ev) {
  if (!ev) return "";
  const evidence = (ev.evidence ?? [])
    .map((e) => e.txHash ?? e.poolAddress ?? "")
    .join(",");
  return [
    ev.kind ?? "",
    ev.tokenAddress ?? "",
    ev.detectedAt ?? "",
    ev.fromDex ?? "",
    ev.toDex ?? "",
    ev.amountUsd ?? "",
    ev.reserveUsd ?? "",
    evidence,
  ].join("|");
}

/**
 * Split events into genuinely new ones vs already seen.
 * `seen` is a Set of eventKeys from earlier polls, or null on first load
 * (nothing counts as new then — the whole feed is not "new").
 * Returns { fresh: Set<key>, seen: Set<key> } with seen updated.
 */
export function diffNewEvents(seen, events) {
  const keys = (events ?? []).map(eventKey);
  if (seen == null) return { fresh: new Set(), seen: new Set(keys) };
  const fresh = new Set(keys.filter((k) => !seen.has(k)));
  return { fresh, seen: new Set([...seen, ...keys]) };
}

/** Median gap in minutes between snapshot timestamps, or null. */
export function medianIntervalMinutes(timesMs) {
  const times = [...(timesMs ?? [])].filter(Number.isFinite).sort((a, b) => a - b);
  if (times.length < 2) return null;
  const gaps = times.slice(1).map((t, i) => (t - times[i]) / 60000).sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

/**
 * Next-capture estimate: latest snapshot + interval.
 * state: "unknown" (no snapshot yet), "waiting" (counting down),
 * "due" (interval passed; a capture should land any moment).
 */
export function nextCapture(latestSnapshotAt, intervalMinutes, nowMs) {
  const latest = Date.parse(latestSnapshotAt ?? "");
  const interval = intervalMinutes > 0 ? intervalMinutes : DEFAULT_CAPTURE_INTERVAL_MINUTES;
  if (!Number.isFinite(latest)) return { state: "unknown", dueAt: null, remainingMs: null };
  const dueAt = latest + interval * 60_000;
  const remainingMs = dueAt - nowMs;
  return remainingMs > 0
    ? { state: "waiting", dueAt, remainingMs }
    : { state: "due", dueAt, remainingMs: 0 };
}

export function formatCountdown(remainingMs) {
  if (typeof remainingMs !== "number" || remainingMs < 0) return "—";
  const totalSec = Math.ceil(remainingMs / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** "12S AGO" / "3M 04S AGO" style age for the last successful poll. */
export function formatUpdatedAgo(lastOkMs, nowMs) {
  if (!Number.isFinite(lastOkMs)) return "—";
  const sec = Math.max(0, Math.floor((nowMs - lastOkMs) / 1000));
  if (sec < 60) return `${sec}S AGO`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}M ${String(sec % 60).padStart(2, "0")}S AGO`;
  return `${Math.floor(m / 60)}H ${String(m % 60).padStart(2, "0")}M AGO`;
}

/** Poll delay: 60s normally, doubling on consecutive failures, cap 5 min. */
export function pollDelayMs(consecutiveFailures, { sseConnected = false } = {}) {
  if (sseConnected && (!consecutiveFailures || consecutiveFailures < 1)) {
    return FALLBACK_POLL_INTERVAL_MS;
  }
  if (!consecutiveFailures || consecutiveFailures < 1) return POLL_INTERVAL_MS;
  return Math.min(5 * 60_000, POLL_INTERVAL_MS * 2 ** (consecutiveFailures - 1));
}

/**
 * Migration-feed scroll window behaviour when fresh events land.
 * At (or near) the top, new cards are already in view: stay pinned to
 * the top. Scrolled down reading older moves, never yank the reader —
 * count the fresh events as pending and show a "new moves" pill instead.
 * Pure so the browser wiring and the unit tests share the rule.
 */
export const FEED_SCROLL_TOP_THRESHOLD_PX = 24;

export function feedScrollDecision({ scrollTop = 0, freshCount = 0, pendingNewCount = 0 } = {}) {
  const fresh = Math.max(0, Math.floor(freshCount) || 0);
  const pending = Math.max(0, Math.floor(pendingNewCount) || 0);
  const atTop = !(scrollTop > FEED_SCROLL_TOP_THRESHOLD_PX);
  if (atTop) return { action: "top", atTop: true, pendingNewCount: 0 };
  if (fresh > 0) return { action: "pill", atTop: false, pendingNewCount: pending + fresh };
  return { action: pending > 0 ? "pill" : "keep", atTop: false, pendingNewCount: pending };
}

/** SSE reconnect delay: 1s doubling to a 60s cap, so no reconnect storm. */
export function sseReconnectDelayMs(consecutiveFailures) {
  if (!consecutiveFailures || consecutiveFailures < 1) return 1_000;
  return Math.min(60_000, 1_000 * 2 ** (consecutiveFailures - 1));
}

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  eventKey, diffNewEvents, medianIntervalMinutes, nextCapture,
  formatCountdown, formatUpdatedAgo, pollDelayMs, feedScrollDecision,
} from "../src/lib/live.mjs";

const ev = (over = {}) => ({
  kind: "new-pool-for-known-token",
  tokenAddress: "Token111",
  detectedAt: "2026-12-10T11:00:00.000Z",
  fromDex: "pump-fun",
  toDex: "pumpswap",
  reserveUsd: 11428,
  evidence: [{ poolAddress: "Pool111", dex: "pumpswap" }],
  ...over,
});

test("eventKey is stable and distinguishes different events", () => {
  assert.equal(eventKey(ev()), eventKey(ev()));
  assert.notEqual(eventKey(ev()), eventKey(ev({ reserveUsd: 999 })));
  assert.notEqual(eventKey(ev()), eventKey(ev({ detectedAt: "2026-12-10T11:15:00.000Z" })));
});

test("first load marks nothing new; later polls flag only unseen events", () => {
  const first = diffNewEvents(null, [ev()]);
  assert.equal(first.fresh.size, 0);
  const second = diffNewEvents(first.seen, [ev(), ev({ tokenAddress: "Token222" })]);
  assert.equal(second.fresh.size, 1);
  assert.ok(second.fresh.has(eventKey(ev({ tokenAddress: "Token222" }))));
  const third = diffNewEvents(second.seen, [ev(), ev({ tokenAddress: "Token222" })]);
  assert.equal(third.fresh.size, 0);
});

test("median interval from snapshot times", () => {
  const t = Date.parse("2026-12-10T11:00:00Z");
  assert.equal(medianIntervalMinutes([t, t + 15 * 60000, t + 30 * 60000, t + 46 * 60000]), 15);
  assert.equal(medianIntervalMinutes([t]), null);
  assert.equal(medianIntervalMinutes([]), null);
});

test("next capture counts down, then reports due, never negative", () => {
  const latest = "2026-12-10T11:00:00.000Z";
  const t = Date.parse(latest);
  const waiting = nextCapture(latest, 15, t + 10 * 60000);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.remainingMs, 5 * 60000);
  const due = nextCapture(latest, 15, t + 16 * 60000);
  assert.equal(due.state, "due");
  assert.equal(due.remainingMs, 0);
  assert.equal(nextCapture(null, 15, t).state, "unknown");
  // Bad interval falls back to the 15-minute default.
  assert.equal(nextCapture(latest, 0, t).remainingMs, 15 * 60000);
});

test("countdown and updated-ago formatting", () => {
  assert.equal(formatCountdown(5 * 60000 + 3000), "05:03");
  assert.equal(formatCountdown(0), "00:00");
  assert.equal(formatCountdown(-1), "—");
  const now = 1_000_000_000;
  assert.equal(formatUpdatedAgo(now - 12_000, now), "12S AGO");
  assert.equal(formatUpdatedAgo(now - 184_000, now), "3M 04S AGO");
  assert.equal(formatUpdatedAgo(null, now), "—");
});

test("poll delay backs off on failures and caps at five minutes", () => {
  assert.equal(pollDelayMs(0), 60_000);
  assert.equal(pollDelayMs(1), 60_000);
  assert.equal(pollDelayMs(2), 120_000);
  assert.equal(pollDelayMs(3), 240_000);
  assert.equal(pollDelayMs(9), 300_000);
});

test("feed scroll: fresh events pin to top only when already at top", () => {
  // At top: stay at top, nothing pending, however many arrive.
  assert.deepEqual(
    feedScrollDecision({ scrollTop: 0, freshCount: 3, pendingNewCount: 0 }),
    { action: "top", atTop: true, pendingNewCount: 0 }
  );
  // Near-top (within threshold) still counts as at top.
  assert.equal(feedScrollDecision({ scrollTop: 24, freshCount: 1 }).action, "top");
  // Scrolled down: no yank, fresh events accumulate behind the pill.
  assert.deepEqual(
    feedScrollDecision({ scrollTop: 400, freshCount: 2, pendingNewCount: 1 }),
    { action: "pill", atTop: false, pendingNewCount: 3 }
  );
  // Scrolled down, nothing fresh: keep position, pill state unchanged.
  assert.deepEqual(
    feedScrollDecision({ scrollTop: 400, freshCount: 0, pendingNewCount: 0 }),
    { action: "keep", atTop: false, pendingNewCount: 0 }
  );
  assert.equal(
    feedScrollDecision({ scrollTop: 400, freshCount: 0, pendingNewCount: 2 }).action,
    "pill"
  );
  // Returning to the top clears anything pending.
  assert.equal(
    feedScrollDecision({ scrollTop: 0, freshCount: 0, pendingNewCount: 5 }).pendingNewCount,
    0
  );
  // Junk inputs never produce a negative or NaN pending count.
  assert.equal(feedScrollDecision({ scrollTop: NaN, freshCount: -2 }).pendingNewCount, 0);
  assert.equal(feedScrollDecision().action, "top");
});

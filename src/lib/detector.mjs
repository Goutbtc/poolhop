// Migration detector: diffs two timestamped snapshots (+ liquidity events)
// and emits *detected* liquidity-migration events with evidence links.
//
// Precision over recall: thresholds are published (DETECTOR_THRESHOLDS and the
// Methodology page), every event is labelled "detected", and each carries the
// pool addresses it was derived from so a reader can verify on an explorer.

import { suspicionOf } from "./suspicion.mjs";

export const DETECTOR_THRESHOLDS = Object.freeze({
  // A brand-new pool for an already-known token counts as a migration only
  // when it opens with real money in it.
  minNewPoolReserveUsd: 10_000,
  // …and only when that reserve is material next to the token's existing
  // tracked reserve (guards against shell pools).
  minNewPoolShareOfTokenReserve: 0.1,
  // Large single add/remove liquidity events.
  minLiquidityEventUsd: 25_000,
});

const explorer = (address) => `https://solscan.io/account/${address}`;

function eventBase(kind, pool, detectedAt) {
  return {
    kind,
    label: "detected",
    // Events touching a suspicious-reserve pool still show, labelled.
    suspicion: suspicionOf(pool),
    tokenAddress: pool.tokenAddress,
    tokenSymbol: pool.tokenSymbol ?? null,
    detectedAt,
    evidence: [{ poolAddress: pool.address, dex: pool.dex, explorerUrl: explorer(pool.address) }],
  };
}

/**
 * @param {object|null} prev previous snapshot (null = first capture; only
 *   liquidity events and already-graduated pools in `curr` can fire)
 * @param {object} curr current snapshot
 * @param {object} [thresholds] overrides for tests
 * @returns {object[]} detected migration events, newest evidence first
 */
export function detectMigrations(prev, curr, thresholds = DETECTOR_THRESHOLDS) {
  const events = [];
  const detectedAt = curr.capturedAt;
  const prevPools = new Map((prev?.pools ?? []).map((p) => [p.address, p]));
  const prevTokens = new Map();
  for (const p of prev?.pools ?? []) {
    const t = prevTokens.get(p.tokenAddress) ?? { reserveUsd: 0, dexes: new Set(), reserveByDex: new Map() };
    // Suspicious reserve never inflates the prior-reserve denominator.
    const countable = suspicionOf(p) ? 0 : (p.reserveUsd ?? 0);
    t.reserveUsd += countable;
    t.dexes.add(p.dex);
    t.reserveByDex.set(p.dex, (t.reserveByDex.get(p.dex) ?? 0) + countable);
    prevTokens.set(p.tokenAddress, t);
  }

  // Pools that are the migrated destination of a graduation in this diff are
  // part of that event, not a separate new-pool event.
  const graduationDestinations = new Set(
    curr.pools.map((p) => p.launchpad?.migratedPoolAddress).filter(Boolean)
  );

  for (const pool of curr.pools) {
    const before = prevPools.get(pool.address);

    // 1) Launchpad graduation: completed flips true, or a migrated
    //    destination pool appears for a token we already tracked.
    const wasCompleted = before?.launchpad?.completed === true;
    const nowCompleted = pool.launchpad?.completed === true;
    const migratedTo = pool.launchpad?.migratedPoolAddress ?? null;
    const prevMigratedTo = before?.launchpad?.migratedPoolAddress ?? null;
    if (prev && ((nowCompleted && !wasCompleted) || (migratedTo && migratedTo !== prevMigratedTo))) {
      const ev = eventBase("launchpad-graduation", pool, detectedAt);
      ev.fromDex = pool.dex;
      ev.toDex = null; // resolved from the destination pool when present
      ev.reserveUsd = pool.reserveUsd ?? null;
      if (migratedTo) {
        const dest = curr.pools.find((p) => p.address === migratedTo);
        ev.toDex = dest?.dex ?? null;
        ev.suspicion = ev.suspicion ?? suspicionOf(dest);
        ev.evidence.push({
          poolAddress: migratedTo,
          dex: dest?.dex ?? "unknown",
          explorerUrl: explorer(migratedTo),
        });
      }
      ev.summary = `Launchpad graduation detected for ${pool.tokenSymbol ?? pool.tokenAddress}`;
      events.push(ev);
      continue;
    }

    // 2) New pool for a known token (DEX-to-DEX hop / fragmentation).
    if (prev && !before && !graduationDestinations.has(pool.address) && prevTokens.has(pool.tokenAddress)) {
      const known = prevTokens.get(pool.tokenAddress);
      const reserve = pool.reserveUsd ?? 0;
      const share = known.reserveUsd > 0 ? reserve / known.reserveUsd : 0;
      if (reserve >= thresholds.minNewPoolReserveUsd && share >= thresholds.minNewPoolShareOfTokenReserve) {
        const ev = eventBase("new-pool-for-known-token", pool, detectedAt);
        // Primary origin = DEX holding most prior reserve. A comma list
        // here double-counted flow/wins downstream.
        ev.fromDex = [...known.reserveByDex.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
        ev.fromDexes = [...known.dexes];
        ev.toDex = pool.dex;
        ev.reserveUsd = reserve;
        ev.shareOfPriorTokenReserve = share;
        ev.summary = ev.fromDex === pool.dex
          ? `Another ${pool.dex} pool detected for a token already tracked there`
          : `New ${pool.dex} pool detected for a token already tracked on ${ev.fromDex}`;
        events.push(ev);
      }
    }
  }

  // 3) Large add/remove liquidity events reported by the API. The same
  // event reappears in consecutive captures (the endpoint returns recent
  // history), so skip any already present in the previous snapshot.
  const prevLiquidityKeys = new Set((prev?.liquidityEvents ?? []).map(liquidityEventKey));
  const seenLiquidityKeys = new Set();
  for (const le of curr.liquidityEvents ?? []) {
    const key = liquidityEventKey(le);
    if (prevLiquidityKeys.has(key) || seenLiquidityKeys.has(key)) continue;
    seenLiquidityKeys.add(key);
    if (typeof le.amountUsd !== "number" || le.amountUsd < thresholds.minLiquidityEventUsd) continue;
    const pool = curr.pools.find((p) => p.address === le.poolAddress) ?? {
      address: le.poolAddress,
      dex: le.dex ?? "unknown",
      tokenAddress: le.tokenAddress,
      tokenSymbol: le.tokenSymbol ?? null,
    };
    const ev = eventBase(le.kind === "remove" ? "large-liquidity-remove" : "large-liquidity-add", pool, detectedAt);
    ev.fromDex = le.kind === "remove" ? pool.dex : null;
    ev.toDex = le.kind === "add" ? pool.dex : null;
    ev.amountUsd = le.amountUsd;
    ev.eventAt = le.at ?? null;
    if (le.txHash) ev.evidence.push({ txHash: le.txHash, explorerUrl: `https://solscan.io/tx/${le.txHash}` });
    ev.summary = `Large liquidity ${le.kind} detected on ${pool.dex}`;
    events.push(ev);
  }

  return events;
}

export function liquidityEventKey(le) {
  return le?.txHash
    ? `tx:${le.txHash}:${le.kind ?? ""}:${le.poolAddress ?? ""}`
    : [le?.poolAddress ?? "", le?.kind ?? "", le?.at ?? "", le?.amountUsd ?? ""].join("|");
}

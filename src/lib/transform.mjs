// Transform real CoinGecko onchain API responses into PoolHop shapes.
//
// Field mapping verified against live responses on 2026-12-10 (Solana
// new/trending/top pools, token pools/info/data, pool liquidity events).
// Only fields that exist in the API are mapped; anything absent or
// unparseable stays null — never invented, never zero-filled.

import { liquidityHealthScore } from "./health.mjs";
import { holdersTrendFromApi } from "./ohlcv.mjs";
import { suspicionOf, summarizeSuspicious, countablePools } from "./suspicion.mjs";

export const num = (v) => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const stripNetwork = (id) =>
  typeof id === "string" && id.startsWith("solana_") ? id.slice("solana_".length) : id ?? null;

// One pool item from new_pools / trending_pools / pools / token pools.
// attributes: address, name ("SYM / QUOTE"), pool_created_at, fdv_usd,
// market_cap_usd, base_token_price_usd, price_change_percentage
// {m5,m15,m30,h1,h6,h24}, transactions.{m5,h1,h6,h24}
// {buys,sells,buyers,sellers,unique_traders}, volume_usd.{m5,h1,h6,h24},
// reserve_in_usd. relationships: base_token, quote_token, dex.
// Window fields verified against CoinGecko's published pool schema
// 2026-12-10; older snapshots simply lack them and render as "—".
export function poolFromApi(item, cohortTag = null) {
  const a = item?.attributes ?? {};
  const rel = item?.relationships ?? {};
  const h24 = a.transactions?.h24 ?? {};
  const buys = num(h24.buys);
  const sells = num(h24.sells);
  const name = typeof a.name === "string" ? a.name : null;
  const txnsOf = (w) => {
    const t = a.transactions?.[w] ?? {};
    const b = num(t.buys), s = num(t.sells);
    return b != null && s != null ? b + s : null;
  };
  const change = a.price_change_percentage ?? {};
  return {
    address: a.address ?? stripNetwork(item?.id),
    dex: rel.dex?.data?.id ?? "unknown",
    tokenAddress: stripNetwork(rel.base_token?.data?.id),
    tokenSymbol: name ? name.split(" / ")[0].trim() || null : null,
    quoteSymbol: name && name.includes(" / ")
      ? name.split(" / ").slice(1).join(" / ").trim().split(/\s+/)[0] || null
      : null,
    quoteTokenAddress: stripNetwork(rel.quote_token?.data?.id),
    poolName: name,
    reserveUsd: num(a.reserve_in_usd),
    volume24hUsd: num(a.volume_usd?.h24),
    volume1hUsd: num(a.volume_usd?.h1),
    volume6hUsd: num(a.volume_usd?.h6),
    fdvUsd: num(a.fdv_usd),
    marketCapUsd: num(a.market_cap_usd),
    priceUsd: num(a.base_token_price_usd),
    priceChangePct: {
      m5: num(change.m5), h1: num(change.h1),
      h6: num(change.h6), h24: num(change.h24),
    },
    createdAt: a.pool_created_at ?? null,
    txns24h: buys != null && sells != null ? buys + sells : null,
    txns1h: txnsOf("h1"),
    txns6h: txnsOf("h6"),
    buyers24h: num(h24.buyers),
    sellers24h: num(h24.sellers),
    uniqueTraders24h: num(h24.unique_traders),
    // Pool list responses carry no launchpad block; graduation fields come
    // from token info (see trailFromApi). Null = unknown, not "not graduated".
    launchpad: null,
    ...(cohortTag ? { sourceCohorts: [cohortTag] } : {}),
  };
}

// Merge cohort pages into one deduped pool list (first occurrence wins for
// figures; cohort tags accumulate so provenance stays visible).
export function mergeCohortPools(taggedBodies) {
  const byAddress = new Map();
  for (const { tag, body } of taggedBodies) {
    for (const item of body?.data ?? []) {
      const pool = poolFromApi(item, tag);
      if (!pool.address || !pool.tokenAddress) continue;
      const existing = byAddress.get(pool.address);
      if (existing) {
        if (!existing.sourceCohorts.includes(tag)) existing.sourceCohorts.push(tag);
      } else {
        byAddress.set(pool.address, pool);
      }
    }
  }
  return [...byAddress.values()];
}

// One liquidity event item. attributes: kind add|remove, volume_in_usd
// (both sides summed), block_timestamp, tx_hash, base_token_address.
export function liquidityEventFromApi(item, pool) {
  const a = item?.attributes ?? {};
  return {
    poolAddress: pool?.address ?? null,
    tokenAddress: a.base_token_address ?? pool?.tokenAddress ?? null,
    tokenSymbol: pool?.tokenSymbol ?? null,
    dex: pool?.dex ?? null,
    kind: a.kind === "remove" ? "remove" : "add",
    amountUsd: num(a.volume_in_usd),
    at: a.block_timestamp ?? null,
    txHash: a.tx_hash ?? null,
  };
}

const authorityOff = (v) =>
  v === "no" || v === false ? true : v === "yes" || v === true ? false : null;

const honeypotFlag = (v) =>
  v === true || v === "yes" ? true : v === false || v === "no" ? false : null;

// Token Trail payload from token pools + info + data bodies (any may be
// null when that panel's call failed — the rest still renders, labelled).
export function trailFromApi(address, { poolsBody = null, infoBody = null, dataBody = null, holdersBody = null } = {}, asOf = new Date().toISOString()) {
  const pools = (poolsBody?.data ?? [])
    .map((item) => poolFromApi(item))
    .filter((p) => p.address)
    .sort((x, y) => Date.parse(x.createdAt ?? 0) - Date.parse(y.createdAt ?? 0));
  const info = infoBody?.data?.attributes ?? {};
  const data = dataBody?.data?.attributes ?? {};
  const launchpad = info.launchpad_details ?? data.launchpad_details ?? null;

  // Denominator for shares/scores is the sum of the pools actually shown.
  // (Verified live 2026-12-10: token data total_reserve_in_usd can be
  // smaller than the top pool's reserve, so mixing the two produced
  // shares over 100%. The API total is still reported on the token.)
  // Suspicious-reserve pools are listed and labelled, but their reserve
  // is excluded from the token total, shares, fragmentation and score.
  const countable = countablePools(pools);
  const suspicious = summarizeSuspicious(pools);
  const poolReserveSumUsd = countable.length
    ? countable.reduce((sum, p) => sum + p.reserveUsd, 0)
    : null;
  const totalReserveUsd = poolReserveSumUsd ?? num(data.total_reserve_in_usd);
  const sumPools = (key) =>
    countable.some((p) => p[key] != null) ? countable.reduce((s, p) => s + (p[key] ?? 0), 0) : null;

  const holdersTrend = holdersTrendFromApi(holdersBody);

  const health = liquidityHealthScore({
    pools: countable,
    suspiciousPoolCount: suspicious.suspiciousPools,
    totalReserveUsd,
    fdvUsd: num(data.fdv_usd) ?? pools[0]?.fdvUsd ?? null,
    volume24hUsd: num(data.volume_usd?.h24) ?? sumPools("volume24hUsd"),
    buyers24h: sumPools("buyers24h"),
    sellers24h: sumPools("sellers24h"),
    // holders_chart verified live 2026-12-10 (HTTP 200, ~15-min points).
    // When the panel fails or the series is too thin, the trend stays
    // missing and the score keeps its partial label.
    holderCountChange7dPct: holdersTrend?.changePct ?? null,
    missingInputs: holdersTrend ? [] : ["7d holder-count trend"],
    top10HolderShare: num(info.holders?.distribution_percentage?.top_10) != null
      ? num(info.holders.distribution_percentage.top_10) / 100
      : null,
    gtScore: num(info.gt_score),
    mintAuthorityOff: authorityOff(info.mint_authority),
    freezeAuthorityOff: authorityOff(info.freeze_authority),
    honeypot: honeypotFlag(info.is_honeypot),
    developerHoldingShare: num(info.developer_holding_percentage) != null
      ? num(info.developer_holding_percentage) / 100
      : null,
  });

  const baseVerdict = verdictLine(countable, totalReserveUsd, launchpad, holdersTrend);
  const verdict = suspicious.suspiciousPools
    ? `${baseVerdict ? `${baseVerdict} ` : ""}${suspicious.suspiciousPools} pool(s) flagged suspicious reserve (reserve far above trading activity, likely inflated) and excluded from these totals.`
    : baseVerdict;
  return {
    ok: pools.length > 0 || Boolean(info.symbol || data.symbol),
    status: "live",
    asOf,
    attribution: "Data: CoinGecko API",
    token: {
      address,
      name: info.name ?? data.name ?? null,
      symbol: info.symbol ?? data.symbol ?? pools[0]?.tokenSymbol ?? null,
      priceUsd: num(data.price_usd),
      fdvUsd: num(data.fdv_usd),
      marketCapUsd: num(data.market_cap_usd),
      totalReserveUsd,
      suspiciousPools: suspicious.suspiciousPools,
      suspiciousReserveUsd: suspicious.suspiciousReserveUsd,
      apiTotalReserveUsd: num(data.total_reserve_in_usd),
      volume24hUsd: num(data.volume_usd?.h24),
      holderCount: num(info.holders?.count),
      holdersUpdatedAt: info.holders?.last_updated ?? null,
      holdersTrend,
      gtScore: num(info.gt_score),
      gtScoreDetails: info.gt_score_details ?? null,
      mintAuthority: info.mint_authority ?? null,
      freezeAuthority: info.freeze_authority ?? null,
      isHoneypot: info.is_honeypot ?? null,
      developerHoldingPct: num(info.developer_holding_percentage),
      launchpad: launchpad
        ? {
            graduationPercentage: num(launchpad.graduation_percentage),
            completed: launchpad.completed === true,
            completedAt: launchpad.completed_at ?? null,
            migratedPoolAddress: launchpad.migrated_destination_pool_address ?? null,
          }
        : null,
    },
    pools: pools.map((p) => ({
      ...p,
      suspicion: suspicionOf(p),
      shareOfTokenReserve:
        !suspicionOf(p) && p.reserveUsd != null && totalReserveUsd > 0 ? p.reserveUsd / totalReserveUsd : null,
      explorerUrl: `https://solscan.io/account/${p.address}`,
    })),
    fragmentation: fragmentationOf(countable, totalReserveUsd),
    health,
    verdict,
    panels: {
      pools: poolsBody ? "live" : "unavailable",
      info: infoBody ? "live" : "unavailable",
      data: dataBody ? "live" : "unavailable",
      holders: holdersTrend ? "live" : "unavailable",
    },
  };
}

// How split a token's liquidity is: top-pool share, DEX count, and the
// "effective pool count" (1 / sum of squared shares) — 1.0 means one pool
// effectively holds everything, higher means genuinely fragmented.
export function fragmentationOf(pools, totalReserveUsd = null) {
  const known = (pools ?? []).filter((p) => typeof p.reserveUsd === "number" && p.reserveUsd > 0);
  const total = totalReserveUsd ?? known.reduce((s, p) => s + p.reserveUsd, 0);
  if (!known.length || !(total > 0)) {
    return { poolCount: pools?.length ?? 0, dexCount: 0, topPoolShare: null, effectivePools: null, label: "insufficient data" };
  }
  const shares = known.map((p) => p.reserveUsd / total);
  const topPoolShare = Math.max(...shares);
  const effectivePools = 1 / shares.reduce((s, x) => s + x * x, 0);
  const dexCount = new Set(known.map((p) => p.dex)).size;
  const label =
    topPoolShare >= 0.8 ? "consolidated" :
    topPoolShare >= 0.5 ? "mostly consolidated" :
    effectivePools >= 3 ? "fragmented" : "split";
  return {
    poolCount: pools.length,
    knownReservePools: known.length,
    dexCount,
    topPoolShare,
    effectivePools: Math.round(effectivePools * 10) / 10,
    label,
  };
}

// Rule-generated verdict from real inputs only; every clause is a number
// shown elsewhere on the page. No clause fires without its input.
export function verdictLine(pools, totalReserveUsd, launchpad, holdersTrend = null) {
  const parts = [];
  const frag = fragmentationOf(pools, totalReserveUsd);
  const top = [...(pools ?? [])]
    .filter((p) => p.reserveUsd != null)
    .sort((a, b) => b.reserveUsd - a.reserveUsd)[0];
  if (top && frag.topPoolShare != null) {
    parts.push(
      `Liquidity is ${frag.label}: ${(frag.topPoolShare * 100).toFixed(0)}% of tracked reserve sits in the top pool on ${top.dex}, across ${frag.poolCount} pool(s) on ${frag.dexCount} DEX(es).`
    );
  }
  if (launchpad?.completed) {
    parts.push(
      `Launchpad graduation completed${launchpad.completed_at ? ` on ${launchpad.completed_at.slice(0, 10)}` : ""}` +
      (launchpad.migrated_destination_pool_address ? ", with a migrated destination pool recorded." : ".")
    );
  } else if (launchpad && num(launchpad.graduation_percentage) != null) {
    parts.push(`Launchpad graduation is ${num(launchpad.graduation_percentage).toFixed(0)}% complete.`);
  }
  if (holdersTrend) {
    const pct = holdersTrend.changePct;
    parts.push(
      `Holders ${pct >= 0 ? "grew" : "shrank"} ${Math.abs(pct).toFixed(2)}% over the last 7 days (${holdersTrend.fromCount.toLocaleString("en-US")} to ${holdersTrend.toCount.toLocaleString("en-US")}).`
    );
  }
  return parts.length ? parts.join(" ") : null;
}

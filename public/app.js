// PoolHop frontend. Hash-routed views. Honest states only: without real
// snapshot data captured from the CoinGecko API, data views show a waiting
// state — never sample numbers dressed up as real market data. The share
// card builder is the same module the unit tests exercise.

import {
  migrationShareCardSvg,
  healthShareCardSvg,
  recapShareCardSvg,
  shareCardFilename,
  formatUsd,
  formatAsOfWat,
} from "/lib/sharecard.mjs";
import { chartGeometry, formatPrice } from "/lib/ohlcv.mjs";
import {
  eventKey, diffNewEvents, medianIntervalMinutes, nextCapture,
  formatCountdown, formatUpdatedAgo, pollDelayMs, sseReconnectDelayMs, feedScrollDecision,
  DEFAULT_CAPTURE_INTERVAL_MINUTES,
} from "/lib/live.mjs";
import { dumbbellLayout, isSameDexRoute, routeDescription } from "/lib/cardlayout.mjs";
import { modalTitle, shareText, decideShare, classifyShareError, shareStatusMessage } from "/lib/cardmodal.mjs";

const app = document.getElementById("app");
let status = { connected: false, state: "waiting-for-key", latestSnapshotAt: null };
let feed = null; // /api/feed payload, null until loaded
let boards = null; // /api/boards payload, null until loaded
// Live auto-update state. Numbers only change when a poll brings real
// new data; the countdown is an estimate from the capture interval.
let lastPollOkAt = null; // ms epoch of last successful poll
let pollFailures = 0;
let pollTimer = null;
let seenEventKeys = null; // null until first feed load
let freshEventKeys = new Set(); // events first seen on the latest poll
let feedPendingNew = 0; // fresh moves waiting above while reader is scrolled down
let captureIntervalMinutes = DEFAULT_CAPTURE_INTERVAL_MINUTES;
let dataChangedOnLastPoll = false;
let sseSource = null; // EventSource when push is connected
let sseFailures = 0;
let sseReconnectTimer = null;
let currentRoute = null;

const esc = (v) =>
  String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const pct = (share, digits = 1) =>
  typeof share === "number" ? `${(share * 100).toFixed(digits)}%` : "—";
const signedPp = (pp) => {
  if (typeof pp !== "number") return "—";
  const rounded = Math.round(pp * 10) / 10;
  const cls = rounded > 0 ? "pos" : rounded < 0 ? "neg" : "";
  return `<span class="${cls}">${rounded > 0 ? "+" : ""}${rounded.toFixed(1)} pp</span>`;
};

// --- Dense market-table craft (DexScreener-style, PoolHop data) ---
// DEX badge: short truthful label for the venue, colour from the dex id.
const DEX_BADGES = {
  "pump-fun": "PUMP", "pumpswap": "SWAP", "raydium": "RAY", "raydium-clmm": "CLMM",
  "orca": "ORCA", "meteora": "MET", "meteora-dlmm-pro": "DLMM", "meteora-damm-v2": "DAMM",
  "meteora-dbc": "DBC", "pancakeswap-v3-solana": "CAKE", "letsbonk": "BONK",
  "moonshot": "MOON", "boop-fun": "BOOP", "believe": "BLV", "launchlab": "LAB",
  "byreal": "BYR", "manifest": "MNF", "stonkfun": "STNK", "humidifi": "HUM",
};
const dexBadge = (dex) => {
  const label = DEX_BADGES[dex] ?? (String(dex ?? "?").replace(/[^a-z0-9]/gi, "").slice(0, 4).toUpperCase() || "?");
  return `<span class="dex-badge" style="--badge:${dexColor(dex)}" title="${esc(dex)}">${esc(label)}</span>`;
};
// Token avatar: initials chip, deterministic colour from the address.
// Never a hotlinked or invented logo.
const AVATAR_COLORS = ["#134e4a", "#1e3a5f", "#3b2f5e", "#5e2f3b", "#2f5e3a", "#5e4a1e", "#1e4a5e", "#4a1e5e"];
const avatarChip = (symbol, address) => {
  const seed = String(address ?? symbol ?? "?");
  const hash = [...seed].reduce((s, c) => (s * 31 + c.charCodeAt(0)) >>> 0, 7);
  const initials = String(symbol ?? "?").replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "?";
  return `<span class="avatar-chip" style="background:${AVATAR_COLORS[hash % AVATAR_COLORS.length]}" aria-hidden="true">${esc(initials)}</span>`;
};
// "SYMBOL / QUOTE" + secondary line (name, address, or note).
const pairCell = ({ symbol, quote, sub, address }) => `
  <span class="pair-cell">${avatarChip(symbol, address)}
    <span class="pair-text"><span class="pair-main">${esc(symbol ?? "—")}${quote ? ` <span class="pair-quote">/ ${esc(quote)}</span>` : ""}</span>
    ${sub ? `<span class="pair-sub">${esc(sub)}</span>` : ""}</span></span>`;
// Suspicious-reserve badge: shown wherever a flagged pool/move appears.
const suspicionBadge = (suspicion) => suspicion
  ? ` <span class="suspicion-badge" title="${esc(suspicion.reason ?? "Reserve far above trading activity — likely inflated. Excluded from totals.")}">⚠ Suspicious reserve</span>`
  : "";
const suspiciousNote = (count, amountUsd) => count
  ? `${count} suspicious pool${count === 1 ? "" : "s"} excluded from totals (${esc(formatUsd(amountUsd) ?? "reserve unknown")} claimed reserve — far above trading activity, likely inflated).`
  : "";
const compactInt = (n) => typeof n === "number"
  ? n.toLocaleString("en-US", { notation: n >= 100000 ? "compact" : "standard", maximumFractionDigits: 1 })
  : "—";
const ageLabel = (hours) => {
  if (typeof hours !== "number") return "—";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${Math.round(hours)}h`;
  if (hours < 24 * 60) return `${Math.round(hours / 24)}d`;
  return `${(hours / (24 * 30.4)).toFixed(1)}mo`;
};
const ageFromIso = (iso, asOfIso) => {
  const t = Date.parse(iso ?? ""), ref = Date.parse(asOfIso ?? "") || Date.now();
  return Number.isNaN(t) ? "—" : ageLabel(Math.max(0, (ref - t) / 3600e3));
};
const signedPct = (v) => {
  if (typeof v !== "number") return `<span class="muted">—</span>`;
  const cls = v > 0 ? "pos" : v < 0 ? "neg" : "";
  const shown = Math.abs(v) >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 0 }) : v.toFixed(2);
  return `<span class="${cls}">${v > 0 ? "+" : ""}${shown}%</span>`;
};
const usdCell = (v) => esc(formatUsd(v) ?? "—");
// MCAP falls back to FDV when market cap is missing or reported as 0.
const mcapCell = (mcap, fdv) => usdCell(typeof mcap === "number" && mcap > 0 ? mcap : fdv);
// Quote symbol: mapped field on new captures, pool name on older ones.
const quoteOf = (row) => row.quoteSymbol
  ?? (row.poolName?.includes(" / ") ? row.poolName.split(" / ").slice(1).join(" / ").trim().split(/\s+/)[0] : null);
const priceCell = (v) => typeof v === "number" ? esc(formatPrice(v)) : "—";

// --- Own SVG visuals (no libraries): sparkline, alluvial flow, marimekko ---
const DEX_COLORS = ["#2dd4bf", "#5b8def", "#a78bfa", "#38bdf8", "#34d399", "#e879a6", "#94a3b8", "#818cf8", "#2a9d8f", "#c084fc"];
const dexColor = (dex, index) => DEX_COLORS[Math.abs([...String(dex)].reduce((s, c) => s + c.charCodeAt(0), index ?? 0)) % DEX_COLORS.length];

function sparkline(points, { width = 120, height = 32, label = "trend" } = {}) {
  const vals = (points ?? []).map((p) => p.value).filter((v) => typeof v === "number");
  if (vals.length < 2) return "";
  const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1;
  const coords = vals.map((v, i) => [
    (i / (vals.length - 1)) * (width - 6) + 3,
    height - 4 - ((v - min) / span) * (height - 8),
  ]);
  const last = coords[coords.length - 1];
  return `<svg class="sparkline" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}: ${vals.length} captures, latest ${esc(String(vals[vals.length - 1]))}">
    <line x1="0" y1="${height - 1}" x2="${width}" y2="${height - 1}" stroke="#263444" stroke-width="1"/>
    <polyline points="${coords.map((c) => c.map((n) => n.toFixed(1)).join(",")).join(" ")}" fill="none" stroke="#2dd4bf" stroke-width="1.8"/>
    <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.6" fill="#2dd4bf"/></svg>`;
}

// Bipartite alluvial: from-DEX (left) -> to-DEX (right), ribbon width by
// reserve moved (fallback: event count when reserve unknown, labelled).
function alluvialSvg(flow) {
  const edges = flow?.edges ?? [];
  if (!edges.length) return "";
  const useReserve = edges.some((e) => typeof e.reserveUsd === "number");
  const weight = (e) => (useReserve ? e.reserveUsd ?? 0 : e.events);
  const left = new Map(), right = new Map();
  for (const e of edges) {
    left.set(e.from, (left.get(e.from) ?? 0) + weight(e));
    right.set(e.to, (right.get(e.to) ?? 0) + weight(e));
  }
  const W = 680;
  // Ribbon thickness grows with reserve moved, capped per ribbon so one
  // dominant route reads as a thick ribbon, not a filled block. A floor
  // keeps small routes visible. Amounts are printed on both sides, so
  // the exact figures never depend on judging thickness alone.
  const totalWeight = [...left.values()].reduce((s, v) => s + v, 0) || 1;
  const maxWeight = Math.max(...edges.map(weight), 1);
  const scale = Math.min(150 / totalWeight, 56 / maxWeight);
  const edgeH = new Map(edges.map((e) => [e, Math.max(12, weight(e) * scale)]));
  const layout = (map, key) => {
    const nodes = new Map();
    for (const [name, value] of [...map.entries()].sort((a, b) => b[1] - a[1])) {
      const hs = edges.filter((e) => e[key] === name).map((e) => edgeH.get(e));
      const h = hs.reduce((s, v) => s + v, 0) + Math.max(0, hs.length - 1) * 2;
      nodes.set(name, { y: 0, h: Math.max(22, h), value, cursor: 0 });
    }
    const totalH = [...nodes.values()].reduce((s, n) => s + n.h, 0)
      + Math.max(0, nodes.size - 1) * 16;
    let y = 12;
    for (const n of nodes.values()) { n.y = y; n.cursor = y; y += n.h + 16; }
    return { nodes, totalH };
  };
  const { nodes: L, totalH: leftH } = layout(left, "from");
  const { nodes: R, totalH: rightH } = layout(right, "to");
  const H = Math.max(leftH, rightH) + 24;
  let ribbons = "", labels = "";
  for (const e of edges) {
    const l = L.get(e.from), r = R.get(e.to);
    const lh = edgeH.get(e);
    const x1 = 164, x2 = W - 164;
    ribbons += `<path d="M ${x1} ${l.cursor} C ${x1 + 110} ${l.cursor}, ${x2 - 110} ${r.cursor}, ${x2} ${r.cursor}
      L ${x2} ${r.cursor + lh} C ${x2 - 110} ${r.cursor + lh}, ${x1 + 110} ${l.cursor + lh}, ${x1} ${l.cursor + lh} Z"
      fill="${dexColor(e.to)}" opacity="0.82"><title>${esc(e.from)} → ${esc(e.to)}: ${e.events} event(s)${typeof e.reserveUsd === "number" ? `, ${esc(formatUsd(e.reserveUsd))}` : ""}</title></path>`;
    l.cursor += lh + 2; r.cursor += lh + 2;
  }
  const nodeAmount = (n) => useReserve
    ? formatUsd(n.value) ?? ""
    : `${n.value} event${n.value === 1 ? "" : "s"}`;
  // Long venue ids (pancakeswap-v3-solana) shrink to fit their 140px
  // label gutter instead of clipping at the panel edge.
  const labelSize = (name) => Math.max(10.5, Math.min(15, 132 / (String(name).length * 0.58))).toFixed(1);
  for (const [name, n] of L) {
    labels += `<rect x="150" y="${n.y}" width="14" height="${n.h}" fill="${dexColor(name)}"/>
      <text x="140" y="${n.y + n.h / 2}" text-anchor="end" class="flow-label" style="font-size:${labelSize(name)}px">${esc(name)}</text>
      <text x="140" y="${n.y + n.h / 2 + 17}" text-anchor="end" class="flow-amount">${esc(nodeAmount(n))}</text>`;
  }
  for (const [name, n] of R) {
    labels += `<rect x="${W - 164}" y="${n.y}" width="14" height="${n.h}" fill="${dexColor(name)}"/>
      <text x="${W - 140}" y="${n.y + n.h / 2}" class="flow-label" style="font-size:${labelSize(name)}px">${esc(name)}</text>
      <text x="${W - 140}" y="${n.y + n.h / 2 + 17}" class="flow-amount">${esc(nodeAmount(n))}</text>`;
  }
  const routes = edges.length;
  const notDrawn = [
    flow.singleSidedEvents ? `${flow.singleSidedEvents} single-sided event(s)` : "",
    flow.sameDexEvents ? `${flow.sameDexEvents} extra pool(s) on the same DEX` : "",
  ].filter(Boolean).join(" and ");
  return `<figure class="flow-figure">
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="DEX to DEX liquidity flow diagram" class="flow-svg">${ribbons}${labels}</svg>
    <figcaption>${routes} route${routes === 1 ? "" : "s"} detected · thicker = ${useReserve ? "more reserve moved" : "more events (reserve unknown)"}${notDrawn ? ` · ${notDrawn} not drawn as routes` : ""}</figcaption></figure>`;
}

// Marimekko strip: segment width = DEX share of tracked reserve; each
// segment split active (green) vs zombie (amber) by classified reserve.
function marimekkoSvg(board, zombie) {
  const dexes = (board?.dexes ?? []).filter((d) => typeof d.share === "number" && d.share > 0);
  if (!dexes.length) return "";
  const zByDex = new Map((zombie?.byDex ?? []).map((d) => [d.dex, d]));
  const W = 720, H = 112;
  let x = 0, segs = "";
  for (const d of dexes) {
    const w = d.share * W;
    const zShare = zByDex.get(d.dex)?.zombieShare;
    const zombieH = typeof zShare === "number" ? zShare * (H - 34) : 0;
    segs += `<rect x="${x.toFixed(1)}" y="0" width="${Math.max(1, w - 2).toFixed(1)}" height="${(H - 34 - zombieH).toFixed(1)}" fill="${dexColor(d.dex)}" opacity="0.72">
      <title>${esc(d.dex)}: ${pct(d.share)} of tracked reserve${typeof zShare === "number" ? `, zombie ${pct(zShare)} of classified` : ", zombie unclassified"}</title></rect>`;
    if (zombieH > 0) {
      segs += `<rect x="${x.toFixed(1)}" y="${(H - 34 - zombieH).toFixed(1)}" width="${Math.max(1, w - 2).toFixed(1)}" height="${zombieH.toFixed(1)}" fill="#f5b544" opacity="0.85"/>`;
    }
    // Only label a segment when the whole label fits inside it; a label
    // spilling into the next segment reads as that segment's name.
    const segLabel = `${d.dex} ${pct(d.share, 0)}`;
    if (w > segLabel.length * 6.4 + 12) {
      segs += `<text x="${(x + 6).toFixed(1)}" y="${H - 14}" class="svg-label">${esc(segLabel)}</text>`;
    }
    x += w;
  }
  return `<figure class="flow-figure">
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="DEX share of tracked reserve split by zombie liquidity" class="flow-svg">${segs}</svg>
    <figcaption>Width is the DEX's share of tracked reserve. The amber part at the bottom is its zombie share of classified reserve. No amber means no pool was classified zombie, or the pools could not be classified. See the table.</figcaption></figure>`;
}

function digestStrip() {
  const d = feed?.insights?.digest;
  if (!d || d.status !== "live") return "";
  const series = feed.insights.series;
  const stat = (value, label, spark = "") =>
    `<div class="digest-stat"><p class="digest-value">${esc(value)}</p><p class="digest-label">${esc(label)}</p>${spark}</div>`;
  return `<section class="digest" aria-label="Today in liquidity">
    <p class="eyebrow">Today in liquidity · ${esc(formatAsOfWat(d.asOf))}</p>
    <div class="digest-grid">
      ${stat(formatUsd(d.trackedReserveUsd) ?? "—", `tracked reserve · ${d.poolCount} pools · ${d.dexCount} DEXes${d.suspiciousPools ? ` · ${d.suspiciousPools} suspicious excluded` : ""}`, sparkline(series?.reserve, { label: "tracked reserve" }))}
      ${stat(d.zombieShare != null ? pct(d.zombieShare) : "—", "zombie share of classified reserve", sparkline(series?.zombie, { label: "zombie share" }))}
      ${stat(String(d.eventsDetected), d.baselineOnly ? "detected moves (first snapshot taken; comparisons start with the next one)" : "detected moves")}
      ${stat(String(d.newPools24h), "pools in this cohort created in the last 24h")}
    </div>
    ${d.suspiciousPools ? `<p class="board-note suspicion-note">⚠ ${suspiciousNote(d.suspiciousPools, d.suspiciousReserveUsd)}</p>` : ""}
    ${d.biggestMove ? `<p class="board-note">Largest detected move: <strong>${esc(d.biggestMove.tokenSymbol ?? "token")}</strong>
      ${esc(KIND_LABELS[d.biggestMove.kind] ?? d.biggestMove.kind)}${d.biggestMove.amountUsd != null ? ` · ${esc(formatUsd(d.biggestMove.amountUsd))}` : ""}${suspicionBadge(d.biggestMove.suspicion)}.</p>` : ""}
  </section>`;
}

// Signature panel: where liquidity moved, right under the digest so it
// cannot be missed. Only detected routed events are drawn.
function flowPanel() {
  const ins = feed?.insights;
  if (!ins || ins.digest.status !== "live") return "";
  const routes = ins.flow.edges.length;
  if (!routes) {
    return `<section class="highlight-panel flow-panel is-empty" aria-label="Where liquidity moved">
      <div class="highlight-head"><p class="eyebrow">Where liquidity moved</p>
      <span class="highlight-chip">0 routes</span></div>
      <p class="flow-empty">No DEX-to-DEX move detected yet — ribbons appear here once a graduation or new pool on another DEX is captured. <span>${ins.flow.singleSidedEvents} single-sided event(s)${ins.flow.sameDexEvents ? ` and ${ins.flow.sameDexEvents} extra pool(s) on the same DEX` : ""} not drawn as routes.</span></p>
    </section>`;
  }
  return `<section class="highlight-panel flow-panel" aria-label="Where liquidity moved">
    <div class="highlight-head"><p class="eyebrow">Where liquidity moved</p>
    <span class="highlight-chip">${routes} route${routes === 1 ? "" : "s"}</span></div>
    ${alluvialSvg(ins.flow)}
    ${ins.flow.suspiciousEvents ? `<p class="board-note suspicion-note">⚠ ${ins.flow.suspiciousEvents} route(s) involve a suspicious-reserve pool; their claimed amounts do not size the ribbons.</p>` : ""}
  </section>`;
}

// Daily recap preview on the feed home, built from the same digest the
// downloadable card uses. Real numbers only; no biggest hop is invented.
function recapPanel() {
  const d = feed?.insights?.digest;
  if (!d || d.status !== "live") return "";
  const hop = d.biggestMoveToday;
  const hopLine = hop
    ? `Biggest hop: <strong>${esc(hop.tokenSymbol ?? "token")}</strong>${hop.fromDex && hop.toDex ? ` · ${esc(routeDescription(hop.fromDex, hop.toDex))}` : ""}${hop.amountUsd != null ? ` · ${esc(formatUsd(hop.amountUsd))}` : ""}${suspicionBadge(hop.suspicion)}`
    : d.baselineOnly
      ? "First snapshot taken — moves show from the next capture."
      : "No moves detected yet today.";
  const moves = d.eventsToday ?? d.eventsDetected;
  return `<section class="highlight-panel recap-panel" aria-label="Today in Solana liquidity">
    <div class="highlight-head"><p class="eyebrow">Daily recap</p>
    <span class="highlight-chip">${esc(formatAsOfWat(d.asOf))}</span></div>
    <div class="recap-card">
      <h2>Today in Solana liquidity</h2>
      <div class="recap-metrics">
        <p><strong>${esc(formatUsd(d.trackedReserveUsd) ?? "—")}</strong><span>tracked reserve</span></p>
        <p><strong>${d.poolCount} · ${d.dexCount}</strong><span>pools · DEXes</span></p>
        <p><strong>${moves}</strong><span>migration${moves === 1 ? "" : "s"} today</span></p>
        <p><strong>${d.zombieShare != null ? pct(d.zombieShare) : "—"}</strong><span>zombie share</span></p>
      </div>
      <p class="recap-line">${hopLine}</p>
      ${d.suspiciousPools ? `<p class="recap-line suspicion-note">⚠ ${suspiciousNote(d.suspiciousPools, d.suspiciousReserveUsd)}</p>` : ""}
      <div class="recap-foot">
        <span class="recap-credit">PoolHop · Data: CoinGecko API</span>
        <span class="recap-actions">
          <button type="button" class="share-btn share-btn-small" data-share-recap aria-label="Preview recap card" title="Preview recap card">PNG</button>
          <button type="button" class="share-btn share-btn-small" data-csv="recap">CSV</button>
        </span>
      </div>
    </div>
  </section>`;
}

function feedHighlights() {
  const flow = flowPanel();
  const recap = recapPanel();
  if (!flow && !recap) return "";
  return `<div class="feed-highlights">${flow}${recap}</div>`;
}

// Dense ranked pool table with working filter/sort pills. Filters use
// capture cohort provenance (trending/new as CoinGecko surfaced them);
// sorts use real captured fields. Window columns (5m/1h/6h/24h change)
// only show values the API actually returned for that pool.
let marketMode = "trending"; // trending | new | reserve | volume | gainers
let marketWindow = "h24"; // m5 | h1 | h6 | h24 (price-change column)
const MARKET_MODES = [
  ["trending", "Trending"], ["new", "New pools"],
  ["reserve", "Largest reserve"], ["volume", "Most active"], ["gainers", "Top gainers"],
];
const MARKET_WINDOWS = [["m5", "5M"], ["h1", "1H"], ["h6", "6H"], ["h24", "24H"]];

function marketRows() {
  const pools = feed?.insights?.market?.pools ?? [];
  const by = (key) => (a, b) => (b[key] ?? -Infinity) - (a[key] ?? -Infinity);
  let rows;
  if (marketMode === "trending") rows = pools.filter((p) => p.cohorts.includes("trending")).sort(by("volume24hUsd"));
  else if (marketMode === "new") rows = pools.filter((p) => p.cohorts.includes("new"))
    .sort((a, b) => Date.parse(b.createdAt ?? 0) - Date.parse(a.createdAt ?? 0));
  else if (marketMode === "volume") rows = [...pools].sort(by("volume24hUsd"));
  else if (marketMode === "gainers") rows = [...pools]
    .filter((p) => typeof p.priceChangePct?.[marketWindow] === "number")
    .sort((a, b) => b.priceChangePct[marketWindow] - a.priceChangePct[marketWindow]);
  else rows = [...pools].sort(by("reserveUsd"));
  return rows.slice(0, 25);
}

function marketBoardSection() {
  const m = feed?.insights?.market;
  if (!m || m.status !== "live" || !m.pools.length) return "";
  const d = feed.insights.digest;
  const statBox = (label, value) =>
    `<div class="stat-box"><span class="stat-box-label">${esc(label)}</span><span class="stat-box-value">${esc(value)}</span></div>`;
  const pills = MARKET_MODES.map(([mode, label]) =>
    `<button type="button" class="pill${mode === marketMode ? " active" : ""}" data-market-mode="${mode}" aria-pressed="${mode === marketMode}">${label}</button>`).join("");
  const windows = MARKET_WINDOWS.map(([w, label]) =>
    `<button type="button" class="pill pill-window${w === marketWindow ? " active" : ""}" data-market-window="${w}" aria-pressed="${w === marketWindow}">${label}</button>`).join("");
  const rows = marketRows().map((p, i) => `
    <tr class="market-row" ${p.tokenAddress ? `data-trail-token="${esc(p.tokenAddress)}" tabindex="0" title="Open token trail"` : ""}>
      <td class="rank-cell">#${i + 1}</td>
      <td class="token-cell">${dexBadge(p.dex)}${pairCell({ symbol: p.tokenSymbol, quote: quoteOf(p), address: p.tokenAddress })}${suspicionBadge(p.suspicion)}</td>
      <td>${mcapCell(p.marketCapUsd, p.fdvUsd)}</td>
      <td>${priceCell(p.priceUsd)}</td>
      <td class="age-cell">${ageLabel(p.ageHours)}</td>
      <td>${compactInt(p.txns24h)}</td>
      <td>${usdCell(p.volume24hUsd)}</td>
      <td>${compactInt(p.uniqueTraders24h)}</td>
      <td>${usdCell(p.reserveUsd)}</td>
      <td>${signedPct(p.priceChangePct?.[marketWindow])}</td>
    </tr>`).join("");
  return `
  <section class="insight-block market-block">
    <h2>Tracked pools · market board</h2>
    <div class="stat-boxes">
      ${statBox("24H VOLUME", formatUsd(m.volume24hUsd) ?? "—")}
      ${statBox("24H TXNS", compactInt(m.txns24h))}
      ${statBox("TRACKED RESERVE", formatUsd(d.trackedReserveUsd) ?? "—")}
      ${statBox("POOLS · DEXES", `${d.poolCount} · ${d.dexCount}`)}
    </div>
    <div class="pill-bar" role="group" aria-label="Pool ranking">
      ${pills}
      <span class="pill-sep" aria-hidden="true"></span>
      <span class="pill-group-label">Change</span>${windows}
    </div>
    <p class="board-note">Top 25 of ${m.poolCount} tracked pools, as of ${esc(formatAsOfWat(m.asOf))}.
    Trending and New pools are the cohorts CoinGecko surfaced at capture time. MCAP falls back to FDV
    where market cap is not reported. A dash means CoinGecko did not return that field for the pool.
    Pools flagged ⚠ Suspicious reserve (reserve far above trading activity, likely inflated) stay
    listed but are excluded from every total. Click a row to open the token's trail.</p>
    <div class="table-wrap market-wrap"><table class="board market-table">
      <thead><tr><th class="rank-cell">#</th><th class="token-cell">Token</th><th>MCAP</th><th>Price</th>
      <th>Age</th><th>TXNS 24H</th><th>Volume 24H</th><th>Traders</th><th>Reserve</th>
      <th>${esc(MARKET_WINDOWS.find(([w]) => w === marketWindow)[1])} %</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="10" class="empty-cell">No pools match this view in the latest snapshot.</td></tr>`}</tbody>
    </table></div>
  </section>`;
}

function insightsSections() {
  const ins = feed?.insights;
  if (!ins || ins.digest.status !== "live") return "";
  const fragRows = ins.fragmentation.tokens.map((t, i) => `
    <tr class="market-row" data-trail-token="${esc(t.tokenAddress)}" tabindex="0" title="Open token trail">
      <td class="rank-cell">#${i + 1}</td>
      <td class="token-cell">${dexBadge(t.topPoolDex)}${pairCell({ symbol: t.tokenSymbol, quote: quoteOf(t), address: t.tokenAddress, sub: `${t.poolCount} pools · ${t.dexCount} DEXes` })}${t.suspiciousPools ? suspicionBadge({ reason: `${t.suspiciousPools} suspicious-reserve pool(s) excluded from this token's total.` }) : ""}</td>
      <td>${mcapCell(t.marketCapUsd, t.fdvUsd)}</td>
      <td>${priceCell(t.priceUsd)}</td>
      <td>${usdCell(t.totalReserveUsd)}</td>
      <td>${usdCell(t.volume24hUsd)}</td>
      <td>${compactInt(t.txns24h)}</td>
      <td>${t.effectivePools}</td>
      <td>${pct(t.topPoolShare, 0)}</td>
      <td>${signedPct(t.priceChangePct?.h24)}</td>
      <td><span class="frag-label">${esc(t.label)}</span></td>
    </tr>`).join("");
  const watchRows = ins.graduationWatch.pools.map((p, i) => `
    <tr class="market-row" data-trail-token="${esc(p.tokenAddress)}" tabindex="0" title="Open token trail">
      <td class="rank-cell">#${i + 1}</td>
      <td class="token-cell">${dexBadge(p.dex)}${pairCell({ symbol: p.tokenSymbol, quote: quoteOf(p), address: p.tokenAddress })}${suspicionBadge(p.suspicion)}</td>
      <td>${mcapCell(p.marketCapUsd, p.fdvUsd)}</td>
      <td>${priceCell(p.priceUsd)}</td>
      <td class="age-cell">${ageLabel(p.ageHours)}</td>
      <td>${compactInt(p.txns24h)}</td>
      <td>${usdCell(p.volume24hUsd)}</td>
      <td>${compactInt(p.uniqueTraders24h)}</td>
      <td>${usdCell(p.reserveUsd)}</td>
      <td>${signedPct(p.priceChangePct?.h24)}</td>
      <td><a href="${esc(p.explorerUrl)}" target="_blank" rel="noopener noreferrer" data-stop-row>pool</a></td>
    </tr>`).join("");
  return `
  <section class="insight-block"><h2>Most fragmented liquidity</h2>
    <p class="board-note">Tokens with at least ${esc(formatUsd(ins.fragmentation.minReserveUsd))} in tracked reserve and 2 or more pools, ranked by effective pool count. That is roughly how many pools the reserve acts like it is split across. Price and change are from the token's top pool. Click a row to see its trail.</p>
    ${fragRows ? `<div class="table-wrap market-wrap"><table class="board market-table">
      <thead><tr><th class="rank-cell">#</th><th class="token-cell">Token</th><th>MCAP</th><th>Price</th><th>Reserve</th><th>Volume 24H</th><th>TXNS 24H</th><th>Eff. pools</th><th>Top pool</th><th>24H %</th><th>Label</th></tr></thead>
      <tbody>${fragRows}</tbody></table></div>` : `<p class="board-note">No tracked token meets the fragmentation cutoff in the latest snapshot yet.</p>`}
  </section>
  <section class="insight-block"><h2>Graduation watch</h2>
    <p class="board-note">${ins.graduationWatch.totalLaunchpadPools} launchpad pool(s) in the latest snapshot, largest reserve first. This is just a watch list, not a prediction. Reserve, volume and age are shown as captured. Click a row to see its trail.</p>
    ${watchRows ? `<div class="table-wrap market-wrap"><table class="board market-table">
      <thead><tr><th class="rank-cell">#</th><th class="token-cell">Token</th><th>MCAP</th><th>Price</th><th>Age</th><th>TXNS 24H</th><th>Volume 24H</th><th>Traders</th><th>Reserve</th><th>24H %</th><th>Evidence</th></tr></thead>
      <tbody>${watchRows}</tbody></table></div>` : `<p class="board-note">No launchpad pools in the latest snapshot cohort.</p>`}
  </section>`;
}

async function loadJson(pathname) {
  try {
    const res = await fetch(pathname);
    if (res.ok) return await res.json();
  } catch {
    /* keep waiting state */
  }
  return null;
}

function setStatus(sel, text) {
  const el = document.querySelector(sel);
  if (el) el.textContent = text;
}

// One-second ticker for the status bar only: "updated Xs ago" and the
// next-capture countdown. It never touches the data itself.
function tickStatusBar() {
  if (document.hidden) return;
  const now = Date.now();
  setStatus("[data-status-updated]", formatUpdatedAgo(lastPollOkAt, now));
  const next = nextCapture(status.latestSnapshotAt, captureIntervalMinutes, now);
  setStatus(
    "[data-status-next]",
    next.state === "waiting" ? `~${formatCountdown(next.remainingMs)}`
      : next.state === "due" ? "DUE · CHECKING"
      : "—"
  );
  const scan = status.live?.fastScan;
  let scanText = "—";
  if (scan?.state === "scanning" && scan.effectiveMinutes) {
    const dueMs = scan.nextScanAt ? Date.parse(scan.nextScanAt) - now : null;
    scanText = dueMs != null && dueMs > 0
      ? `every ${scan.effectiveMinutes} min · next ~${formatCountdown(dueMs)}`
      : `every ${scan.effectiveMinutes} min · scanning soon`;
  } else if (scan?.state === "slowed-credit-guardrail") {
    scanText = `slowed to every ${scan.effectiveMinutes} min to save API credits`;
  } else if (scan?.state === "paused-credit-guardrail") {
    scanText = "paused to save API credits";
  } else if (scan?.state === "off") {
    scanText = "off";
  }
  setStatus("[data-status-scan]", scanText);
}

function updateStatusBar() {
  document.querySelectorAll("[data-asof]").forEach((el) => {
    el.textContent = status.latestSnapshotAt
      ? `as of ${formatAsOfWat(status.latestSnapshotAt)}`
      : "as of — waiting for live connection";
  });
  const live = Boolean(status.latestSnapshotAt);
  const lost = pollFailures > 0 && lastPollOkAt != null;
  // Stale: latest snapshot older than twice the capture interval. Old
  // data must never keep calling itself LIVE.
  const stale = live && Date.now() - Date.parse(status.latestSnapshotAt) >
    2 * captureIntervalMinutes * 60_000;
  setStatus(
    "[data-status-state]",
    lost ? "CONNECTION LOST · RETRYING" : stale ? "STALE · LAST CAPTURE BELOW" : live ? "LIVE" : "WAITING FOR LIVE DATA"
  );
  const dot = document.querySelector("[data-status-dot]");
  dot?.classList.toggle("live", live && !lost && !stale);
  dot?.classList.toggle("lost", lost || stale);
  setStatus("[data-status-asof]", live ? formatAsOfWat(status.latestSnapshotAt) : "—");
  const snapCount = feed?.snapshotCount ?? boards?.snapshotCount;
  setStatus("[data-status-snapshots]", typeof snapCount === "number" ? String(snapCount) : "—");
  // Observed capture interval from real snapshot timestamps (median gap).
  const times = (feed?.insights?.series?.reserve ?? [])
    .map((pt) => Date.parse(pt.at)).filter(Number.isFinite);
  const median = medianIntervalMinutes(times);
  if (median) captureIntervalMinutes = median;
  setStatus(
    "[data-status-cadence]",
    median ? (median >= 90 ? `${(median / 60).toFixed(1)}H` : `${Math.max(1, Math.round(median))}M`) : "—"
  );
  tickStatusBar();
}

let loadInFlight = false;
async function loadAll({ initial = false } = {}) {
  if (loadInFlight) return false;
  loadInFlight = true;
  try { return await loadAllInner({ initial }); }
  finally { loadInFlight = false; }
}
async function loadAllInner({ initial = false } = {}) {
  const prevAsOf = feed?.asOf ?? boards?.asOf ?? null;
  const prevSnapshots = feed?.snapshotCount ?? boards?.snapshotCount ?? null;
  const [nextStatus, nextFeed, nextBoards] = await Promise.all([
    loadJson("/api/status"),
    loadJson("/api/feed"),
    loadJson("/api/boards"),
  ]);
  const ok = Boolean(nextStatus || nextFeed || nextBoards);
  if (!ok) {
    // Keep the last good data on screen; only the status bar changes.
    pollFailures += 1;
    updateStatusBar();
    return false;
  }
  pollFailures = 0;
  lastPollOkAt = Date.now();
  if (nextStatus) status = nextStatus;
  if (nextFeed) feed = nextFeed;
  if (nextBoards) boards = nextBoards;
  const diff = diffNewEvents(seenEventKeys, feed?.events ?? []);
  seenEventKeys = diff.seen;
  if (seenEventKeys.size > 500) {
    seenEventKeys = new Set([...seenEventKeys].slice(-500));
  }
  // Highlight stays until a newer batch of events replaces it, so it
  // does not vanish on the next quiet poll before anyone sees it.
  if (initial) { freshEventKeys = new Set(); feedPendingNew = 0; }
  else if (diff.fresh.size) {
    freshEventKeys = diff.fresh;
    // Scrolled down reading older moves? Count the fresh ones behind a
    // pill instead of yanking the feed back to the top. At the top (or
    // not looking at the feed) they are simply in view.
    const scroller = document.querySelector("[data-feed-scroll]");
    feedPendingNew = feedScrollDecision({
      scrollTop: scroller?.scrollTop ?? 0,
      freshCount: diff.fresh.size,
      pendingNewCount: feedPendingNew,
    }).pendingNewCount;
  }
  else {
    const present = new Set((feed?.events ?? []).map(eventKey));
    freshEventKeys = new Set([...freshEventKeys].filter((k) => present.has(k)));
  }
  const nextAsOf = feed?.asOf ?? boards?.asOf ?? null;
  const nextSnapshots = feed?.snapshotCount ?? boards?.snapshotCount ?? null;
  dataChangedOnLastPoll = !initial && (nextAsOf !== prevAsOf || nextSnapshots !== prevSnapshots);
  updateStatusBar();
  render({ preserveScroll: !initial });
  if (!initial) refreshTrailSilently();
  return true;
}

// Poll every 60s; back off on failures; pause while the tab is hidden.
function schedulePoll() {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  pollTimer = setTimeout(async () => {
    await loadAll();
    schedulePoll();
  }, pollDelayMs(pollFailures, { sseConnected: Boolean(sseSource) }));
}

// Push updates: the server signals the instant a capture or fast scan
// lands; we refetch once. Reconnect backs off 1s -> 60s so a dropped
// server is never stormed. Polling above stays as the fallback.
function connectStream() {
  if (sseSource || status.live?.sseEnabled === false || typeof EventSource === "undefined") return;
  const source = new EventSource("/api/stream");
  sseSource = source;
  source.addEventListener("hello", () => { sseFailures = 0; });
  source.addEventListener("update", () => { if (!document.hidden) loadAll(); });
  source.onerror = () => {
    source.close();
    if (sseSource === source) sseSource = null;
    sseFailures += 1;
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = setTimeout(connectStream, sseReconnectDelayMs(sseFailures));
    schedulePoll(); // back to 60s polling while push is down
  };
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearTimeout(pollTimer);
  } else {
    loadAll().then(schedulePoll);
  }
});
setInterval(tickStatusBar, 1000);

const attribution = () =>
  `<p class="attribution-line">Data: CoinGecko API · ${
    status.latestSnapshotAt
      ? `as of ${esc(formatAsOfWat(status.latestSnapshotAt))}`
      : "as of — waiting for live connection"
  }</p>`;

const waiting = (what) => `
  <section class="waiting" role="status">
    <h2><span class="pulse" aria-hidden="true"></span>Waiting for live data</h2>
    <p>${what} needs two things: a CoinGecko API key set on the server, and a
    first snapshot. Until both are in place, this page stays empty. PoolHop
    does not fill the gap with sample numbers.</p>
  </section>`;

// Icon-only download button for cards: keeps cards compact, label lives
// in aria-label + tooltip so it stays clear for screen readers and hover.
const downloadIcon = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 21h16"/></svg>`;

const KIND_LABELS = {
  "launchpad-graduation": "Launchpad graduation",
  "new-pool-for-known-token": "New pool for known token",
  "large-liquidity-add": "Large liquidity add",
  "large-liquidity-remove": "Large liquidity remove",
};

// Before/after dumbbell: prior tracked reserve -> reserve after the move,
// only when both figures are real (new-pool events carry the share).
// Labels anchor to opposite ends of the track (see dumbbellLayout) so
// they can never overlap, however close the two figures are.
function dumbbell(ev) {
  if (ev.suspicion) return ""; // claimed reserve must not draw a before/after total
  if (typeof ev.reserveUsd !== "number" || typeof ev.shareOfPriorTokenReserve !== "number" || ev.shareOfPriorTokenReserve <= 0) return "";
  const before = ev.reserveUsd / ev.shareOfPriorTokenReserve;
  const after = before + ev.reserveUsd;
  const layout = dumbbellLayout(before, after);
  if (!layout) return "";
  return `<svg class="dumbbell" viewBox="0 0 ${layout.width} 38" role="img" aria-label="Tracked reserve before ${esc(formatUsd(before))}, after ${esc(formatUsd(after))}">
    <line x1="${layout.trackStart}" y1="11" x2="${layout.trackEnd}" y2="11" stroke="#263444" stroke-width="1.5"/>
    <line x1="${layout.beforeX.toFixed(1)}" y1="11" x2="${layout.afterX.toFixed(1)}" y2="11" stroke="#2dd4bf" stroke-width="2.5"/>
    <circle cx="${layout.beforeX.toFixed(1)}" cy="11" r="4.5" fill="#5d7183"/>
    <circle cx="${layout.afterX.toFixed(1)}" cy="11" r="4.5" fill="#2dd4bf"/>
    <text x="${layout.beforeLabel.x}" y="32" text-anchor="${layout.beforeLabel.anchor}" class="svg-label">${esc(formatUsd(before))} before</text>
    <text x="${layout.afterLabel.x}" y="32" text-anchor="${layout.afterLabel.anchor}" class="svg-label svg-label-after">${esc(formatUsd(after))} after</text></svg>`;
}

function eventCard(ev, index) {
  const token = ev.tokenSymbol || ev.tokenAddress || "Unknown token";
  const amount = formatUsd(ev.amountUsd);
  const reserve = formatUsd(ev.reserveUsd);
  const evidence = (ev.evidence ?? [])
    .filter((e) => e.explorerUrl)
    .map((e) => `<a href="${esc(e.explorerUrl)}" target="_blank" rel="noopener noreferrer">${e.txHash ? "transaction" : `pool${e.dex ? ` (${esc(e.dex)})` : ""}`}</a>`)
    .join(" · ");
  const isNew = freshEventKeys.has(eventKey(ev));
  const figure = amount
    ? `Liquidity ${ev.kind === "large-liquidity-remove" ? "removed" : "added"} <strong>${esc(amount)}</strong>`
    : reserve ? `Pool reserve <strong>${esc(reserve)}</strong>` : "";
  return `
    <article class="card event-card${isNew ? " is-new" : ""}">
      <div class="event-head">
        <span class="tag">${isNew ? "New · Detected" : "Detected"}${ev.source === "fast-scan" ? " · quick scan" : ""}</span>
        <span class="event-when">${esc(formatAsOfWat(ev.detectedAt) ?? "")}</span>
      </div>
      <h3 class="event-title">${avatarChip(ev.tokenSymbol ?? token, ev.tokenAddress)}<span>${esc(token)}</span></h3>
      <p class="event-kind">${esc(KIND_LABELS[ev.kind] ?? "Liquidity migration")}${suspicionBadge(ev.suspicion)}</p>
      ${ev.fromDex || ev.toDex || figure ? `<p class="event-route">${ev.fromDex || ev.toDex ? (isSameDexRoute(ev.fromDex, ev.toDex)
        ? `${dexBadge(ev.toDex)} Another pool on ${esc(ev.toDex)}`
        : `${ev.fromDex ? `${dexBadge(ev.fromDex)} ${esc(ev.fromDex)}` : "—"} <span class="route-arrow">→</span> ${ev.toDex ? `${dexBadge(ev.toDex)} ${esc(ev.toDex)}` : "—"}`) : ""}${figure ? `<span class="event-figure">${figure}</span>` : ""}</p>` : ""}
      ${dumbbell(ev)}
      <div class="event-foot">
        <p class="event-meta">${evidence ? `Evidence: ${evidence}` : ""}</p>
        <button type="button" class="share-btn share-btn-icon" data-share-event="${index}" aria-label="Preview share card" title="Preview share card">${downloadIcon}</button>
      </div>
    </article>`;
}

function staleBanner() {
  if (!feed?.asOf) return "";
  const ageMs = Date.now() - Date.parse(feed.asOf);
  if (!(ageMs > 2 * captureIntervalMinutes * 60_000)) return "";
  return `<section class="waiting stale-banner" role="status"><h2>Showing the last capture — it is stale</h2>
    <p>The latest snapshot is from ${esc(formatAsOfWat(feed.asOf))}. Captures normally land every
    ${captureIntervalMinutes} minutes, so something upstream is delayed. Figures below are real,
    but they are as of that time, not now.</p></section>`;
}

function feedBody() {
  if (!feed?.ok) return waiting("The Migration Feed");
  if (!feed.events?.length) {
    return `<section class="waiting" role="status">
      <h2>${feed.baselineOnly ? "First snapshot taken. Now watching for moves." : "No migrations detected yet"}</h2>
      <p>${feed.snapshotCount} snapshot(s) captured so far. The latest is from
      ${esc(formatAsOfWat(feed.asOf))}. ${feed.baselineOnly
        ? "One snapshot on its own cannot show a move. PoolHop compares each new capture with the one before it, and that is how graduations, new pools and large liquidity events get detected."
        : "When a graduation, a new pool or a large liquidity event is detected, it will show here with a link to the evidence."}</p>
    </section>`;
  }
  // Bounded scroll window: however many moves get detected, the feed
  // panel stays the same height and the rest of the page stays in reach.
  const n = feed.events.length;
  return `
  <section class="feed-panel" aria-label="Detected moves">
    <div class="feed-panel-head">
      <h2>Detected moves</h2>
      <span class="highlight-chip">${n} move${n === 1 ? "" : "s"} · newest first</span>
      <span class="feed-scroll-hint">scroll inside for older moves</span>
      <button type="button" class="feed-new-pill" data-feed-new-pill ${feedPendingNew > 0 ? "" : "hidden"}>↑ ${feedPendingNew} new move${feedPendingNew === 1 ? "" : "s"}</button>
    </div>
    <div class="feed-scroll" data-feed-scroll tabindex="0" role="region" aria-label="Detected moves, scrollable list">
      <div class="grid feed-grid">${feed.events.map(eventCard).join("")}</div>
    </div>
  </section>`;
}

function dexBody() {
  const board = boards?.dexShare;
  if (!boards?.ok || !board) return waiting("The DEX Share Board");
  if (board.status !== "live" || !board.dexes.length) {
    return `<section class="waiting" role="status"><h2>Not enough classified data yet</h2>
      <p>The latest snapshot, from ${esc(formatAsOfWat(board.asOf))}, has no pool with a
      known reserve. Without that, there is no share worth showing.</p></section>`;
  }
  const windowNote = (label, w) => w?.baselineAt
    ? `${label} change, compared with the snapshot from ${esc(formatAsOfWat(w.baselineAt))}${w.complete ? "" : " (partial window: the snapshots do not go back a full period yet)"}`
    : `${label} change: no earlier snapshot yet`;
  const rows = board.dexes.map((d, i) => `
    <tr>
      <td class="rank-cell">#${i + 1}</td>
      <td class="token-cell">${dexBadge(d.dex)}<span class="dex-name">${esc(d.dex)}</span>${d.suspiciousPools ? suspicionBadge({ reason: `${d.suspiciousPools} suspicious-reserve pool(s) on this DEX excluded from totals (${formatUsd(d.suspiciousReserveUsd) ?? "unknown"} claimed).` }) : ""}</td>
      <td>${pct(d.share)}</td>
      <td>${esc(formatUsd(d.reserveUsd) ?? "unknown")}</td>
      <td>${d.poolCount}</td>
      <td>${signedPp(d.h24.shareChangePp)}<br><span class="muted">${d.h24.migrationWins} wins · ${d.h24.migrationLosses} losses</span></td>
      <td>${signedPp(d.d7.shareChangePp)}<br><span class="muted">${d.d7.migrationWins} wins · ${d.d7.migrationLosses} losses</span></td>
    </tr>`).join("");
  return `
    <p class="board-note">Tracked reserve <strong>${esc(formatUsd(board.totalReserveUsd))}</strong>
    across ${board.knownReservePools} pools with known reserve in the
    ${esc(board.cohort ?? "tracked")} cohort, as of ${esc(formatAsOfWat(board.asOf))}.
    ${board.unknownReservePools ? `${board.unknownReservePools} pool(s) had an unknown reserve. They are left out of the shares, not counted as $0.` : ""}
    ${board.suspiciousPools ? `<span class="suspicion-note">⚠ ${suspiciousNote(board.suspiciousPools, board.suspiciousReserveUsd)}</span>` : ""}
    <br>${windowNote("24h", board.windows.h24)}. ${windowNote("7d", board.windows.d7)}.
    Wins and losses count the detected events in each window.</p>
    <div class="stat-boxes">
      <div class="stat-box"><span class="stat-box-label">TRACKED RESERVE</span><span class="stat-box-value">${esc(formatUsd(board.totalReserveUsd) ?? "—")}</span></div>
      <div class="stat-box"><span class="stat-box-label">POOLS WITH KNOWN RESERVE</span><span class="stat-box-value">${board.knownReservePools}</span></div>
      <div class="stat-box"><span class="stat-box-label">DEXES / LAUNCHPADS</span><span class="stat-box-value">${board.dexes.length}</span></div>
      <div class="stat-box"><span class="stat-box-label">TOP VENUE SHARE</span><span class="stat-box-value">${board.dexes[0] ? pct(board.dexes[0].share) : "—"}</span></div>
    </div>
    ${marimekkoSvg(board, boards.zombie)}
    <div class="table-wrap market-wrap"><table class="board market-table">
      <thead><tr><th class="rank-cell">#</th><th class="token-cell">DEX / launchpad</th><th>Share</th><th>Reserve</th><th>Pools</th><th>24h</th><th>7d</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <button type="button" class="share-btn" data-csv="dex">Download board as CSV</button>`;
}

function zombieBody() {
  const z = boards?.zombie;
  if (!boards?.ok || !z) return waiting("The Zombie Liquidity stat");
  const t = z.thresholds;
  const method = `A pool counts as zombie if its 24h volume is $${t.maxVolume24hUsd}
    or less <em>and</em> it had ${t.maxTxns24h} or fewer transactions in 24h.
    This covers the ${esc(z.cohort ?? "tracked")} cohort. If volume or transaction
    data is missing, the pool is unclassified and reported on its own. It is
    never folded into the headline number. Pools younger than ${t.minAgeHours}h
    are too young to classify.`;
  if (z.status !== "live" || z.zombieShare == null) {
    return `<section class="waiting" role="status"><h2>Not enough classified data yet</h2>
      <p>The latest snapshot, from ${esc(formatAsOfWat(z.asOf))}, has no classified
      reserve, so there is no zombie share worth showing yet.</p>
      <p>${method}</p></section>`;
  }
  const rows = z.byDex.map((d, i) => `
    <tr>
      <td class="rank-cell">#${i + 1}</td>
      <td class="token-cell">${dexBadge(d.dex)}<span class="dex-name">${esc(d.dex)}</span>${d.suspiciousPools ? suspicionBadge({ reason: `${d.suspiciousPools} suspicious-reserve pool(s) on this DEX excluded from classified reserve (${formatUsd(d.suspiciousReserveUsd) ?? "unknown"} claimed).` }) : ""}</td>
      <td>${pct(d.zombieShare)}</td>
      <td>${esc(formatUsd(d.zombieReserveUsd) ?? "—")}</td>
      <td>${d.zombiePools} zombie · ${d.activePools} active</td>
      <td>${d.unclassifiedPools}${d.unclassifiedReserveUsd != null ? ` (${esc(formatUsd(d.unclassifiedReserveUsd))})` : ""}</td>
    </tr>`).join("");
  return `
    <section class="headline-stat">
      <p class="headline-number">${pct(z.zombieShare)}</p>
      <p>of classified tracked reserve is in zombie pools. That is
      ${esc(formatUsd(z.zombieReserveUsd))} out of ${esc(formatUsd(z.classifiedReserveUsd))},
      across ${z.zombiePools} zombie pools and ${z.activePools} active pools,
      as of ${esc(formatAsOfWat(z.asOf))}.</p>
      <p class="muted">${z.unclassifiedPools} pool(s) unclassified
      ${z.unclassifiedReserveUsd != null ? `(${esc(formatUsd(z.unclassifiedReserveUsd))} reserve)` : "(reserve unknown)"};
      ${z.tooYoungPools} too young to classify.
      ${z.suspiciousPools ? `<span class="suspicion-note">⚠ ${suspiciousNote(z.suspiciousPools, z.suspiciousReserveUsd)}</span>` : ""} ${method}</p>
    </section>
    <div class="stat-boxes">
      <div class="stat-box"><span class="stat-box-label">ZOMBIE RESERVE</span><span class="stat-box-value">${esc(formatUsd(z.zombieReserveUsd) ?? "—")}</span></div>
      <div class="stat-box"><span class="stat-box-label">CLASSIFIED RESERVE</span><span class="stat-box-value">${esc(formatUsd(z.classifiedReserveUsd) ?? "—")}</span></div>
      <div class="stat-box"><span class="stat-box-label">ZOMBIE POOLS</span><span class="stat-box-value">${z.zombiePools}</span></div>
      <div class="stat-box"><span class="stat-box-label">ACTIVE POOLS</span><span class="stat-box-value">${z.activePools}</span></div>
    </div>
    <div class="table-wrap market-wrap"><table class="board market-table">
      <thead><tr><th class="rank-cell">#</th><th class="token-cell">DEX / launchpad</th><th>Zombie share</th><th>Zombie reserve</th><th>Pools</th><th>Unclassified</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

function shareBody() {
  const recap = recapPanel();
  if (!feed?.ok || !feed.events?.length) {
    if (recap) return recap + `<p class="board-note">Migration cards will appear here once moves are detected. Health cards are on each token's trail page.</p>`;
    return `
    ${waiting("Share Cards")}
    <div class="grid">
      <article class="card"><span class="tag">Migration card</span><h3>One detected move, one dated PNG</h3>
        <p>Every event in the Migration Feed has a card button. It opens a preview of a
        1200×630 card with the token, the from-DEX → to-DEX route, the amount
        where known, and the evidence pool. The CoinGecko credit and as-of time
        are printed on the card itself.</p></article>
      <article class="card"><span class="tag">Health card</span><h3>Token Liquidity Health Score</h3>
        <p>Each scored token on Token Trail gets the same kind of card: the score,
        whether it is partial or full, and all five parts. If an input is
        missing, the card says “no data” instead of guessing.</p></article>
    </div>
    <p class="board-note">Cards are never made from placeholder data. The card
    buttons only appear next to real detected events and real scores.</p>`;
  }
  return recap + `<p class="board-note">Pick a detected migration to preview its
    share card, then download or share it. It is a dated 1200×630 PNG with the CoinGecko credit printed on it.</p>
    <div class="grid">${feed.events.map(eventCard).join("")}</div>`;
}

let lastTrail = null;
let requestedTrail = null; // survives re-renders (loadAll renders again)
let renderedTrailFor = null;
let ohlcvState = { timeframe: "hour", candles: [], pool: null };

// --- Top-pool price chart (own SVG candles + volume, no libraries) ---
const TF_LABELS = { minute: "1m", hour: "1H", day: "1D" };

function topPoolOf(t) {
  const pools = [...(t.pools ?? [])].filter((p) => p.address);
  const countable = pools.filter((p) => !p.suspicion);
  return (countable.length ? countable : pools)
    .sort((a, b) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1))[0] ?? null;
}

function chartPanelHtml(t) {
  const top = topPoolOf(t);
  if (!top) return "";
  const buttons = Object.entries(TF_LABELS).map(([tf, label]) =>
    `<button type="button" class="tf-btn${tf === ohlcvState.timeframe ? " active" : ""}" data-tf="${tf}" aria-pressed="${tf === ohlcvState.timeframe}">${label}</button>`
  ).join("");
  return `
  <section class="insight-block chart-block">
    <h2>Top pool price · ${esc(top.dex)}</h2>
    <p class="board-note">Candles from the pool with the most tracked reserve
    (${esc(formatUsd(top.reserveUsd) ?? "reserve unknown")})${suspicionBadge(top.suspicion)}. Hover or tap a candle
    to read its open, high, low, close and volume. This is price context for
    the liquidity story, not a trading signal.</p>
    <div class="chart-toolbar">
      <div class="tf-switch" role="group" aria-label="Chart timeframe">${buttons}</div>
      <p class="chart-readout" id="chart-readout">Loading candles…</p>
    </div>
    <div class="chart-wrap" id="chart-wrap" data-pool="${esc(top.address)}">
      <p class="chart-state">Loading price history from CoinGecko…</p>
    </div>
    <p class="attribution-line" id="chart-attribution">Data: CoinGecko API · pool ${esc(top.address.slice(0, 6))}…${esc(top.address.slice(-4))}</p>
  </section>`;
}

function candleTimeLabel(tSec, timeframe) {
  const d = new Date(tSec * 1000);
  const opts = timeframe === "day"
    ? { day: "2-digit", month: "short", timeZone: "Africa/Lagos" }
    : { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Africa/Lagos" };
  return new Intl.DateTimeFormat("en-GB", opts).format(d);
}

function readoutHtml(c, timeframe) {
  if (!c) return "No candle selected.";
  const cls = c.c >= c.o ? "pos" : "neg";
  const vol = typeof c.v === "number" ? formatUsd(c.v) : "—";
  return `<span class="ro-time">${esc(candleTimeLabel(c.t, timeframe))} WAT</span>
    <span>O <b>${esc(formatPrice(c.o))}</b></span>
    <span>H <b>${esc(formatPrice(c.h))}</b></span>
    <span>L <b>${esc(formatPrice(c.l))}</b></span>
    <span>C <b class="${cls}">${esc(formatPrice(c.c))}</b></span>
    <span>VOL <b>${esc(vol ?? "—")}</b></span>`;
}

function ohlcvSvg(candles, timeframe) {
  const g = chartGeometry(candles, { width: 720, height: 340 });
  if (g.empty) return "";
  const grid = g.yTicks.map((tick) => `
    <line x1="${g.plot.x}" x2="${g.plot.x + g.plot.w}" y1="${tick.y.toFixed(1)}" y2="${tick.y.toFixed(1)}" class="chart-grid"/>
    <text x="${g.plot.x + g.plot.w + 8}" y="${(tick.y + 3.5).toFixed(1)}" class="chart-axis">${esc(tick.label)}</text>`).join("");
  const xLabels = g.xTicks.map((tick, i) => `
    <text x="${tick.x.toFixed(1)}" y="${g.height - 6}" text-anchor="${i === 0 ? "start" : i === g.xTicks.length - 1 ? "end" : "middle"}" class="chart-axis">${esc(candleTimeLabel(tick.t, timeframe))}</text>`).join("");
  const bars = g.candles.map((c, i) => `
    <g class="candle ${c.up ? "up" : "down"}" data-candle="${i}">
      <line x1="${c.cx.toFixed(1)}" x2="${c.cx.toFixed(1)}" y1="${c.wickTop.toFixed(1)}" y2="${c.wickBottom.toFixed(1)}" class="wick"/>
      <rect x="${c.bodyX.toFixed(1)}" y="${c.bodyY.toFixed(1)}" width="${c.bodyW.toFixed(1)}" height="${c.bodyH.toFixed(1)}" class="body"/>
      ${c.volH > 0 ? `<rect x="${c.bodyX.toFixed(1)}" y="${c.volY.toFixed(1)}" width="${c.bodyW.toFixed(1)}" height="${c.volH.toFixed(1)}" class="vol"/>` : ""}
    </g>`).join("");
  return `<svg class="ohlcv-svg" viewBox="0 0 ${g.width} ${g.height}" role="img"
    aria-label="Price candles, ${candles.length} ${esc(timeframe)} candles, latest close ${esc(formatPrice(g.last.c))}">
    ${grid}
    <line x1="${g.plot.x}" x2="${g.plot.x + g.plot.w}" y1="${g.volBase.toFixed(1)}" y2="${g.volBase.toFixed(1)}" class="chart-grid"/>
    ${bars}
    <line id="chart-crosshair" class="chart-crosshair" y1="${g.plot.y}" y2="${g.volBase.toFixed(1)}" x1="-10" x2="-10"/>
    ${xLabels}
  </svg>`;
}

let lastOhlcvFetch = { key: null, at: 0 };
async function loadOhlcv(scope, timeframe, { silent = false } = {}) {
  const wrap = scope.querySelector("#chart-wrap");
  const readout = scope.querySelector("#chart-readout");
  const attribution = scope.querySelector("#chart-attribution");
  if (!wrap) return;
  const pool = wrap.dataset.pool;
  const keepCandles = silent && ohlcvState.pool === pool && ohlcvState.timeframe === timeframe
    ? ohlcvState.candles : [];
  ohlcvState = { timeframe, candles: keepCandles, pool };
  scope.querySelectorAll("[data-tf]").forEach((btn) => {
    const active = btn.dataset.tf === timeframe;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  if (!keepCandles.length) readout.textContent = "Loading candles…";
  const fetchKey = `${pool}|${timeframe}`;
  if (silent && keepCandles.length && lastOhlcvFetch.key === fetchKey &&
      Date.now() - lastOhlcvFetch.at < 55_000) {
    wrap.innerHTML = ohlcvSvg(keepCandles, timeframe);
    wireChartHover(scope);
    return;
  }
  lastOhlcvFetch = { key: fetchKey, at: Date.now() };
  try {
    const res = await fetch(`/api/pool/${encodeURIComponent(pool)}/ohlcv?timeframe=${timeframe}&limit=100`);
    const body = await res.json();
    if (ohlcvState.pool !== pool || ohlcvState.timeframe !== timeframe) return; // stale response
    if (!res.ok || !body.candles?.length) {
      throw new Error(body.error ?? "CoinGecko returned no candles for this pool and timeframe.");
    }
    ohlcvState.candles = body.candles;
    wrap.innerHTML = ohlcvSvg(body.candles, timeframe);
    wrap.scrollLeft = wrap.scrollWidth; // narrow screens start at the latest candles + axis
    readout.innerHTML = readoutHtml(body.candles[body.candles.length - 1], timeframe);
    if (attribution) {
      attribution.textContent = `Data: CoinGecko API · as of ${formatAsOfWat(body.asOf)} · ${body.candles.length} ${timeframe} candles · pool ${pool.slice(0, 6)}…${pool.slice(-4)}`;
    }
    wireChartHover(scope);
  } catch (err) {
    if (ohlcvState.pool !== pool || ohlcvState.timeframe !== timeframe) return;
    if (keepCandles.length) return; // silent refresh failed: keep last good chart
    wrap.innerHTML = `<p class="chart-state">Price history unavailable for this panel. ${esc(err.message)} The rest of the trail above is still live.</p>`;
    readout.textContent = "No candles loaded.";
  }
}

function wireChartHover(scope) {
  const wrap = scope.querySelector("#chart-wrap");
  const readout = scope.querySelector("#chart-readout");
  const svg = wrap?.querySelector(".ohlcv-svg");
  if (!svg) return;
  const g = chartGeometry(ohlcvState.candles, { width: 720, height: 340 });
  const crosshair = svg.querySelector("#chart-crosshair");
  const pick = (event) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const x = ((event.clientX - rect.left) / rect.width) * g.width;
    let best = 0, bestDist = Infinity;
    g.candles.forEach((c, i) => {
      const d = Math.abs(c.cx - x);
      if (d < bestDist) { bestDist = d; best = i; }
    });
    const c = g.candles[best];
    if (crosshair) { crosshair.setAttribute("x1", c.cx); crosshair.setAttribute("x2", c.cx); }
    svg.querySelectorAll(".candle").forEach((el, i) => el.classList.toggle("selected", i === best));
    readout.innerHTML = readoutHtml(c, ohlcvState.timeframe);
  };
  svg.addEventListener("pointermove", pick);
  svg.addEventListener("pointerdown", pick);
}

function trailHtml(t) {
  const tok = t.token;
  const bullets = t.health.components.map((c) => {
    const scored = typeof c.points === "number";
    const width = scored ? Math.min(100, (c.points / c.max) * 100) : 0;
    return `<div class="bullet-row">
      <span class="bullet-label">${esc(c.label)} <span class="muted">/ ${c.max}</span></span>
      <span class="bullet-track" role="img" aria-label="${esc(c.label)}: ${scored ? `${c.points} of ${c.max}` : "no data"}">
        ${scored ? `<span class="bullet-fill" style="width:${width.toFixed(1)}%"></span>` : `<span class="bullet-nodata">no data</span>`}
      </span>
      <span class="bullet-points">${scored ? c.points : "—"}</span>
      <span class="bullet-detail">${esc(c.detail)}</span>
    </div>`;
  }).join("");
  const frag = t.fragmentation;
  const fragBar = t.pools.filter((p) => typeof p.shareOfTokenReserve === "number")
    .sort((a, b) => b.shareOfTokenReserve - a.shareOfTokenReserve)
    .map((p, i) => `<span class="frag-seg" style="width:${(p.shareOfTokenReserve * 100).toFixed(2)}%;background:${dexColor(p.dex, i)}" title="${esc(p.dex)} ${pct(p.shareOfTokenReserve)}"></span>`)
    .join("");
  const poolRows = [...t.pools].reverse().map((p, i) => `
    <tr>
      <td class="rank-cell">#${i + 1}</td>
      <td class="token-cell">${dexBadge(p.dex)}${pairCell({ symbol: p.tokenSymbol ?? tok.symbol, quote: quoteOf(p), address: tok.address })}${suspicionBadge(p.suspicion)}</td>
      <td>${mcapCell(p.marketCapUsd, p.fdvUsd)}</td>
      <td>${priceCell(p.priceUsd)}</td>
      <td class="age-cell">${ageFromIso(p.createdAt, t.asOf)}</td>
      <td>${compactInt(p.txns24h)}</td>
      <td>${usdCell(p.volume24hUsd)}</td>
      <td>${compactInt(p.uniqueTraders24h)}</td>
      <td>${usdCell(p.reserveUsd)}</td>
      <td>${p.shareOfTokenReserve != null ? pct(p.shareOfTokenReserve) : "—"}</td>
      <td>${signedPct(p.priceChangePct?.h24)}</td>
      <td><a href="${esc(p.explorerUrl)}" target="_blank" rel="noopener noreferrer">pool</a></td>
    </tr>`).join("");
  const flags = [
    tok.gtScore != null ? `GT score ${tok.gtScore.toFixed(0)}/100` : null,
    tok.holderCount != null ? `${tok.holderCount.toLocaleString("en-US")} holders` : null,
    tok.holdersTrend ? `holders ${tok.holdersTrend.changePct >= 0 ? "+" : ""}${tok.holdersTrend.changePct.toFixed(2)}% in 7d` : null,
    tok.mintAuthority != null ? `mint authority: ${esc(tok.mintAuthority)}` : null,
    tok.freezeAuthority != null ? `freeze authority: ${esc(tok.freezeAuthority)}` : null,
    tok.isHoneypot != null ? `honeypot: ${esc(tok.isHoneypot)}` : null,
    tok.developerHoldingPct != null ? `developer holds ${tok.developerHoldingPct}%` : null,
    tok.launchpad ? `launchpad graduation ${tok.launchpad.completed ? "completed" : `${tok.launchpad.graduationPercentage ?? "—"}%`}` : null,
  ].filter(Boolean).join(" · ");
  return `
  <section class="headline-stat">
    <p class="eyebrow">${esc(tok.symbol ?? "Token")}${tok.name && tok.name !== tok.symbol ? ` · ${esc(tok.name)}` : ""}</p>
    <p class="headline-number">${t.health.score != null ? t.health.score.toFixed(1) : "—"}<span class="headline-unit"> / 100</span></p>
    <p>Liquidity Health Score: ${esc(t.health.label)}. ${t.verdict ? esc(t.verdict) : ""}</p>
    ${tok.suspiciousPools ? `<p class="suspicion-note">⚠ ${suspiciousNote(tok.suspiciousPools, tok.suspiciousReserveUsd)}</p>` : ""}
    <p class="muted">${flags}</p>
    <div class="stat-boxes trail-stats">
      <div class="stat-box"><span class="stat-box-label">PRICE</span><span class="stat-box-value">${priceCell(tok.priceUsd)}</span></div>
      <div class="stat-box"><span class="stat-box-label">MCAP</span><span class="stat-box-value">${mcapCell(tok.marketCapUsd, tok.fdvUsd)}</span></div>
      <div class="stat-box"><span class="stat-box-label">TRACKED RESERVE</span><span class="stat-box-value">${usdCell(tok.totalReserveUsd)}</span></div>
      <div class="stat-box"><span class="stat-box-label">VOLUME 24H</span><span class="stat-box-value">${usdCell(tok.volume24hUsd)}</span></div>
      <div class="stat-box"><span class="stat-box-label">HOLDERS</span><span class="stat-box-value">${compactInt(tok.holderCount)}</span></div>
      <div class="stat-box"><span class="stat-box-label">POOLS · DEXES</span><span class="stat-box-value">${frag.poolCount} · ${frag.dexCount}</span></div>
    </div>
    <div class="bullets">${bullets}</div>
    ${t.health.score != null ? `<button type="button" class="share-btn share-btn-icon" data-share-health aria-label="Preview health card" title="Preview health card">${downloadIcon}</button>` : ""}
  </section>
  ${chartPanelHtml(t)}
  <section class="insight-block"><h2>Fragmentation: ${esc(frag.label)}</h2>
    <p class="board-note">${frag.poolCount} pool(s) across ${frag.dexCount} DEX(es)${frag.topPoolShare != null ? `. The top pool holds ${pct(frag.topPoolShare)} of the tracked reserve, and the effective pool count is ${frag.effectivePools}` : ""}. Each segment's width is that pool's share of the tracked reserve.</p>
    ${fragBar ? `<div class="frag-bar" role="img" aria-label="Pool share of tracked reserve">${fragBar}</div>` : ""}
    <div class="table-wrap market-wrap"><table class="board market-table">
      <thead><tr><th class="rank-cell">#</th><th class="token-cell">Pool</th><th>MCAP</th><th>Price</th><th>Age</th><th>TXNS 24H</th><th>Volume 24H</th><th>Traders</th><th>Reserve</th><th>Share</th><th>24H %</th><th>Evidence</th></tr></thead>
      <tbody>${poolRows || `<tr><td colspan="12" class="empty-cell">No pools returned for this token.</td></tr>`}</tbody>
    </table></div>
    <p class="attribution-line">Data: CoinGecko API · as of ${esc(formatAsOfWat(t.asOf))} · panels: pools ${esc(t.panels.pools)}, info ${esc(t.panels.info)}, data ${esc(t.panels.data)}, holders ${esc(t.panels.holders ?? "unavailable")}</p>
  </section>`;
}

async function traceToken(address, out) {
  out.innerHTML = `<section class="waiting" role="status"><h2><span class="pulse" aria-hidden="true"></span>Tracing…</h2>
    <p>Pulling this token's pools, token info and market data from CoinGecko: <code>${esc(address)}</code>.</p></section>`;
  try {
    const res = await fetch(`/api/trail/${encodeURIComponent(address)}`);
    const body = await res.json();
    if (!res.ok || !body.ok) throw new Error(body.error ?? `Trail lookup failed (HTTP ${res.status}).`);
    lastTrail = body;
    renderedTrailFor = address;
    out.innerHTML = trailHtml(body);
    wireTrailButtons(out);
  } catch (err) {
    out.innerHTML = `<section class="waiting" role="status"><h2>Trail unavailable</h2>
      <p>${esc(err.message)} PoolHop will not show a made-up trail instead.</p></section>`;
  }
}

// Live refresh of an open trail: same address, no "Tracing…" wipe, user
// input and scroll position untouched. On failure the last good trail
// stays on screen.
let trailRefreshInFlight = false;
async function refreshTrailSilently() {
  if (currentRoute !== "trail" || !requestedTrail || renderedTrailFor !== requestedTrail) return;
  if (trailRefreshInFlight) return;
  const out = document.getElementById("trail-result");
  if (!out) return;
  trailRefreshInFlight = true;
  try {
    const res = await fetch(`/api/trail/${encodeURIComponent(requestedTrail)}`);
    const body = await res.json();
    if (!res.ok || !body.ok) return;
    if (currentRoute !== "trail" || renderedTrailFor !== requestedTrail) return;
    const scrollY = window.scrollY;
    lastTrail = body;
    out.innerHTML = trailHtml(body);
    wireTrailButtons(out, { silentChart: true });
    window.scrollTo(0, scrollY);
  } catch {
    /* keep last good trail */
  } finally {
    trailRefreshInFlight = false;
  }
}

function wireTrailButtons(scope, { silentChart = false } = {}) {
  scope.querySelectorAll("[data-tf]").forEach((btn) => {
    btn.addEventListener("click", () => loadOhlcv(scope, btn.dataset.tf));
  });
  if (scope.querySelector("#chart-wrap")) loadOhlcv(scope, ohlcvState.timeframe, { silent: silentChart });
  scope.querySelector("[data-share-health]")?.addEventListener("click", () => {
    if (!lastTrail) return;
    openCardPreview({
      svg: healthShareCardSvg({
        tokenSymbol: lastTrail.token.symbol,
        tokenAddress: lastTrail.token.address,
        health: lastTrail.health,
        asOf: lastTrail.asOf,
      }),
      filename: shareCardFilename("health", lastTrail.token.symbol || lastTrail.token.address, lastTrail.asOf),
      kind: "health",
      label: lastTrail.token.symbol || lastTrail.token.address,
      trigger: scope.querySelector("[data-share-health]"),
    });
  });
}

const views = {
  feed: () => `
    <section class="hero">
      <p class="eyebrow">01 · Migration Feed · Detected Events</p>
      <h1>Where Solana liquidity moves, and when.</h1>
      <p class="lede">PoolHop watches Solana's long tail for launchpad graduations,
      new pools on other DEXes, and large liquidity adds and removes. It works
      from timestamped CoinGecko snapshots. Every move is marked as detected
      and links to the pool it came from, so you can check it yourself.</p>
      ${attribution()}
    </section>
    ${digestStrip()}
    ${staleBanner()}
    ${feedHighlights()}
    ${marketBoardSection()}
    ${feedBody()}
    ${insightsSections()}
    ${feed?.events?.length ? "" : `<div class="grid">
      <article class="card"><span class="tag">Detected</span><h3>Launchpad graduations</h3>
        <p>A token finishes its launchpad bonding curve and moves to a DEX pool. The destination pool is linked.</p></article>
      <article class="card"><span class="tag">Detected</span><h3>New pools for known tokens</h3>
        <p>A token that is already tracked somewhere opens a new pool on another DEX. It only counts if the pool opens with real money in it: at least $10,000, and at least 10% of what was tracked before.</p></article>
      <article class="card"><span class="tag">Detected</span><h3>Large liquidity events</h3>
        <p>One add or remove of $25,000 or more, with the transaction linked as evidence.</p></article>
    </div>`}`,

  trail: () => `
    <section class="hero">
      <p class="eyebrow">02 · Token Trail · Cross-DEX Liquidity Structure</p>
      <h1>Where did this token's liquidity go?</h1>
      <p class="lede">Paste a Solana token address. You will see its pools across DEXes
      in the order they were created, the top pool's price chart, how holders
      are spread and whether their count is growing, the safety flags, and a
      Liquidity Health Score with every part shown. Nothing is hidden inside
      the score.</p>
      ${attribution()}
    </section>
    <form class="search-row" id="trail-form">
      <input name="address" placeholder="Solana token address" autocomplete="off" spellcheck="false" aria-label="Solana token address">
      <button type="submit">Trace liquidity</button>
    </form>
    <div id="trail-result">${status.connected || feed?.ok
      ? `<section class="waiting" role="status"><h2>Ready when you are</h2>
         <p>Paste a Solana token address above, or click a token in the
         fragmentation board or graduation watch. Either way, you get its pools
         across DEXes and its Liquidity Health Score.</p></section>`
      : waiting("Token Trail")}</div>`,

  dex: () => `
    <section class="hero">
      <p class="eyebrow">03 · DEX Share Board · Reserve Distribution</p>
      <h1>Who holds the reserve?</h1>
      <p class="lede">Each Solana DEX and launchpad's share of the tracked long-tail
      reserve, plus who gained or lost ground from detected moves over the last
      24 hours and 7 days.</p>
      ${attribution()}
    </section>
    ${dexBody()}`,

  zombie: () => `
    <section class="hero">
      <p class="eyebrow">04 · Zombie Liquidity · Inactive Reserve</p>
      <h1>Money sitting in pools nobody trades.</h1>
      <p class="lede">How much tracked reserve is stuck in pools with almost no
      volume or transactions in 24 hours, split by DEX. The exact cutoff is
      written next to the number, so you know what “zombie” means here.</p>
      ${attribution()}
    </section>
    ${zombieBody()}`,

  share: () => `
    <section class="hero">
      <p class="eyebrow">05 · Share Cards · Dated Media Export</p>
      <h1>Turn a detected move into a card you can post.</h1>
      <p class="lede">Preview a dated PNG card of a detected migration or a token's
      Liquidity Health Score, ready for X or a newsletter. The CoinGecko credit
      and as-of time are printed on the image.</p>
      ${attribution()}
    </section>
    ${shareBody()}`,

  methodology: () => `
    <section class="prose">
      <p class="eyebrow">06 · Methodology · Detection Rules &amp; Scoring Formula</p>
      <h2>How PoolHop detects a migration</h2>
      <p>PoolHop takes timestamped snapshots of Solana pools from the CoinGecko
      API: top by reserve, trending, and newest, five pages of each, deduped
      by pool address. Then it compares each snapshot with the one before it.
      For the largest pools, it also pulls liquidity events on the DEXes where
      CoinGecko tracks them. Every event is labelled <strong>detected</strong>.
      That word matters: PoolHop is reading changes between snapshots, not
      watching the chain live, so it does not claim certainty it does not have.
      Each event carries the pool addresses it came from, so anyone can check
      it on an explorer. When in doubt, PoolHop would rather miss a move than
      report one that did not happen.</p>
      <table>
        <tr><th>Event</th><th>Published threshold</th></tr>
        <tr><td>Launchpad graduation</td><td>The launchpad marks graduation complete, or a migrated destination pool appears, for a tracked token.</td></tr>
        <tr><td>New pool for known token</td><td>Opens with at least $10,000 reserve <em>and</em> at least 10% of the token's previously tracked reserve.</td></tr>
        <tr><td>Large liquidity add / remove</td><td>Single event of at least $25,000 reported by the API.</td></tr>
      </table>

      <h2>Liquidity Health Score (0–100)</h2>
      <p>The formula is published below, and every part shows the numbers that
      went into it. If an input is missing, that part is marked “no data”, the
      total is worked out from what is left, and the score is labelled partial.
      PoolHop does not quietly fill in a guess.</p>
      <table>
        <tr><th>Component</th><th>Max</th><th>What it measures</th></tr>
        <tr><td>Consolidation</td><td>25</td><td>How much of the token's tracked reserve sits in its top pool. Liquidity spread thin across many pools scores lower.</td></tr>
        <tr><td>Depth</td><td>20</td><td>Reserve relative to fully diluted valuation, log-scaled between 0.1% and 20%.</td></tr>
        <tr><td>Activity</td><td>20</td><td>24-hour volume compared with reserve, plus the balance between buyers and sellers.</td></tr>
        <tr><td>Holder structure</td><td>15</td><td>7-day holder-count trend and top-10 holder concentration.</td></tr>
        <tr><td>Safety</td><td>20</td><td>GT score, mint/freeze authority, honeypot flag, developer holding share.</td></tr>
      </table>

      <h2>Token Trail chart and holder trend</h2>
      <p>The price chart shows candles for the token's top pool by tracked
      reserve, at 1-minute, 1-hour or 1-day steps, with volume under the
      price. It is there as context for the liquidity story. PoolHop does
      not turn it into a buy or sell signal. The holder trend compares the
      first and last holder counts in CoinGecko's 7-day holders series for
      the token. That trend feeds the holder-structure part of the health
      score. If the series is missing or too thin to state a trend, that
      part falls back to top-10 concentration alone and the score is
      labelled partial, with the missing input named.</p>

      <h2>DEX Share Board</h2>
      <p>Shares come from the latest snapshot: each DEX's known reserve divided
      by the total known tracked reserve. Pools with an unknown reserve are
      counted and left out of that total. They are never treated as $0. The
      24h and 7d changes compare against the snapshot closest to that far back.
      If the snapshots do not go back a full window yet, the board says so and
      gives the date of the snapshot it actually used. Wins and losses count
      detected events in the window.</p>

      <h2>Suspicious reserve</h2>
      <p>Some pools claim a huge reserve that nobody trades against — for
      example a new pool stating hundreds of millions of dollars of reserve
      with a few hundred dollars of daily volume. That reserve is almost
      certainly inflated, and counting it would poison every total on this
      site. So a pool is flagged <strong>⚠ Suspicious reserve</strong> when
      its reserve is at least $1,000,000 <em>and</em> its 24-hour volume is
      under 0.1% of that reserve. For scale, the quietest legitimate
      million-dollar pool in our captures still traded about 0.5% of its
      reserve in a day. Flagged pools stay listed and labelled everywhere
      they appear — tables, feed, token trail, cards, CSV — but their
      reserve is excluded from tracked reserve, DEX shares, zombie share,
      flow amounts and health-score inputs, and the excluded count and
      claimed amount are shown next to the totals. It is a sanity check,
      not proof of a scam, and a pool with unknown volume is never flagged
      on missing data.</p>

      <h2>Zombie Liquidity</h2>
      <p>A pool is <strong>zombie</strong> if its 24-hour volume is $100 or less
      <em>and</em> it had 5 or fewer transactions in 24 hours. The headline share
      is zombie reserve divided by classified reserve, meaning zombie plus
      active. If volume or transaction data is missing, the pool is
      <strong>unclassified</strong> and its reserve is reported separately.
      Pools younger than 24 hours are too young to classify. The cohort is
      named next to every figure.</p>

      <h2>Flow, fragmentation, graduation watch</h2>
      <p>The flow diagram only draws detected events that have both a from-DEX
      and a to-DEX. Single-sided adds and removes are counted, but no route is
      invented for them. Fragmentation ranks tracked tokens with at least
      $25,000 in tracked reserve and 2 or more pools, by effective pool count:
      1 ÷ the sum of squared pool shares. A score of 1.0 means one pool
      effectively holds everything. Graduation watch lists launchpad pools in
      the latest snapshot by reserve. It is a watch list, not a prediction.
      The “today in liquidity” digest and the sparklines come from the same
      dated snapshots. With only one snapshot, there is nothing to compare
      against yet, so detection starts at the next capture.</p>

      <h2>Share Cards</h2>
      <p>Cards are made in your browser from a real detected event or a real
      health score. Never from placeholder data. If a figure is missing, it is
      left off the card. Partial scores say they are partial. Every card
      carries “Data: CoinGecko API” and its as-of time in WAT.</p>

      <h2>Honest data rules</h2>
      <ul>
        <li>No sample or made-up market data, ever. Without a live connection, the page shows a waiting state instead.</li>
        <li>If data is stale, the page says so and shows its as-of time. If one endpoint is blocked, only its panel goes down, with the reason shown.</li>
        <li>Every data view carries “Data: CoinGecko API” and an as-of timestamp in WAT.</li>
        <li>Snapshots are append-only. Old captures are never overwritten, so any detected event can be checked against the captures it came from.</li>
        <li>Between full captures, a quick scan of new and trending pools runs every 2 minutes, so a graduation or a new pool usually shows within about 2 minutes instead of waiting for the next full capture. Quick-scan moves are marked as detected, same as full-capture ones, and the next full capture confirms them. The server pushes each update to this page the moment it lands. Numbers only change when real new data arrives. If the connection drops, the last good data stays on screen and the status bar says so.</li>
        <li>API credits are counted as the server spends them. If spending ever gets close to the budget, the quick scan slows down, then pauses. Full captures keep running either way, and the status bar says which mode the scan is in.</li>
      </ul>
      ${attribution()}
    </section>`,
};

// --- Share-card preview modal ---
// Clicking a card icon opens a preview first — nothing downloads until
// Bright (or any visitor) chooses Download PNG or Share inside the modal.
// The modal lives in #card-modal-root, outside #app, so live SSE/poll
// re-renders of the page can never close or break an open preview.
// Recap/board CSV buttons stay direct downloads: they are data files,
// not cards, so there is nothing to preview.
let cardModal = null; // { id, svg, filename, title, text, pngBlob, pngUrl, svgUrl, trigger, status }
let cardModalSeq = 0;

const shareIcon = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4"/><path d="m15.4 6.5-6.8 4"/></svg>`;

// Rasterise an SVG card to a PNG blob in the browser.
async function renderCardPng(svg) {
  const svgUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error("card image failed to load"));
      img.src = svgUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 630;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(img, 0, 0, 1200, 630);
    const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("canvas PNG unavailable");
    return png;
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

function cardModalRoot() {
  let root = document.getElementById("card-modal-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "card-modal-root";
    document.body.appendChild(root);
  }
  return root;
}

function setModalStatus(message) {
  const el = document.querySelector("[data-card-modal-status]");
  if (el) el.textContent = message ?? "";
}

function paintCardModal() {
  const root = cardModalRoot();
  if (!cardModal) { root.innerHTML = ""; return; }
  // Repainting replaces the focused button; remember which modal
  // control had focus so keyboard users are not dropped to <body>
  // (which would also break Esc, whose listener lives in the modal).
  const active = document.activeElement;
  const focusKey = root.contains(active)
    ? [...active.attributes].map((a) => a.name).find((n) => n.startsWith("data-card-modal"))
    : null;
  const m = cardModal;
  const ready = m.status === "ready";
  const failed = m.status === "error";
  root.innerHTML = `
  <div class="card-modal-backdrop" data-card-modal-backdrop>
    <div class="card-modal" role="dialog" aria-modal="true" aria-labelledby="card-modal-title">
      <div class="card-modal-head">
        <p class="eyebrow">Share card preview</p>
        <button type="button" class="card-modal-close" data-card-modal-close aria-label="Close preview">✕</button>
      </div>
      <h2 id="card-modal-title" class="card-modal-title" title="${esc(m.title)}">${esc(m.title)}</h2>
      <div class="card-modal-stage">
        <img class="card-modal-img" src="${m.pngUrl ?? m.svgUrl}" alt="${esc(m.title)}" width="1200" height="630">
        ${m.status === "rendering" ? `<p class="card-modal-loading" role="status"><span class="pulse" aria-hidden="true"></span>Making the PNG…</p>` : ""}
        ${failed ? `<p class="card-modal-error" role="alert">The PNG could not be made in this browser. You can try again, download the SVG version, or share the page link.</p>` : ""}
      </div>
      <p class="card-modal-status" data-card-modal-status aria-live="polite"></p>
      <div class="card-modal-actions">
        ${failed
          ? `<button type="button" class="share-btn card-modal-btn" data-card-modal-retry>Try PNG again</button>
             <button type="button" class="share-btn card-modal-btn" data-card-modal-download-svg>Download SVG</button>`
          : `<button type="button" class="share-btn card-modal-btn card-modal-btn-primary" data-card-modal-download ${ready ? "" : "disabled"}>${downloadIcon} Download PNG</button>`}
        <button type="button" class="share-btn card-modal-btn" data-card-modal-share ${m.status === "rendering" ? "disabled" : ""}>${shareIcon} Share</button>
        <button type="button" class="share-btn card-modal-btn" data-card-modal-close>Close</button>
      </div>
    </div>
  </div>`;
  root.querySelector("[data-card-modal-backdrop]").addEventListener("mousedown", (e) => {
    if (e.target === e.currentTarget) closeCardModal();
  });
  root.querySelectorAll("[data-card-modal-close]").forEach((btn) =>
    btn.addEventListener("click", closeCardModal));
  root.querySelector("[data-card-modal-download]")?.addEventListener("click", downloadFromModal);
  root.querySelector("[data-card-modal-download-svg]")?.addEventListener("click", downloadSvgFromModal);
  root.querySelector("[data-card-modal-retry]")?.addEventListener("click", () => { void makeModalPng(); });
  root.querySelector("[data-card-modal-share]")?.addEventListener("click", () => { void shareFromModal(); });
  root.querySelector(".card-modal").addEventListener("keydown", onModalKeydown);
  if (focusKey) root.querySelector(`[${focusKey}]:not([disabled])`)?.focus({ preventScroll: true });
}

function onModalKeydown(e) {
  if (!cardModal) return;
  if (e.key === "Escape") { e.preventDefault(); closeCardModal(); return; }
  if (e.key !== "Tab") return;
  const focusables = [...document.querySelectorAll(
    ".card-modal button:not([disabled])")].filter((el) => el.offsetParent !== null);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

async function makeModalPng() {
  const m = cardModal;
  if (!m) return;
  const id = m.id;
  m.status = "rendering";
  paintCardModal();
  try {
    const png = await renderCardPng(m.svg);
    if (!cardModal || cardModal.id !== id) return; // closed/replaced meanwhile
    if (m.pngUrl) URL.revokeObjectURL(m.pngUrl);
    m.pngBlob = png;
    m.pngUrl = URL.createObjectURL(png);
    m.status = "ready";
    paintCardModal();
    document.querySelector("[data-card-modal-download]")?.focus();
  } catch {
    if (!cardModal || cardModal.id !== id) return;
    m.status = "error";
    paintCardModal();
    document.querySelector("[data-card-modal-retry]")?.focus();
  }
}

function openCardPreview({ svg, filename, kind, label, trigger }) {
  if (cardModal) closeCardModal({ restoreFocus: false });
  const id = ++cardModalSeq;
  cardModal = {
    id,
    svg,
    filename,
    kind,
    title: modalTitle(kind, label),
    text: shareText(kind, label),
    pngBlob: null,
    pngUrl: null,
    svgUrl: URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" })),
    trigger: trigger ?? document.activeElement,
    status: "rendering",
  };
  document.body.classList.add("card-modal-open");
  paintCardModal();
  document.querySelector(".card-modal-close")?.focus();
  void makeModalPng();
}

function closeCardModal({ restoreFocus = true } = {}) {
  if (!cardModal) return;
  const { pngUrl, svgUrl, trigger } = cardModal;
  cardModal = null;
  cardModalSeq += 1; // invalidate any in-flight PNG render
  if (pngUrl) URL.revokeObjectURL(pngUrl);
  if (svgUrl) URL.revokeObjectURL(svgUrl);
  cardModalRoot().innerHTML = "";
  document.body.classList.remove("card-modal-open");
  if (!restoreFocus) return;
  if (trigger?.isConnected) trigger.focus();
  else {
    app.setAttribute("tabindex", "-1");
    app.focus({ preventScroll: true });
  }
}

function downloadFromModal() {
  if (!cardModal?.pngUrl) return;
  triggerDownload(cardModal.pngUrl, cardModal.filename);
  setModalStatus("Download started.");
}

function downloadSvgFromModal() {
  if (!cardModal?.svgUrl) return;
  triggerDownload(cardModal.svgUrl, cardModal.filename.replace(/\.png$/, ".svg"));
  setModalStatus("SVG download started.");
}

async function copyPageLink() {
  const url = location.href;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      return true;
    }
    throw new Error("clipboard api unavailable");
  } catch {
    // Older/insecure-context fallback.
    try {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

async function shareFromModal() {
  const m = cardModal;
  if (!m) return;
  const file = m.pngBlob
    ? new File([m.pngBlob], m.filename, { type: "image/png" })
    : null;
  let canShareFiles = false;
  try {
    canShareFiles = Boolean(file && navigator.canShare?.({ files: [file] }));
  } catch { canShareFiles = false; }
  const mode = decideShare({
    hasShare: typeof navigator.share === "function",
    canShareFiles,
    hasPng: Boolean(m.pngBlob),
    hasClipboard: Boolean(navigator.clipboard?.writeText) || typeof document.execCommand === "function",
  });
  if (mode === "file" || mode === "link") {
    try {
      if (mode === "file") {
        await navigator.share({ files: [file], title: m.title, text: m.text });
        setModalStatus(shareStatusMessage("shared-file"));
      } else {
        await navigator.share({ title: m.title, text: m.text, url: location.href });
        setModalStatus(shareStatusMessage("shared-link"));
      }
      return;
    } catch (err) {
      if (classifyShareError(err) === "cancelled") {
        setModalStatus(shareStatusMessage("cancelled"));
        return;
      }
      // Fall through to copy-link; never claim the share worked.
    }
  }
  if (mode === "none") {
    setModalStatus(shareStatusMessage("unsupported"));
    return;
  }
  const copied = await copyPageLink();
  setModalStatus(shareStatusMessage(copied ? "copied" : "copy-failed"));
}

const csvCell = (c) => {
  let s = String(c ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula guard
  return `"${s.replaceAll('"', '""')}"`;
};
const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\n");

function triggerDownload(url, filename) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Ticker tape under the status bar, built from the same real market
// rows the feed already loaded (no new data, no network). One fixed
// placeholder element in index.html; rebuilt only when the content
// signature changes, so live SSE/poll re-renders never duplicate the
// tape or restart its animation mid-scroll.
let tickerSignature = null;
function updateTicker() {
  const tape = document.querySelector("[data-ticker]");
  if (!tape) return;
  const pools = [...(feed?.insights?.market?.pools ?? [])]
    .filter((pool) => pool.tokenSymbol && typeof pool.priceUsd === "number")
    .sort((a, b) => (b.volume24hUsd ?? -Infinity) - (a.volume24hUsd ?? -Infinity))
    .slice(0, 14);
  if (pools.length < 4) return; // keep last good tape; never invent rows
  const items = pools.map((pool) => {
    const change = pool.priceChangePct?.h24;
    const cls = typeof change === "number" && change < 0 ? "neg" : "pos";
    const changeHtml = typeof change === "number"
      ? ` <i class="${cls}">${change > 0 ? "+" : ""}${Math.abs(change) >= 1000 ? change.toLocaleString("en-US", { maximumFractionDigits: 0 }) : change.toFixed(2)}%</i>`
      : "";
    return `<span><b>${esc(pool.tokenSymbol)}</b>${pool.suspicion ? " ⚠ suspicious reserve" : ""} ${priceCell(pool.priceUsd)}${changeHtml}</span>`;
  });
  const signature = items.join("");
  if (signature === tickerSignature && !tape.hidden) return;
  tickerSignature = signature;
  tape.innerHTML = `<div class="ticker-track">${signature}${signature}</div>`;
  tape.hidden = false;
}

// Card spotlight hover: one delegated listener for the whole page,
// rAF-throttled, fine pointers only. CSS vars feed the radial glow in
// styles.css; reduced-motion and touch devices skip it entirely.
let spotlightFrame = null;
document.addEventListener("pointermove", (e) => {
  if (spotlightFrame || e.pointerType !== "mouse") return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const card = e.target.closest?.(".event-card");
  if (!card) return;
  const { clientX, clientY } = e;
  spotlightFrame = requestAnimationFrame(() => {
    spotlightFrame = null;
    const r = card.getBoundingClientRect();
    if (!r.width || !r.height) return;
    card.style.setProperty("--mx", `${((clientX - r.left) / r.width) * 100}%`);
    card.style.setProperty("--my", `${((clientY - r.top) / r.height) * 100}%`);
  });
}, { passive: true });

function render({ preserveScroll = false } = {}) {
  const route = (location.hash.replace("#/", "") || "feed").split("?")[0];
  const view = views[route] ?? views.feed;
  const routeChanged = route !== currentRoute;
  currentRoute = route;
  const scrollY = window.scrollY;
  // Feed scroll window position survives live re-renders, so a reader
  // halfway through older moves is not thrown back to the top.
  const oldFeedScroll = document.querySelector("[data-feed-scroll]");
  const savedFeedScroll = oldFeedScroll && !routeChanged
    ? { top: oldFeedScroll.scrollTop, height: oldFeedScroll.scrollHeight }
    : null;
  // Preserve trail input (value, focus, cursor) across live re-renders.
  const oldInput = document.querySelector("#trail-form input[name=address]");
  const savedInput = oldInput
    ? { value: oldInput.value, focused: document.activeElement === oldInput,
        start: oldInput.selectionStart, end: oldInput.selectionEnd }
    : null;
  if (route === "trail" && routeChanged) renderedTrailFor = null; // DOM wiped on entry
  // Keep an open trail across live re-renders; the silent refresh then
  // updates it in place instead of flashing back to the ready state.
  const savedTrailHtml = route === "trail" && !routeChanged && renderedTrailFor
    ? document.getElementById("trail-result")?.innerHTML : null;
  app.innerHTML = view();
  if (savedTrailHtml) {
    const out = document.getElementById("trail-result");
    if (out) { out.innerHTML = savedTrailHtml; wireTrailButtons(out, { silentChart: true }); }
  }
  if (savedInput && route === "trail") {
    const input = document.querySelector("#trail-form input[name=address]");
    if (input) {
      if (savedInput.value) input.value = savedInput.value;
      if (savedInput.focused) {
        input.focus();
        try { input.setSelectionRange(savedInput.start, savedInput.end); } catch { /* noop */ }
      }
    }
  }
  document.querySelectorAll(".site-nav a").forEach((a) =>
    a.classList.toggle("active", a.dataset.route === route)
  );
  document.querySelectorAll("[data-share-event]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ev = feed?.events?.[Number(btn.dataset.shareEvent)];
      if (!ev) return;
      openCardPreview({
        svg: migrationShareCardSvg(ev),
        filename: shareCardFilename("migration", ev.tokenSymbol || ev.tokenAddress, ev.detectedAt),
        kind: "migration",
        label: ev.tokenSymbol || ev.tokenAddress,
        trigger: btn,
      });
    });
  });
  document.querySelectorAll("[data-share-recap]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const digest = feed?.insights?.digest;
      if (!digest) return;
      openCardPreview({
        svg: recapShareCardSvg(digest, feed.events ?? []),
        filename: shareCardFilename("recap", "solana-liquidity", digest.asOf),
        kind: "recap",
        label: null,
        trigger: btn,
      });
    });
  });
  document.querySelectorAll("[data-csv='recap']").forEach((btn) => {
    btn.addEventListener("click", () => {
      const d = feed?.insights?.digest;
      if (!d || d.status !== "live") return;
      const hop = d.biggestMoveToday;
      const rows = [
        ["metric", "value", "as_of", "source"],
        ["tracked_reserve_usd", d.trackedReserveUsd ?? "", d.asOf, "CoinGecko API"],
        ["pools_tracked", d.poolCount, d.asOf, "CoinGecko API"],
        ["dexes_tracked", d.dexCount, d.asOf, "CoinGecko API"],
        ["detected_moves_today", d.eventsToday ?? "", d.asOf, "CoinGecko API"],
        ["biggest_hop_today", hop ? `${hop.tokenSymbol ?? hop.tokenAddress} ${routeDescription(hop.fromDex, hop.toDex, " -> ") ?? ""}`.trim() : "none yet today", d.asOf, "CoinGecko API"],
        ["biggest_hop_today_usd", hop?.amountUsd ?? "", d.asOf, "CoinGecko API"],
        ["zombie_share_of_classified", d.zombieShare ?? "", d.asOf, "CoinGecko API"],
        ["pools_created_last_24h", d.newPools24h, d.asOf, "CoinGecko API"],
        ["suspicious_pools_excluded", d.suspiciousPools ?? 0, d.asOf, "CoinGecko API"],
        ["suspicious_reserve_excluded_usd", d.suspiciousReserveUsd ?? "", d.asOf, "CoinGecko API"],
        ["biggest_hop_today_suspicious_reserve", hop?.suspicion ? "yes" : "no", d.asOf, "CoinGecko API"],
      ];
      const csv = toCsv(rows);
      triggerDownload(URL.createObjectURL(new Blob([csv], { type: "text/csv" })), "poolhop-daily-recap.csv");
    });
  });
  document.querySelector("[data-csv='dex']")?.addEventListener("click", () => {
    const board = boards?.dexShare;
    if (!board) return;
    const rows = [
      ["dex", "share_pct", "reserve_usd", "pools", "tokens", "share_change_24h_pp", "share_change_7d_pp", "suspicious_pools_excluded", "suspicious_reserve_excluded_usd", "as_of", "source"],
      ...board.dexes.map((d) => [
        d.dex, d.share != null ? (d.share * 100).toFixed(2) : "", d.reserveUsd ?? "",
        d.poolCount, d.tokenCount, d.h24.shareChangePp ?? "", d.d7.shareChangePp ?? "",
        d.suspiciousPools ?? 0, d.suspiciousReserveUsd ?? "",
        board.asOf, "CoinGecko API",
      ]),
    ];
    const csv = rows.map((r) => r.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(",")).join("\n");
    triggerDownload(URL.createObjectURL(new Blob([csv], { type: "text/csv" })), "poolhop-dex-share-board.csv");
  });
  document.querySelectorAll("[data-trail-token]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-stop-row]")) return; // evidence link
      sessionStorage.setItem("poolhop-trail-token", el.dataset.trailToken);
      if (el.tagName === "TR") location.hash = "#/trail";
    });
    if (el.tagName === "TR") {
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          sessionStorage.setItem("poolhop-trail-token", el.dataset.trailToken);
          location.hash = "#/trail";
        }
      });
    }
  });
  document.querySelectorAll("[data-market-mode]").forEach((btn) => {
    btn.addEventListener("click", () => { marketMode = btn.dataset.marketMode; render({ preserveScroll: true }); });
  });
  document.querySelectorAll("[data-market-window]").forEach((btn) => {
    btn.addEventListener("click", () => { marketWindow = btn.dataset.marketWindow; render({ preserveScroll: true }); });
  });
  const form = document.getElementById("trail-form");
  if (form) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const address = new FormData(form).get("address")?.toString().trim();
      if (!address) return;
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
        document.getElementById("trail-result").innerHTML =
          `<section class="waiting" role="status"><h2>That address does not look right</h2>
           <p>A Solana token address is 32-44 characters, letters and numbers only
           (no 0, O, I or l). Check what you pasted and try again.</p></section>`;
        return;
      }
      requestedTrail = address;
      traceToken(address, document.getElementById("trail-result"));
    });
    const pending = sessionStorage.getItem("poolhop-trail-token");
    if (pending) {
      sessionStorage.removeItem("poolhop-trail-token");
      requestedTrail = pending;
    }
    if (requestedTrail && renderedTrailFor !== requestedTrail) {
      form.querySelector("input[name=address]").value = requestedTrail;
      traceToken(requestedTrail, document.getElementById("trail-result"));
    }
  }
  // Restore the feed window: same reading position, shifted by however
  // much height fresh cards added above it. At the top it stays pinned
  // to 0 so new moves land in view.
  const feedScroll = document.querySelector("[data-feed-scroll]");
  const feedPill = document.querySelector("[data-feed-new-pill]");
  if (feedScroll) {
    if (savedFeedScroll && preserveScroll) {
      const delta = feedScroll.scrollHeight - savedFeedScroll.height;
      feedScroll.scrollTop = feedPendingNew > 0 && savedFeedScroll.top > 24
        ? savedFeedScroll.top + Math.max(0, delta)
        : savedFeedScroll.top;
    }
    feedScroll.addEventListener("scroll", () => {
      if (feedScroll.scrollTop <= 24 && feedPendingNew > 0) {
        feedPendingNew = 0;
        if (feedPill) feedPill.hidden = true;
      }
    }, { passive: true });
    feedPill?.addEventListener("click", () => {
      feedPendingNew = 0;
      feedPill.hidden = true;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      feedScroll.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
    });
  }
  animateDigestNumbers();
  updateTicker();
  if (dataChangedOnLastPoll) {
    document.querySelectorAll(".digest, .grid, .insight-block, .headline-stat, .highlight-panel")
      .forEach((el) => el.classList.add("live-flash"));
    dataChangedOnLastPoll = false;
  }
  window.scrollTo(0, preserveScroll && !routeChanged ? scrollY : 0);
}

// Animated headline numbers (digest), reduced-motion safe. Values are the
// real figures; animation only interpolates the display toward them.
const prevDigestValues = new Map();
function animateDigestNumbers() {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.querySelectorAll(".digest-value").forEach((el, idx) => {
    const text = el.textContent.trim();
    const m = text.match(/^(\$?)([\d,.]+)([Mk%]?)$/);
    if (!m) return;
    const target = Number(m[2].replaceAll(",", ""));
    if (!Number.isFinite(target)) return;
    const from = prevDigestValues.get(idx) ?? 0;
    prevDigestValues.set(idx, target);
    if (reduced || from === target) { el.textContent = text; return; }
    const decimals = (m[2].split(".")[1] ?? "").length;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / 700);
      const eased = 1 - (1 - t) ** 3;
      el.textContent = `${m[1]}${(from + (target - from) * eased).toFixed(decimals)}${m[3]}`;
      if (t < 1) requestAnimationFrame(tick);
      else el.textContent = text;
    };
    requestAnimationFrame(tick);
  });
}

window.addEventListener("hashchange", () => render());
render();
loadAll({ initial: true }).then(() => { connectStream(); schedulePoll(); });

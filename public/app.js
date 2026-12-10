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

const app = document.getElementById("app");
let status = { connected: false, state: "waiting-for-key", latestSnapshotAt: null };
let feed = null; // /api/feed payload, null until loaded
let boards = null; // /api/boards payload, null until loaded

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
  const W = 720, H = Math.max(180, Math.max(left.size, right.size) * 52 + 30);
  // Cap the drawn height so a single detected route reads as a ribbon,
  // not a filled panel; ribbons scale up as more routes are detected.
  const usable = Math.min(H - 28, Math.max(72, Math.max(left.size, right.size) * 56));
  const layout = (map) => {
    const total = [...map.values()].reduce((s, v) => s + v, 0) || 1;
    let y = (H - usable) / 2;
    const nodes = new Map();
    for (const [name, value] of [...map.entries()].sort((a, b) => b[1] - a[1])) {
      const h = Math.max(16, (value / total) * usable - 8);
      nodes.set(name, { y, h, value, cursor: y });
      y += h + 8;
    }
    return nodes;
  };
  const L = layout(left), R = layout(right);
  const totalWeight = [...left.values()].reduce((s, v) => s + v, 0) || 1;
  let ribbons = "", labels = "";
  for (const e of edges) {
    const l = L.get(e.from), r = R.get(e.to);
    const lh = Math.max(3, (weight(e) / totalWeight) * usable - 2);
    const rh = lh;
    const x1 = 190, x2 = W - 190;
    ribbons += `<path d="M ${x1} ${l.cursor} C ${x1 + 130} ${l.cursor}, ${x2 - 130} ${r.cursor}, ${x2} ${r.cursor}
      L ${x2} ${r.cursor + rh} C ${x2 - 130} ${r.cursor + rh}, ${x1 + 130} ${l.cursor + lh}, ${x1} ${l.cursor + lh} Z"
      fill="${dexColor(e.to)}" opacity="0.45"><title>${esc(e.from)} → ${esc(e.to)}: ${e.events} event(s)${typeof e.reserveUsd === "number" ? `, ${esc(formatUsd(e.reserveUsd))}` : ""}</title></path>`;
    l.cursor += lh + 1; r.cursor += rh + 1;
  }
  for (const [name, n] of L) {
    labels += `<rect x="178" y="${n.y}" width="12" height="${n.h}" fill="${dexColor(name)}"/>
      <text x="168" y="${n.y + n.h / 2 + 4}" text-anchor="end" class="svg-label">${esc(name)}</text>`;
  }
  for (const [name, n] of R) {
    labels += `<rect x="${W - 190}" y="${n.y}" width="12" height="${n.h}" fill="${dexColor(name)}"/>
      <text x="${W - 168}" y="${n.y + n.h / 2 + 4}" class="svg-label">${esc(name)}</text>`;
  }
  return `<figure class="flow-figure">
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="DEX to DEX liquidity flow diagram" class="flow-svg">${ribbons}${labels}</svg>
    <figcaption>Thicker ribbon means ${useReserve ? "more reserve moved in detected events" : "more detected events (reserve unknown)"}.
    ${flow.singleSidedEvents} single-sided add/remove event(s) had no detected route, so they are not drawn.</figcaption></figure>`;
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
    if (w > 122) {
      segs += `<text x="${(x + 6).toFixed(1)}" y="${H - 14}" class="svg-label">${esc(d.dex)} ${pct(d.share, 0)}</text>`;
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
      ${stat(formatUsd(d.trackedReserveUsd) ?? "—", `tracked reserve · ${d.poolCount} pools · ${d.dexCount} DEXes`, sparkline(series?.reserve, { label: "tracked reserve" }))}
      ${stat(d.zombieShare != null ? pct(d.zombieShare) : "—", "zombie share of classified reserve", sparkline(series?.zombie, { label: "zombie share" }))}
      ${stat(String(d.eventsDetected), d.baselineOnly ? "detected moves (first snapshot taken; comparisons start with the next one)" : "detected moves")}
      ${stat(String(d.newPools24h), "pools in this cohort created in the last 24h")}
    </div>
    ${d.biggestMove ? `<p class="board-note">Largest detected move: <strong>${esc(d.biggestMove.tokenSymbol ?? "token")}</strong>
      ${esc(KIND_LABELS[d.biggestMove.kind] ?? d.biggestMove.kind)}${d.biggestMove.amountUsd != null ? ` · ${esc(formatUsd(d.biggestMove.amountUsd))}` : ""}.</p>` : ""}
  </section>`;
}

function insightsSections() {
  const ins = feed?.insights;
  if (!ins || ins.digest.status !== "live") return "";
  const flowHtml = ins.flow.edges.length
    ? alluvialSvg(ins.flow)
    : `<p class="board-note">No DEX-to-DEX move has been detected yet. This diagram is drawn only from detected events, so it stays empty until a graduation or a new pool on another DEX is captured. So far there have been ${ins.flow.singleSidedEvents} single-sided event(s).</p>`;
  const fragRows = ins.fragmentation.tokens.map((t) => `
    <tr><td><a href="#/trail" data-trail-token="${esc(t.tokenAddress)}">${esc(t.tokenSymbol ?? t.tokenAddress.slice(0, 6))}</a></td>
    <td>${esc(formatUsd(t.totalReserveUsd))}</td><td>${t.poolCount} pools · ${t.dexCount} DEXes</td>
    <td>${t.effectivePools} effective</td><td>${pct(t.topPoolShare, 0)} in top pool</td><td>${esc(t.label)}</td></tr>`).join("");
  const watchRows = ins.graduationWatch.pools.map((p) => `
    <tr><td><a href="#/trail" data-trail-token="${esc(p.tokenAddress)}">${esc(p.tokenSymbol ?? p.tokenAddress.slice(0, 6))}</a></td>
    <td>${esc(p.dex)}</td><td>${esc(formatUsd(p.reserveUsd) ?? "unknown")}</td>
    <td>${esc(formatUsd(p.volume24hUsd) ?? "unknown")}</td>
    <td>${p.ageHours != null ? `${p.ageHours < 1 ? `${Math.round(p.ageHours * 60)}m` : `${p.ageHours.toFixed(1)}h`} old` : "age unknown"}</td>
    <td><a href="${esc(p.explorerUrl)}" target="_blank" rel="noopener noreferrer">pool</a></td></tr>`).join("");
  return `
  <section class="insight-block"><h2>Where liquidity flowed</h2>${flowHtml}</section>
  <section class="insight-block"><h2>Most fragmented liquidity</h2>
    <p class="board-note">Tokens with at least ${esc(formatUsd(ins.fragmentation.minReserveUsd))} in tracked reserve and 2 or more pools, ranked by effective pool count. That is roughly how many pools the reserve acts like it is split across. Click a token to see its trail.</p>
    ${fragRows ? `<div class="table-wrap"><table class="board"><tr><th>Token</th><th>Tracked reserve</th><th>Spread</th><th>Effective pools</th><th>Top pool</th><th>Label</th></tr>${fragRows}</table></div>` : `<p class="board-note">No tracked token meets the fragmentation cutoff in the latest snapshot yet.</p>`}
  </section>
  <section class="insight-block"><h2>Graduation watch</h2>
    <p class="board-note">${ins.graduationWatch.totalLaunchpadPools} launchpad pool(s) in the latest snapshot, largest reserve first. This is just a watch list, not a prediction. Reserve, volume and age are shown as captured.</p>
    ${watchRows ? `<div class="table-wrap"><table class="board"><tr><th>Token</th><th>Launchpad</th><th>Reserve</th><th>24h volume</th><th>Age</th><th>Evidence</th></tr>${watchRows}</table></div>` : `<p class="board-note">No launchpad pools in the latest snapshot cohort.</p>`}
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

async function loadAll() {
  [status, feed, boards] = await Promise.all([
    loadJson("/api/status").then((s) => s ?? status),
    loadJson("/api/feed"),
    loadJson("/api/boards"),
  ]);
  document.querySelectorAll("[data-asof]").forEach((el) => {
    el.textContent = status.latestSnapshotAt
      ? `as of ${formatAsOfWat(status.latestSnapshotAt)}`
      : "as of — waiting for live connection";
  });
  const live = Boolean(status.latestSnapshotAt);
  const setStatus = (sel, text) => {
    const el = document.querySelector(sel);
    if (el) el.textContent = text;
  };
  setStatus("[data-status-state]", live ? "LIVE" : "WAITING FOR LIVE DATA");
  document.querySelector("[data-status-dot]")?.classList.toggle("live", live);
  setStatus("[data-status-asof]", live ? formatAsOfWat(status.latestSnapshotAt) : "—");
  const snapCount = feed?.snapshotCount ?? boards?.snapshotCount;
  setStatus("[data-status-snapshots]", typeof snapCount === "number" ? String(snapCount) : "—");
  // Observed capture interval from real snapshot timestamps (median gap).
  const times = (feed?.insights?.series?.reserve ?? [])
    .map((pt) => Date.parse(pt.at)).filter(Number.isFinite).sort((a, b) => a - b);
  let cadence = "—";
  if (times.length >= 2) {
    const gaps = times.slice(1).map((t, i) => (t - times[i]) / 60000).sort((a, b) => a - b);
    const median = gaps[Math.floor(gaps.length / 2)];
    cadence = median >= 90 ? `${(median / 60).toFixed(1)}H` : `${Math.max(1, Math.round(median))}M`;
  }
  setStatus("[data-status-cadence]", cadence);
  render();
}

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

const KIND_LABELS = {
  "launchpad-graduation": "Launchpad graduation",
  "new-pool-for-known-token": "New pool for known token",
  "large-liquidity-add": "Large liquidity add",
  "large-liquidity-remove": "Large liquidity remove",
};

// Before/after dumbbell: prior tracked reserve -> reserve after the move,
// only when both figures are real (new-pool events carry the share).
function dumbbell(ev) {
  if (typeof ev.reserveUsd !== "number" || typeof ev.shareOfPriorTokenReserve !== "number" || ev.shareOfPriorTokenReserve <= 0) return "";
  const before = ev.reserveUsd / ev.shareOfPriorTokenReserve;
  const after = before + ev.reserveUsd;
  const max = after || 1;
  const x = (v) => 8 + (v / max) * 244;
  return `<svg class="dumbbell" viewBox="0 0 260 44" role="img" aria-label="Tracked reserve before ${esc(formatUsd(before))}, after ${esc(formatUsd(after))}">
    <line x1="${x(before).toFixed(1)}" y1="16" x2="${x(after).toFixed(1)}" y2="16" stroke="#2dd4bf" stroke-width="2.5"/>
    <circle cx="${x(before).toFixed(1)}" cy="16" r="5" fill="#5d7183"/>
    <circle cx="${x(after).toFixed(1)}" cy="16" r="5" fill="#2dd4bf"/>
    <text x="${x(before).toFixed(1)}" y="38" text-anchor="middle" class="svg-label">${esc(formatUsd(before))} before</text>
    <text x="${x(after).toFixed(1)}" y="38" text-anchor="end" class="svg-label">${esc(formatUsd(after))} after</text></svg>`;
}

function eventCard(ev, index) {
  const token = ev.tokenSymbol || ev.tokenAddress || "Unknown token";
  const amount = formatUsd(ev.amountUsd);
  const reserve = formatUsd(ev.reserveUsd);
  const evidence = (ev.evidence ?? [])
    .filter((e) => e.explorerUrl)
    .map((e) => `<a href="${esc(e.explorerUrl)}" target="_blank" rel="noopener noreferrer">${e.txHash ? "transaction" : `pool${e.dex ? ` (${esc(e.dex)})` : ""}`}</a>`)
    .join(" · ");
  return `
    <article class="card event-card">
      <span class="tag">Detected</span>
      <h3>${esc(token)}</h3>
      <p class="event-kind">${esc(KIND_LABELS[ev.kind] ?? "Liquidity migration")}</p>
      ${ev.fromDex || ev.toDex ? `<p class="event-route">${esc(ev.fromDex ?? "—")} → ${esc(ev.toDex ?? "—")}</p>` : ""}
      ${amount ? `<p>Liquidity ${ev.kind === "large-liquidity-remove" ? "removed" : "added"}: <strong>${esc(amount)}</strong></p>` : ""}
      ${!amount && reserve ? `<p>Pool reserve: <strong>${esc(reserve)}</strong></p>` : ""}
      ${dumbbell(ev)}
      <p class="event-meta">${esc(formatAsOfWat(ev.detectedAt) ?? "")}${evidence ? ` · Evidence: ${evidence}` : ""}</p>
      <button type="button" class="share-btn" data-share-event="${index}">Download share card (PNG)</button>
    </article>`;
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
  return `<div class="grid">${feed.events.map(eventCard).join("")}</div>`;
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
  const rows = board.dexes.map((d) => `
    <tr>
      <td>${esc(d.dex)}</td>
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
    <br>${windowNote("24h", board.windows.h24)}. ${windowNote("7d", board.windows.d7)}.
    Wins and losses count the detected events in each window.</p>
    ${marimekkoSvg(board, boards.zombie)}
    <div class="table-wrap"><table class="board">
      <tr><th>DEX / launchpad</th><th>Share</th><th>Reserve</th><th>Pools</th><th>24h</th><th>7d</th></tr>
      ${rows}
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
  const rows = z.byDex.map((d) => `
    <tr>
      <td>${esc(d.dex)}</td>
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
      ${z.tooYoungPools} too young to classify. ${method}</p>
    </section>
    <div class="table-wrap"><table class="board">
      <tr><th>DEX / launchpad</th><th>Zombie share</th><th>Zombie reserve</th><th>Pools</th><th>Unclassified</th></tr>
      ${rows}
    </table></div>`;
}

function shareBody() {
  const digest = feed?.insights?.digest;
  const recap = digest?.status === "live"
    ? `<section class="headline-stat"><h2>Today in liquidity: recap card</h2>
       <p>One dated PNG with the tracked reserve, zombie share, detected moves and the largest move. Made for posting on X or dropping into a newsletter.</p>
       <button type="button" class="share-btn" data-share-recap>Download recap card (PNG)</button></section>`
    : "";
  if (!feed?.ok || !feed.events?.length) {
    if (recap) return recap + `<p class="board-note">Migration cards will appear here once moves are detected. Health cards are on each token's trail page.</p>`;
    return `
    ${waiting("Share Cards")}
    <div class="grid">
      <article class="card"><span class="tag">Migration card</span><h3>One detected move, one dated PNG</h3>
        <p>Every event in the Migration Feed has a download button. It makes a
        1200×630 card with the token, the from-DEX → to-DEX route, the amount
        where known, and the evidence pool. The CoinGecko credit and as-of time
        are printed on the card itself.</p></article>
      <article class="card"><span class="tag">Health card</span><h3>Token Liquidity Health Score</h3>
        <p>Each scored token on Token Trail gets the same kind of card: the score,
        whether it is partial or full, and all five parts. If an input is
        missing, the card says “no data” instead of guessing.</p></article>
    </div>
    <p class="board-note">Cards are never made from placeholder data. The download
    buttons only appear next to real detected events and real scores.</p>`;
  }
  return recap + `<p class="board-note">Pick a detected migration and download its
    share card. It is a dated 1200×630 PNG with the CoinGecko credit printed on it.</p>
    <div class="grid">${feed.events.map(eventCard).join("")}</div>`;
}

let lastTrail = null;
let requestedTrail = null; // survives re-renders (loadAll renders again)
let renderedTrailFor = null;
let ohlcvState = { timeframe: "hour", candles: [], pool: null };

// --- Top-pool price chart (own SVG candles + volume, no libraries) ---
const TF_LABELS = { minute: "1m", hour: "1H", day: "1D" };

function topPoolOf(t) {
  return [...(t.pools ?? [])]
    .filter((p) => p.address)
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
    (${esc(formatUsd(top.reserveUsd) ?? "reserve unknown")}). Hover or tap a candle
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

async function loadOhlcv(scope, timeframe) {
  const wrap = scope.querySelector("#chart-wrap");
  const readout = scope.querySelector("#chart-readout");
  const attribution = scope.querySelector("#chart-attribution");
  if (!wrap) return;
  const pool = wrap.dataset.pool;
  ohlcvState = { timeframe, candles: [], pool };
  scope.querySelectorAll("[data-tf]").forEach((btn) => {
    const active = btn.dataset.tf === timeframe;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  readout.textContent = "Loading candles…";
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
  const poolRows = [...t.pools].reverse().map((p) => `
    <tr><td>${esc(p.dex)}</td><td>${esc(formatUsd(p.reserveUsd) ?? "unknown")}</td>
    <td>${p.shareOfTokenReserve != null ? pct(p.shareOfTokenReserve) : "—"}</td>
    <td>${esc(formatUsd(p.volume24hUsd) ?? "unknown")}</td>
    <td>${p.createdAt ? esc(formatAsOfWat(p.createdAt)) : "unknown"}</td>
    <td><a href="${esc(p.explorerUrl)}" target="_blank" rel="noopener noreferrer">pool</a></td></tr>`).join("");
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
    <p class="muted">${flags}</p>
    <div class="bullets">${bullets}</div>
    ${t.health.score != null ? `<button type="button" class="share-btn" data-share-health>Download health card (PNG)</button>` : ""}
  </section>
  ${chartPanelHtml(t)}
  <section class="insight-block"><h2>Fragmentation: ${esc(frag.label)}</h2>
    <p class="board-note">${frag.poolCount} pool(s) across ${frag.dexCount} DEX(es)${frag.topPoolShare != null ? `. The top pool holds ${pct(frag.topPoolShare)} of the tracked reserve, and the effective pool count is ${frag.effectivePools}` : ""}. Each segment's width is that pool's share of the tracked reserve.</p>
    ${fragBar ? `<div class="frag-bar" role="img" aria-label="Pool share of tracked reserve">${fragBar}</div>` : ""}
    <div class="table-wrap"><table class="board">
      <tr><th>DEX</th><th>Reserve</th><th>Share</th><th>24h volume</th><th>Pool created</th><th>Evidence</th></tr>
      ${poolRows || `<tr><td colspan="6">No pools returned for this token.</td></tr>`}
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

function wireTrailButtons(scope) {
  scope.querySelectorAll("[data-tf]").forEach((btn) => {
    btn.addEventListener("click", () => loadOhlcv(scope, btn.dataset.tf));
  });
  if (scope.querySelector("#chart-wrap")) loadOhlcv(scope, ohlcvState.timeframe);
  scope.querySelector("[data-share-health]")?.addEventListener("click", () => {
    if (!lastTrail) return;
    downloadCard(
      healthShareCardSvg({
        tokenSymbol: lastTrail.token.symbol,
        tokenAddress: lastTrail.token.address,
        health: lastTrail.health,
        asOf: lastTrail.asOf,
      }),
      shareCardFilename("health", lastTrail.token.symbol || lastTrail.token.address, lastTrail.asOf)
    );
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
      <p class="lede">Download a dated PNG of a detected migration or a token's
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
      </ul>
      ${attribution()}
    </section>`,
};

// Rasterise an SVG card to PNG in the browser; fall back to downloading the
// SVG itself if canvas rasterisation is unavailable.
async function downloadCard(svg, filename) {
  const svgUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = svgUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 630;
    canvas.getContext("2d").drawImage(img, 0, 0, 1200, 630);
    const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("canvas PNG unavailable");
    triggerDownload(URL.createObjectURL(png), filename);
  } catch {
    triggerDownload(svgUrl, filename.replace(/\.png$/, ".svg"));
    return;
  }
  URL.revokeObjectURL(svgUrl);
}

function triggerDownload(url, filename) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function render() {
  const route = (location.hash.replace("#/", "") || "feed").split("?")[0];
  const view = views[route] ?? views.feed;
  if (route === "trail") renderedTrailFor = null; // DOM is about to be wiped
  app.innerHTML = view();
  document.querySelectorAll(".site-nav a").forEach((a) =>
    a.classList.toggle("active", a.dataset.route === route)
  );
  document.querySelectorAll("[data-share-event]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ev = feed?.events?.[Number(btn.dataset.shareEvent)];
      if (!ev) return;
      downloadCard(
        migrationShareCardSvg(ev),
        shareCardFilename("migration", ev.tokenSymbol || ev.tokenAddress, ev.detectedAt)
      );
    });
  });
  document.querySelector("[data-share-recap]")?.addEventListener("click", () => {
    const digest = feed?.insights?.digest;
    if (!digest) return;
    downloadCard(
      recapShareCardSvg(digest, feed.events ?? []),
      shareCardFilename("recap", "solana-liquidity", digest.asOf)
    );
  });
  document.querySelector("[data-csv='dex']")?.addEventListener("click", () => {
    const board = boards?.dexShare;
    if (!board) return;
    const rows = [
      ["dex", "share_pct", "reserve_usd", "pools", "tokens", "share_change_24h_pp", "share_change_7d_pp", "as_of", "source"],
      ...board.dexes.map((d) => [
        d.dex, d.share != null ? (d.share * 100).toFixed(2) : "", d.reserveUsd ?? "",
        d.poolCount, d.tokenCount, d.h24.shareChangePp ?? "", d.d7.shareChangePp ?? "",
        board.asOf, "CoinGecko API",
      ]),
    ];
    const csv = rows.map((r) => r.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(",")).join("\n");
    triggerDownload(URL.createObjectURL(new Blob([csv], { type: "text/csv" })), "poolhop-dex-share-board.csv");
  });
  document.querySelectorAll("[data-trail-token]").forEach((a) => {
    a.addEventListener("click", () => {
      sessionStorage.setItem("poolhop-trail-token", a.dataset.trailToken);
    });
  });
  const form = document.getElementById("trail-form");
  if (form) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const address = new FormData(form).get("address")?.toString().trim();
      if (!address) return;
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
  animateDigestNumbers();
  window.scrollTo(0, 0);
}

// Animated headline numbers (digest), reduced-motion safe. Values are the
// real figures; animation only interpolates the display toward them.
function animateDigestNumbers() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  document.querySelectorAll(".digest-value").forEach((el) => {
    const text = el.textContent.trim();
    const m = text.match(/^(\$?)([\d,.]+)([Mk%]?)$/);
    if (!m) return;
    const target = Number(m[2].replaceAll(",", ""));
    if (!Number.isFinite(target) || target === 0) return;
    const decimals = (m[2].split(".")[1] ?? "").length;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / 700);
      const eased = 1 - (1 - t) ** 3;
      el.textContent = `${m[1]}${(target * eased).toFixed(decimals)}${m[3]}`;
      if (t < 1) requestAnimationFrame(tick);
      else el.textContent = text;
    };
    requestAnimationFrame(tick);
  });
}

window.addEventListener("hashchange", render);
loadAll();
render();

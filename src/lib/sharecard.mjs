// Share Card generator: pure SVG string builders, zero dependencies.
// The browser rasterises the SVG to a downloadable PNG via <canvas>
// (see public/app.js); the SVG itself is also a valid download fallback.
//
// Honest-data rules: a card is only built from a real detected event or a
// real health-score result passed in by the caller. Missing figures are
// omitted, never replaced with zero or a placeholder. Every card carries
// "Data: CoinGecko API" attribution and an as-of timestamp (WAT).

import { routeDescription } from "./cardlayout.mjs";

export const SHARE_CARD_WIDTH = 1200;
export const SHARE_CARD_HEIGHT = 630;

const KIND_LABELS = {
  "launchpad-graduation": "Launchpad graduation",
  "new-pool-for-known-token": "New pool for a known token",
  "large-liquidity-add": "Large liquidity add",
  "large-liquidity-remove": "Large liquidity remove",
};

export function escapeXml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function formatUsd(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (Math.abs(value) >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (Math.abs(value) >= 10_000) return `$${(value / 1_000).toFixed(1)}k`;
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

export function formatAsOfWat(iso) {
  const t = Date.parse(iso ?? "");
  if (Number.isNaN(t)) return null;
  return new Date(t).toLocaleString("en-GB", {
    timeZone: "Africa/Lagos",
    day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }) + " WAT";
}

const shortAddress = (a) =>
  typeof a === "string" && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;

function requireAsOf(iso) {
  const formatted = formatAsOfWat(iso);
  if (!formatted) throw new Error("share card needs a real as-of timestamp");
  return formatted;
}

function frame({ eyebrow, title, body, asOfFormatted }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SHARE_CARD_WIDTH}" height="${SHARE_CARD_HEIGHT}" viewBox="0 0 ${SHARE_CARD_WIDTH} ${SHARE_CARD_HEIGHT}" role="img">
  <rect width="${SHARE_CARD_WIDTH}" height="${SHARE_CARD_HEIGHT}" fill="#07090c"/>
  <rect x="0" y="0" width="${SHARE_CARD_WIDTH}" height="4" fill="#2dd4bf"/>
  <rect x="40" y="40" width="1120" height="550" fill="none" stroke="#1b2634" stroke-width="1"/>
  <rect x="72" y="64" width="34" height="34" fill="none" stroke="#2dd4bf" stroke-width="2"/><rect x="80" y="84" width="6" height="10" fill="#2dd4bf"/><rect x="91" y="74" width="6" height="20" fill="#2dd4bf" opacity="0.55"/>
  <text x="122" y="98" font-family="Helvetica, Arial, sans-serif" font-size="38" font-weight="700" letter-spacing="0.5" fill="#e6edf3">PoolHop</text>
  <text x="122" y="130" font-family="Helvetica, Arial, sans-serif" font-size="16" font-weight="700" letter-spacing="3" fill="#5d7183">SOLANA LIQUIDITY MIGRATION ATLAS</text>
  <text x="72" y="212" font-family="Helvetica, Arial, sans-serif" font-size="20" font-weight="700" letter-spacing="3" fill="#2dd4bf">${escapeXml(eyebrow.toUpperCase())}</text>
  <text x="72" y="282" font-family="Helvetica, Arial, sans-serif" font-size="54" font-weight="700" letter-spacing="-0.5" fill="#e6edf3">${escapeXml(title)}</text>
${body}
  <line x1="72" y1="540" x2="1128" y2="540" stroke="#1b2634" stroke-width="1"/>
  <text x="72" y="582" font-family="Helvetica, Arial, sans-serif" font-size="21" fill="#8b9bab">Data: CoinGecko API · as of ${escapeXml(asOfFormatted)}</text>
  <text x="1128" y="582" text-anchor="end" font-family="Helvetica, Arial, sans-serif" font-size="21" fill="#5d7183">Analytics only — not financial advice</text>
</svg>
`;
}

const line = (y, text, size = 30, fill = "#c3d0dc", weight = "400") =>
  `  <text x="72" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${escapeXml(text)}</text>`;

/**
 * Card for one detected migration event (detector.mjs output shape).
 * Throws when the event lacks the minimum real data a card must carry —
 * the UI shows its waiting state instead of a card in that case.
 */
export function migrationShareCardSvg(event) {
  if (!event || typeof event !== "object") throw new Error("migration card needs a detected event");
  const asOf = requireAsOf(event.detectedAt ?? event.eventAt);
  const token = event.tokenSymbol || shortAddress(event.tokenAddress);
  if (!token) throw new Error("migration card needs a token symbol or address");
  const kindLabel = KIND_LABELS[event.kind] ?? "Liquidity migration";

  const rows = [];
  if (event.fromDex || event.toDex) {
    rows.push(routeDescription(event.fromDex ?? "—", event.toDex ?? "—", "  →  "));
  }
  const amount = formatUsd(event.amountUsd);
  const reserve = formatUsd(event.reserveUsd);
  if (amount) rows.push(`Liquidity ${event.kind === "large-liquidity-remove" ? "removed" : "added"}: ${amount}`);
  else if (reserve) rows.push(`Pool reserve: ${reserve}`);
  if (typeof event.shareOfPriorTokenReserve === "number") {
    rows.push(`Equal to ${(event.shareOfPriorTokenReserve * 100).toFixed(1)}% of the token's previously tracked reserve`);
  }
  const evidence = (event.evidence ?? []).find((e) => e.poolAddress);
  if (evidence) rows.push(`Evidence pool: ${shortAddress(evidence.poolAddress)}${evidence.dex ? ` (${evidence.dex})` : ""}`);
  rows.push("Marked as detected. You can check it from the evidence pool address.");

  const body = rows.map((r, i) => line(344 + i * 42, r, i === 0 ? 34 : 27, i === 0 ? "#e6edf3" : "#c3d0dc", i === 0 ? "700" : "400")).join("\n");
  return frame({
    eyebrow: `${kindLabel} · detected`,
    title: token.length > 34 ? `${token.slice(0, 33)}…` : token,
    body,
    asOfFormatted: asOf,
  });
}

/**
 * Card for a token's Liquidity Health Score (health.mjs output shape).
 * A null score (insufficient data) throws rather than rendering a number.
 */
export function healthShareCardSvg({ tokenSymbol, tokenAddress, health, asOf } = {}) {
  const asOfFormatted = requireAsOf(asOf);
  const token = tokenSymbol || shortAddress(tokenAddress);
  if (!token) throw new Error("health card needs a token symbol or address");
  if (!health || typeof health.score !== "number") {
    throw new Error("health card needs a scored result — insufficient data is not a card");
  }

  const rows = [
    line(348, `Liquidity Health Score: ${health.score.toFixed(1)} / 100`, 38, "#e6edf3", "700"),
    line(394, health.partial ? "Partial score. Some inputs are missing, and they are named below." : "Full score. All five parts had data.", 25, "#8b9bab"),
  ];
  (health.components ?? []).slice(0, 5).forEach((c, i) => {
    const y = 440 + i * 20;
    const scored = typeof c.points === "number" && c.max > 0;
    const width = scored ? Math.round(360 * Math.min(1, c.points / c.max)) : 0;
    rows.push(
      `  <text x="72" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="19" fill="#c3d0dc">${escapeXml(c.label)}</text>`,
      `  <rect x="360" y="${y - 15}" width="360" height="14" fill="#111a24" stroke="#1b2634"/>`,
      ...(scored ? [`  <rect x="360" y="${y - 15}" width="${width}" height="14" fill="#2dd4bf"/>`] : []),
      `  <text x="740" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="19" fill="#8b9bab">${scored ? `${c.points} / ${c.max}` : "no data"}</text>`,
    );
  });

  return frame({
    eyebrow: "Liquidity Health Score",
    title: token.length > 34 ? `${token.slice(0, 33)}…` : token,
    body: rows.join("\n"),
    asOfFormatted,
  });
}

/**
 * Daily recap card from the liquidity digest + detected events.
 * Throws without a real digest timestamp; missing figures are omitted.
 */
export function recapShareCardSvg(digest, events = []) {
  if (!digest || digest.status !== "live") throw new Error("recap card needs a live digest");
  const asOf = requireAsOf(digest.asOf);
  const rows = [];
  const reserve = formatUsd(digest.trackedReserveUsd);
  if (reserve) rows.push(`Tracked reserve: ${reserve} across ${digest.poolCount} pools · ${digest.dexCount} DEXes`);
  if (typeof digest.zombieShare === "number") {
    rows.push(`Zombie liquidity: ${(digest.zombieShare * 100).toFixed(1)}% of classified reserve`);
  }
  const movesToday = typeof digest.eventsToday === "number" ? digest.eventsToday : null;
  rows.push(
    movesToday != null
      ? movesToday
        ? `Detected moves today: ${movesToday}`
        : digest.baselineOnly
          ? "First snapshot captured. Detected moves will show from the next capture."
          : "Detected moves today: none yet"
      : digest.eventsDetected
        ? `Detected moves: ${digest.eventsDetected}`
        : "Detected moves: none in this window"
  );
  const hop = digest.biggestMoveToday ?? (movesToday == null ? digest.biggestMove : null);
  if (hop) {
    const amount = formatUsd(hop.amountUsd);
    const route = hop.fromDex && hop.toDex ? routeDescription(hop.fromDex, hop.toDex) : KIND_LABELS[hop.kind] ?? "liquidity move";
    rows.push(`Biggest hop${movesToday != null ? " today" : ""}: ${hop.tokenSymbol ?? shortAddress(hop.tokenAddress)} · ${route}${amount ? ` (${amount})` : ""}`);
  } else if (movesToday === 0 && !digest.baselineOnly) {
    rows.push("No biggest hop to show — nothing has moved yet today.");
  }
  const top = [...events]
    .filter((ev) => typeof (ev.amountUsd ?? ev.reserveUsd) === "number")
    .sort((a, b) => (b.amountUsd ?? b.reserveUsd) - (a.amountUsd ?? a.reserveUsd))
    .slice(0, 2);
  for (const ev of top) {
    if (hop && ev.tokenAddress === hop.tokenAddress && ev.detectedAt === hop.detectedAt) continue;
    const amount = formatUsd(ev.amountUsd ?? ev.reserveUsd);
    rows.push(`• ${ev.tokenSymbol ?? shortAddress(ev.tokenAddress)} — ${KIND_LABELS[ev.kind] ?? "liquidity move"}${amount ? ` (${amount})` : ""}`);
  }
  if (digest.newPools24h != null) rows.push(`Pools created in the last 24h: ${digest.newPools24h}`);
  const body = rows.slice(0, 6)
    .map((r, i) => line(344 + i * 42, r, i === 0 ? 32 : 27, i === 0 ? "#e6edf3" : "#c3d0dc", i === 0 ? "700" : "400"))
    .join("\n");
  return frame({
    eyebrow: "Today in liquidity · detected",
    title: "Solana liquidity today",
    body,
    asOfFormatted: asOf,
  });
}

export function shareCardFilename(kind, tokenSymbolOrAddress, asOfIso) {
  const slug = String(tokenSymbolOrAddress ?? "token")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "token";
  const date = /^\d{4}-\d{2}-\d{2}/.test(asOfIso ?? "") ? asOfIso.slice(0, 10) : "undated";
  return `poolhop-${kind}-${slug}-${date}.png`;
}

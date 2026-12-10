// Pure helpers for the share-card preview modal: titles, share text and
// the share fallback decision. Kept separate from the DOM code in
// public/app.js so the honest-fallback rules are unit-testable.

const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();

// Long token names must not break the modal title. Truncate with an
// ellipsis past maxChars; the full name stays in the card image itself.
export function modalTitle(kind, label, maxChars = 56) {
  const name = clean(label) || "Solana liquidity";
  const suffix =
    kind === "health" ? "liquidity health card"
    : kind === "recap" ? "recap card"
    : "detected move card";
  const full = kind === "recap" && !label ? "Solana liquidity today — recap card" : `${name} — ${suffix}`;
  if (full.length <= maxChars) return full;
  return `${full.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

// Plain, human share text. Attribution always rides along; no hype, no
// price claims, nothing the card itself does not say.
export function shareText(kind, label) {
  const name = clean(label);
  if (kind === "health") {
    return `${name || "This token"}'s liquidity health on PoolHop, the Solana liquidity migration atlas. Data: CoinGecko API.`;
  }
  if (kind === "recap") {
    return "Today in Solana liquidity, from PoolHop — the Solana liquidity migration atlas. Data: CoinGecko API.";
  }
  return `PoolHop detected a liquidity move${name ? ` for ${name}` : ""} on Solana. Data: CoinGecko API.`;
}

// Decide how Share should behave, best first:
//   file  — Web Share with the PNG attached
//   link  — Web Share with page link + text
//   copy  — copy the page link to the clipboard
//   none  — nothing honest left; tell the user to download instead
export function decideShare({ hasShare = false, canShareFiles = false, hasPng = false, hasClipboard = false } = {}) {
  if (hasShare && canShareFiles && hasPng) return "file";
  if (hasShare) return "link";
  if (hasClipboard) return "copy";
  return "none";
}

// A user cancelling the share sheet is not an error and must never
// produce an error message. Everything else may fall back to copy-link.
export function classifyShareError(err) {
  if (!err) return "failed";
  if (err.name === "AbortError") return "cancelled";
  return "failed";
}

// Status line wording for each share outcome. Only claim what happened.
export function shareStatusMessage(outcome) {
  switch (outcome) {
    case "shared-file": return "Shared.";
    case "shared-link": return "Shared.";
    case "copied": return "Link copied — paste it anywhere to share this page.";
    case "cancelled": return "Share cancelled. The card is still here if you want it.";
    case "copy-failed": return "Copying did not work in this browser. Download the PNG instead.";
    case "unsupported": return "Sharing is not available in this browser. Download the PNG instead.";
    default: return "Sharing did not work. Download the PNG instead.";
  }
}

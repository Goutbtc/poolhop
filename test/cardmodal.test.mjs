import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  modalTitle, shareText, decideShare, classifyShareError, shareStatusMessage,
} from "../src/lib/cardmodal.mjs";

const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const serverJs = readFileSync(new URL("../server/index.mjs", import.meta.url), "utf8");
const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

test("modal titles are plain and long names truncate", () => {
  assert.equal(modalTitle("migration", "TWO"), "TWO — detected move card");
  assert.equal(modalTitle("health", "Neymar"), "Neymar — liquidity health card");
  assert.equal(modalTitle("recap", null), "Solana liquidity today — recap card");
  const long = modalTitle("migration", "X".repeat(200));
  assert.ok(long.length <= 56 && long.endsWith("…"));
  assert.equal(modalTitle("migration", "  spaced   name "), "spaced name — detected move card");
});

test("share text carries attribution and no hype", () => {
  for (const [kind, label] of [["migration", "TWO"], ["health", "Neymar"], ["recap", null]]) {
    const text = shareText(kind, label);
    assert.match(text, /PoolHop/);
    assert.match(text, /CoinGecko API/);
    assert.doesNotMatch(text, /moon|guaranteed|profit|buy|sell/i);
  }
});

test("share decision falls back file -> link -> copy -> none", () => {
  assert.equal(decideShare({ hasShare: true, canShareFiles: true, hasPng: true, hasClipboard: true }), "file");
  assert.equal(decideShare({ hasShare: true, canShareFiles: false, hasPng: true, hasClipboard: true }), "link");
  assert.equal(decideShare({ hasShare: true, canShareFiles: true, hasPng: false, hasClipboard: true }), "link");
  assert.equal(decideShare({ hasShare: false, hasClipboard: true }), "copy");
  assert.equal(decideShare({}), "none");
  assert.equal(decideShare(), "none");
});

test("cancelled share is not an error; status never fakes success", () => {
  assert.equal(classifyShareError({ name: "AbortError" }), "cancelled");
  assert.equal(classifyShareError(new Error("nope")), "failed");
  assert.equal(classifyShareError(null), "failed");
  assert.match(shareStatusMessage("cancelled"), /cancelled/i);
  assert.doesNotMatch(shareStatusMessage("cancelled"), /error|failed/i);
  assert.match(shareStatusMessage("copied"), /Link copied/);
  assert.match(shareStatusMessage("unsupported"), /Download the PNG/);
});

test("card icons open preview; nothing downloads immediately", () => {
  assert.doesNotMatch(appJs, /downloadCard\(/);
  assert.equal((appJs.match(/openCardPreview\(\{\n\s+svg:/g) ?? []).length, 3);
  assert.match(appJs, /Preview share card/);
  assert.match(appJs, /Preview health card/);
  assert.match(appJs, /Preview recap card/);
  // CSV stays a direct data download by design.
  assert.match(appJs, /data-csv='recap'/);
  assert.match(appJs, /poolhop-daily-recap\.csv/);
});

test("modal lives outside #app so live re-renders cannot close it", () => {
  const appPos = indexHtml.indexOf('id="app"');
  const modalPos = indexHtml.indexOf('id="card-modal-root"');
  assert.ok(appPos > -1 && modalPos > appPos);
  assert.match(appJs, /card-modal-root/);
  // render() only rewrites #app innerHTML.
  assert.match(appJs, /app\.innerHTML = view\(\)/);
});

test("modal has download, share, close, esc, backdrop and focus handling", () => {
  for (const needle of [
    "data-card-modal-download", "data-card-modal-share", "data-card-modal-close",
    "Download PNG", "Escape", "card-modal-backdrop", "aria-modal",
    "return", "isConnected",
  ]) assert.ok(appJs.includes(needle), needle);
  assert.match(styles, /\.card-modal-backdrop/);
  assert.match(styles, /backdrop-filter: blur/);
  assert.match(styles, /@media \(max-width: 760px\)[\s\S]*\.card-modal \{/);
});

test("modal is a small floating panel, never full-screen", () => {
  // Desktop caps at 600px with viewport margins; mobile keeps 92vw + padding.
  assert.match(styles, /\.card-modal \{\n  \/\* Small floating panel[^\n]*\n  width: min\(600px, 92vw\);/);
  assert.match(styles, /max-height: calc\(100dvh - 40px\)/);
  assert.match(styles, /border-radius: 20px/);
  assert.doesNotMatch(styles, /880px|94dvh|align-items: flex-end; padding: 0/);
  // Image shrinks on short viewports so title/buttons/status stay visible.
  assert.match(styles, /width: min\(100%, calc\(\(100dvh - 300px\) \* 1\.904\)\)/);
});

test("share uses files where supported, then link, then copy", () => {
  assert.match(appJs, /navigator\.canShare/);
  assert.match(appJs, /navigator\.share\(\{ files: \[file\]/);
  assert.match(appJs, /navigator\.share\(\{ title: m\.title, text: m\.text, url: location\.href \}\)/);
  assert.match(appJs, /copyPageLink/);
  assert.match(appJs, /classifyShareError\(err\) === "cancelled"/);
});

test("png failure offers retry and svg fallback; rapid open/close guarded", () => {
  assert.match(appJs, /data-card-modal-retry/);
  assert.match(appJs, /Download SVG/);
  assert.match(appJs, /cardModalSeq \+= 1/);
  assert.match(appJs, /cardModal\.id !== id/);
  assert.match(appJs, /revokeObjectURL/);
});

test("server whitelists the modal helper exactly", () => {
  assert.match(serverJs, /"\/lib\/cardmodal\.mjs"/);
});

test("modal repaint preserves keyboard focus inside the modal", () => {
  // PNG-render repaints replace the focused button; focus must be
  // restored or Esc (listener inside the modal) stops working.
  assert.match(appJs, /const focusKey = root\.contains\(active\)/);
  assert.match(appJs, /root\.querySelector\(`\[\$\{focusKey\}\]:not\(\[disabled\]\)`\)\?\.focus/);
});

test("quick scan reports off when no capture scheduler runs", () => {
  assert.match(serverJs, /const schedulerActive = captureIntervalMinutes > 0 && client\.connected/);
  assert.match(serverJs, /state: !liveEnabled \|\| !schedulerActive \? "off"/);
});

test("server is read-only: non-GET/HEAD methods get 405", () => {
  assert.match(serverJs, /req\.method !== "GET" && req\.method !== "HEAD"/);
  assert.match(serverJs, /405, \{ ok: false, status: "method-not-allowed" \}/);
});

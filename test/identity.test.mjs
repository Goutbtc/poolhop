// Page identity: same logo + typography as the fancy share cards.
// Guards the embedded-font delivery, single ticker placeholder, and
// the low-end backdrop-filter budget so a future edit cannot quietly
// reintroduce an external font CDN or per-panel blur.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFile(path.join(root, rel), "utf8");

test("embedded subset fonts are base64 data URIs, small, valid woff2", async () => {
  const css = await read("public/styles.css");
  const faces = [...css.matchAll(/url\("data:font\/woff2;base64,([A-Za-z0-9+/=]+)"\)/g)];
  assert.equal(faces.length, 3, "three embedded font faces");
  let total = 0;
  for (const [, b64] of faces) {
    const buf = Buffer.from(b64, "base64");
    assert.equal(buf.subarray(0, 4).toString("ascii"), "wOF2");
    total += buf.length;
  }
  assert.ok(total < 40_000, `fonts total ${total} bytes, expected < 40KB`);
  assert.ok(Buffer.byteLength(css) < 100_000, "stylesheet stays sane with embedded fonts");
  assert.doesNotMatch(css, /url\("\/fonts\//, "no binary font files referenced");
  assert.equal((css.match(/font-display:\s*swap/g) ?? []).length, 3);
  assert.match(css, /--display:\s*"PoolHop Display"/);
  assert.match(css, /--mono:\s*"PoolHop Mono"/);
  const html = await read("public/index.html");
  assert.doesNotMatch(html, /\/fonts\/|rel="preload"[^>]*font/, "no font preload links");
});

test("header logo and wordmark match the share-card identity", async () => {
  const html = await read("public/index.html");
  assert.match(html, /class="brand-mark"[^>]*viewBox="0 0 64 64"/);
  assert.match(html, /Pool<span class="brand-hop">Hop<\/span>/);
  assert.match(html, /rel="icon" href="data:image\/svg\+xml,/);
  // Card gradient stops, so page mark and card mark are the same design.
  for (const stop of ["#2dd4bf", "#34d399", "#8dc63f"]) {
    assert.ok(html.includes(stop), `logo gradient stop ${stop}`);
  }
  assert.equal((html.match(/data-ticker/g) ?? []).length, 1, "exactly one ticker placeholder");
});

test("no external font or asset dependencies on the page", async () => {
  for (const rel of ["public/index.html", "public/styles.css", "public/app.js"]) {
    const src = await read(rel);
    assert.doesNotMatch(src, /https?:\/\/(fonts\.|cdn\.|unpkg|jsdelivr)/, rel);
    assert.doesNotMatch(src, /@import\s+url\(/, rel);
  }
});

test("backdrop blur is confined to header and card modal", async () => {
  const css = await read("public/styles.css");
  const blurRules = [...css.matchAll(/([^{}]+)\{[^{}]*backdrop-filter[^{}]*\}/g)]
    .map((m) => m[1].trim());
  assert.ok(blurRules.length > 0, "header blur present");
  for (const selector of blurRules) {
    assert.match(selector, /site-header|statusbar|card-modal-backdrop/, `blur confined, got: ${selector}`);
  }
  assert.match(css, /@media \(min-width: 761px\) \{[^}]*\.site-header \{[^}]*backdrop-filter/s);
});

test("ticker rebuilds only on content change, spotlight is delegated once", async () => {
  const js = await read("public/app.js");
  assert.match(js, /tickerSignature/);
  assert.match(js, /signature === tickerSignature/);
  assert.equal((js.match(/addEventListener\("pointermove"/g) ?? []).length >= 1, true);
  assert.match(js, /prefers-reduced-motion: reduce/);
  const server = await read("server/index.mjs");
  assert.doesNotMatch(server, /woff2/, "fonts are embedded; server needs no font handling");
  const info = await stat(path.join(root, "public/styles.css"));
  assert.ok(info.size > 0);
});

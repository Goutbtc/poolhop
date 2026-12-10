// PoolHop server: static frontend + server-side CoinGecko proxy.
// The API key lives only in this process's environment (COINGECKO_API_KEY).
// Run: npm start   (PORT env optional, default 4173)

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient, ENDPOINTS } from "../src/lib/coingecko.mjs";
import { readLatestSnapshot, readAllSnapshots, listSnapshots } from "../src/lib/snapshot.mjs";
import { detectMigrations } from "../src/lib/detector.mjs";
import { aggregateBoards } from "../src/lib/aggregates.mjs";
import { computeInsights } from "../src/lib/insights.mjs";
import { trailFromApi } from "../src/lib/transform.mjs";
import { ohlcvFromApi, OHLCV_TIMEFRAMES } from "../src/lib/ohlcv.mjs";
import { recapShareCardSvg } from "../src/lib/sharecard.mjs";
import { captureSnapshot, captureDue, resolveSnapshotDir } from "../src/lib/capture.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

// Minimal .env loader (zero dependencies): `cp .env.example .env`, put a key
// in .env, `npm start`. Real environment variables win over .env values.
// .env is gitignored and must never be committed.
try {
  for (const rawLine of readFileSync(path.join(root, "..", ".env"), "utf8").split("\n")) {
    const m = rawLine.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  }
} catch {
  /* no .env file — keyless waiting states, or key from real environment */
}
const publicDir = path.join(root, "..", "public");
// POOLHOP_DATA_DIR points at the host's persistent volume when set
// (Railway: mount the volume at /data, set POOLHOP_DATA_DIR=/data/snapshots).
const snapshotDir = resolveSnapshotDir(path.join(root, ".."));
// Railway assigns PORT; bind 0.0.0.0 so the platform can route to us.
const port = Number(process.env.PORT ?? 4173);
const host = process.env.HOST ?? "0.0.0.0";
const client = new CoinGeckoClient();

// Snapshot cache keyed by file list + mtimes. Without it every 60s poll
// re-read and re-parsed every capture (~200KB each, ~480 by freeze =
// ~96MB of JSON per poll per visitor).
let snapshotCache = { signature: null, snapshots: [] };
async function loadSnapshots() {
  const names = await listSnapshots(snapshotDir).catch(() => []);
  const parts = [];
  for (const name of names) {
    const s = await stat(path.join(snapshotDir, name)).catch(() => null);
    parts.push(`${name}:${s?.mtimeMs ?? 0}:${s?.size ?? 0}`);
  }
  const signature = parts.join("|");
  if (signature !== snapshotCache.signature) {
    snapshotCache = { signature, snapshots: await readAllSnapshots(snapshotDir).catch(() => []) };
  }
  return snapshotCache.snapshots;
}
function eventsFrom(snapshots) {
  const events = [];
  for (let i = 1; i < snapshots.length; i++) events.push(...detectMigrations(snapshots[i - 1], snapshots[i]));
  if (snapshots.length === 1) events.push(...detectMigrations(null, snapshots[0]));
  events.sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt));
  return events;
}

const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png" };

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// Whitelisted proxy routes -> CoinGecko endpoint builders. Anything else 404s,
// so the browser can never use this server as an open proxy with our key.
const PROXY_ROUTES = [
  [/^\/api\/pools\/megafilter$/, () => ENDPOINTS.poolsMegafilter()],
  [/^\/api\/pools\/new$/, () => ENDPOINTS.newPools()],
  [/^\/api\/pools\/trending$/, () => ENDPOINTS.trendingPools()],
  [/^\/api\/pools\/top$/, () => ENDPOINTS.topPools()],
  [/^\/api\/token\/([A-Za-z0-9]+)\/pools$/, (m) => ENDPOINTS.tokenPools(m[1])],
  [/^\/api\/token\/([A-Za-z0-9]+)\/info$/, (m) => ENDPOINTS.tokenInfo(m[1])],
  [/^\/api\/pool\/([A-Za-z0-9]+)\/liquidity-events$/, (m) => ENDPOINTS.liquidityEvents(m[1])],
];

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);

  // Healthcheck for the host (Railway healthcheckPath). No secrets, no
  // market data: just liveness plus how many snapshots are on disk.
  if (url.pathname === "/healthz") {
    const snapshots = await loadSnapshots();
    const latest = snapshots[snapshots.length - 1] ?? null;
    return json(res, 200, {
      ok: true,
      status: "ok",
      snapshotCount: snapshots.length,
      latestSnapshotAt: latest?.capturedAt ?? null,
      keyConfigured: client.connected,
    });
  }

  if (url.pathname === "/api/status") {
    const latest = await readLatestSnapshot(snapshotDir).catch(() => null);
    return json(res, 200, {
      ...client.status(),
      latestSnapshotAt: latest?.capturedAt ?? null,
      attribution: "Data: CoinGecko API",
    });
  }

  // Snapshot-derived views. These read only local, timestamped captures —
  // with no captures yet they report waiting, never sample data.
  if (url.pathname === "/api/feed" || url.pathname === "/api/boards") {
    const snapshots = await loadSnapshots();
    const events = eventsFrom(snapshots);
    const latest = snapshots[snapshots.length - 1] ?? null;
    if (url.pathname === "/api/feed") {
      return json(res, 200, {
        ok: Boolean(latest),
        status: latest ? "live" : "waiting-for-live-data",
        asOf: latest?.capturedAt ?? null,
        cohort: latest?.cohort ?? null,
        snapshotCount: snapshots.length,
        baselineOnly: snapshots.length < 2,
        events: events.slice(0, 100),
        insights: computeInsights(snapshots, events),
        attribution: "Data: CoinGecko API",
      });
    }
    return json(res, 200, {
      ok: Boolean(latest),
      status: latest ? "live" : "waiting-for-live-data",
      asOf: latest?.capturedAt ?? null,
      snapshotCount: snapshots.length,
      ...aggregateBoards(snapshots, events),
      insights: computeInsights(snapshots, events),
      attribution: "Data: CoinGecko API",
    });
  }

  // Token Trail: whitelisted token lookups only (pools + info + data),
  // transformed server-side with the health score and fragmentation view.
  // Each panel degrades independently; the key never leaves this process.
  const trailMatch = url.pathname.match(/^\/api\/trail\/([A-Za-z0-9]{32,44})$/);
  if (trailMatch) {
    const address = trailMatch[1];
    if (!client.connected) {
      return json(res, 503, {
        ok: false, status: "waiting-for-key", asOf: null,
        error: client.status().message, attribution: "Data: CoinGecko API",
      });
    }
    const [pools, info, data, holders] = await Promise.all([
      client.get(`${ENDPOINTS.tokenPools(address)}?page=1`),
      client.get(ENDPOINTS.tokenInfo(address)),
      client.get(ENDPOINTS.tokenData(address)),
      client.get(ENDPOINTS.holdersChart(address, 7)),
    ]);
    const trail = trailFromApi(address, {
      poolsBody: pools.ok ? pools.data : null,
      infoBody: info.ok ? info.data : null,
      dataBody: data.ok ? data.data : null,
      holdersBody: holders.ok ? holders.data : null,
    });
    if (!trail.ok) {
      return json(res, 502, {
        ...trail,
        error: "CoinGecko returned no pools or token info for that address. Check the address and try again.",
      });
    }
    return json(res, 200, trail);
  }

  // Pool OHLCV for the Token Trail chart. Whitelisted pool path only,
  // timeframe checked against a fixed list, limit clamped. Transformed
  // server-side; this panel degrades on its own if the call fails.
  const ohlcvMatch = url.pathname.match(/^\/api\/pool\/([A-Za-z0-9]{32,44})\/ohlcv$/);
  if (ohlcvMatch) {
    const timeframe = url.searchParams.get("timeframe") ?? "hour";
    if (!OHLCV_TIMEFRAMES.includes(timeframe)) {
      return json(res, 400, { ok: false, status: "bad-timeframe", error: "Timeframe must be minute, hour or day.", attribution: "Data: CoinGecko API" });
    }
    const limit = Math.min(200, Math.max(10, Number(url.searchParams.get("limit") ?? 100) || 100));
    if (!client.connected) {
      return json(res, 503, {
        ok: false, status: "waiting-for-key", asOf: null, candles: [],
        error: client.status().message, attribution: "Data: CoinGecko API",
      });
    }
    const result = await client.get(`${ENDPOINTS.poolOhlcv(ohlcvMatch[1], timeframe)}?limit=${limit}`);
    if (!result.ok) {
      return json(res, 502, {
        ok: false, status: result.status, asOf: null, candles: [],
        error: result.error, attribution: "Data: CoinGecko API",
      });
    }
    const { candles, base, quote } = ohlcvFromApi(result.data);
    return json(res, 200, {
      ok: candles.length > 0,
      status: candles.length ? "live" : "no-candles",
      asOf: result.asOf,
      pool: ohlcvMatch[1],
      timeframe,
      candles,
      base,
      quote,
      attribution: "Data: CoinGecko API",
    });
  }

  // OG image: dated recap card as SVG from real snapshots. 404 until the
  // first capture exists — never a placeholder card.
  if (url.pathname === "/og.svg") {
    const snapshots = await loadSnapshots();
    const events = eventsFrom(snapshots);
    try {
      const svg = recapShareCardSvg(computeInsights(snapshots, events).digest, events);
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return res.end(svg);
    } catch {
      return json(res, 404, { ok: false, status: "waiting-for-live-data" });
    }
  }

  if (url.pathname.startsWith("/api/trail/")) {
    return json(res, 400, {
      ok: false, status: "bad-address",
      error: "That does not look like a Solana token address (32-44 base58 characters). Check it and try again.",
      attribution: "Data: CoinGecko API",
    });
  }

  if (url.pathname.startsWith("/api/")) {
    for (const [pattern, build] of PROXY_ROUTES) {
      const m = url.pathname.match(pattern);
      if (m) {
        const result = await client.get(build(m));
        return json(res, result.ok ? 200 : result.status === "waiting-for-key" ? 503 : 502, result);
      }
    }
    return json(res, 404, { ok: false, status: "not-found", error: "Unknown API route." });
  }

  // The share-card builder is shared verbatim with the browser (pure string
  // functions, no secrets, no data) so cards render identically in tests,
  // on the server, and in the page. Exact-path whitelist only.
  if (url.pathname === "/lib/sharecard.mjs" || url.pathname === "/lib/ohlcv.mjs" || url.pathname === "/lib/live.mjs") {
    const body = await readFile(path.join(root, "..", "src", "lib", path.basename(url.pathname)));
    res.writeHead(200, { "content-type": "text/javascript" });
    return res.end(body);
  }

  let decoded;
  try { decoded = decodeURIComponent(url.pathname); } catch { return json(res, 400, { error: "bad path" }); }
  const file = decoded === "/" ? "index.html" : decoded.slice(1);
  const resolved = path.resolve(publicDir, file);
  if (!resolved.startsWith(path.resolve(publicDir) + path.sep)) {
    return json(res, 400, { error: "bad path" });
  }
  try {
    const body = await readFile(resolved);
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    if (path.extname(file) || file.startsWith(".")) return json(res, 404, { error: "not found" });
    // SPA fallback for extensionless routes only
    const body = await readFile(path.join(publicDir, "index.html"));
    res.writeHead(200, { "content-type": "text/html" });
    res.end(body);
  }
});

server.listen(port, host, () => {
  console.log(`PoolHop running at http://${host}:${port}`);
  console.log(client.connected ? "CoinGecko key: configured (server-side)." : "CoinGecko key: not set — honest waiting states shown.");
  startCaptureScheduler();
});

// Optional in-process capture schedule for hosting
// (POOLHOP_CAPTURE_INTERVAL_MINUTES=15 on Railway). A separate cron
// service cannot share the web service's volume, so the process that
// owns the volume does the capturing. Off unless the variable is set,
// so local runs and judge clones never call the API unasked. A capture
// only runs when the latest snapshot is at least one interval old, so
// restarts and redeploys do not create duplicates.
function startCaptureScheduler() {
  const intervalMinutes = Number(process.env.POOLHOP_CAPTURE_INTERVAL_MINUTES ?? 0);
  if (!intervalMinutes || intervalMinutes <= 0) return;
  if (!client.connected) {
    console.warn("Capture schedule set but no CoinGecko key configured; captures will not run.");
    return;
  }
  let running = false;
  let failures = 0;
  let nextAttemptAt = 0;
  const tick = async () => {
    if (running || Date.now() < nextAttemptAt) return;
    running = true;
    try {
      const latest = await readLatestSnapshot(snapshotDir).catch(() => null);
      if (captureDue(latest?.capturedAt ?? null, Date.now(), intervalMinutes)) {
        const captureClient = new CoinGeckoClient({ cacheMs: 0 });
        const { snapshot } = await captureSnapshot(captureClient, snapshotDir, {
          pages: Number(process.env.POOLHOP_CAPTURE_PAGES ?? 5),
          liqPools: Number(process.env.POOLHOP_CAPTURE_LIQ_POOLS ?? 12),
        });
        failures = 0;
        console.log(`Snapshot captured: ${snapshot.pools.length} pools at ${snapshot.capturedAt}`);
      }
    } catch (err) {
      // A failed capture must never take the site down. Back off doubling
      // (5m, 10m, 20m... cap 60m) so a 429/outage is not hammered every tick.
      failures += 1;
      const backoffMs = Math.min(60, 5 * 2 ** (failures - 1)) * 60_000;
      nextAttemptAt = Date.now() + backoffMs;
      console.error(`Snapshot capture failed: ${err.message} (retry in ${backoffMs / 60000}m)`);
    } finally {
      running = false;
    }
  };
  console.log(`Capture schedule: every ${intervalMinutes} minutes into ${snapshotDir}`);
  tick();
  setInterval(tick, Math.min(intervalMinutes, 5) * 60_000).unref();
}

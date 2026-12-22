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
import { readLatestSnapshot, readSnapshotHistory, listSnapshots } from "../src/lib/snapshot.mjs";
import { aggregateBoards } from "../src/lib/aggregates.mjs";
import { computeInsights } from "../src/lib/insights.mjs";
import { trailFromApi } from "../src/lib/transform.mjs";
import { ohlcvFromApi, OHLCV_TIMEFRAMES } from "../src/lib/ohlcv.mjs";
import { recapShareCardSvg } from "../src/lib/sharecard.mjs";
import { captureSnapshot, resolveSnapshotDir } from "../src/lib/capture.mjs";
import {
  liveUpdatesEnabled, fastScanMinutes, resolveFastScanDir, fetchFastScan,
  detectFastEvents, mergeEvents, moveKey, guardrailMode, effectiveFastMinutes,
  decideCaptureAction, loadFastState, saveFastState, minimalPool,
  emptyFastState, DEFAULT_CREDIT_BUDGET,
} from "../src/lib/fastscan.mjs";
import { SseHub, sseHeaders } from "../src/lib/sse.mjs";
import { SECURITY_HEADERS, clientIp, createRateLimiter, createPayloadCache } from "../src/lib/httpguard.mjs";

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
// Option B live updates (fast scans + SSE), flag-gated. Captures use a
// no-cache client so a scan never diffs against a cached response.
const liveEnabled = liveUpdatesEnabled();
const captureIntervalMinutes = Number(process.env.POOLHOP_CAPTURE_INTERVAL_MINUTES ?? 0);
// Quick scans only exist when the capture scheduler actually runs
// (interval set + key present). Judge clones and keyless runs must
// report the scan as off, never "scanning soon".
const schedulerActive = captureIntervalMinutes > 0 && client.connected;
const captureClient = new CoinGeckoClient({ cacheMs: 0 });
const fastScanDir = resolveFastScanDir(snapshotDir);
const sseHub = new SseHub();
let fastState = emptyFastState();
let fastStateLoaded = false;
async function ensureFastState() {
  if (!fastStateLoaded) {
    fastState = await loadFastState(fastScanDir);
    fastStateLoaded = true;
  }
  return fastState;
}
const creditBudget = Number(process.env.POOLHOP_CREDIT_BUDGET ?? DEFAULT_CREDIT_BUDGET) || DEFAULT_CREDIT_BUDGET;
function creditEstimate() {
  return fastState.creditsUsed + client.callsMade;
}
function liveStatus() {
  const guard = guardrailMode({ creditsUsed: creditEstimate(), budget: creditBudget });
  const configured = fastScanMinutes();
  const effective = liveEnabled ? effectiveFastMinutes({ configuredMinutes: configured, mode: guard.mode }) : 0;
  const lastFastMs = fastState.lastScanAt ? Date.parse(fastState.lastScanAt) : null;
  return {
    enabled: liveEnabled,
    sseEnabled: liveEnabled,
    fastScan: {
      enabled: liveEnabled && schedulerActive && effective > 0,
      configuredMinutes: configured,
      effectiveMinutes: effective,
      lastScanAt: fastState.lastScanAt,
      nextScanAt: schedulerActive && effective > 0 && lastFastMs
        ? new Date(lastFastMs + effective * 60_000).toISOString() : null,
      state: !liveEnabled || !schedulerActive ? "off" : guard.mode === "off" ? "paused-credit-guardrail"
        : guard.mode === "slow" ? "slowed-credit-guardrail" : "scanning",
    },
    credits: {
      estimatedUsed: creditEstimate(),
      budget: creditBudget,
      fraction: guard.fraction,
      mode: guard.mode,
      note: "Estimate from API calls this server has made; 1 credit per call.",
    },
  };
}

// Snapshot history cache keyed by file list + newest file stat.
// readSnapshotHistory streams the capture files and retains only a
// bounded window (newest 200 + 7-day baseline) plus detected events,
// so retained memory stays flat as captures accumulate. Retaining every
// parsed snapshot is what OOM-crashed the Railway deployment on
// 2026-12-20 once the volume passed ~900 captures.
let historyCache = { signature: null, history: null };
async function loadHistory() {
  const names = await listSnapshots(snapshotDir).catch(() => []);
  // Snapshots are append-only and immutable once written, so the file
  // list plus the newest file's stat is a sound signature — stat-ing
  // every capture on every poll was most of the remaining feed cost.
  const latestName = names[names.length - 1];
  const s = latestName ? await stat(path.join(snapshotDir, latestName)).catch(() => null) : null;
  const signature = `${names.join("|")}:${s?.mtimeMs ?? 0}:${s?.size ?? 0}`;
  if (signature !== historyCache.signature) {
    const history = await readSnapshotHistory(snapshotDir).catch(() => null)
      ?? { snapshots: [], window: [], totalCount: 0, latest: null, events: [], series: null };
    historyCache = { signature, history };
  }
  return historyCache.history;
}

// Feed events = full-snapshot record + fast-scan events the full record
// has not caught up with yet. Boards/digest maths still read snapshots
// only; fast pools never enter those calculations.
async function mergedEventsFrom(history) {
  await ensureFastState();
  return mergeEvents(history.events, fastState.events);
}

// Computed feed/boards views, cached by snapshot signature + fast-scan
// state. Without this every poll re-ran migration detection over all
// snapshot pairs plus full insights (~0.2-0.3s CPU, ~445KB) per visitor.
// A new capture changes the signature and a fast scan changes
// lastScanAt/events, so invalidation is immediate; liveStatus() (credit
// estimate, next scan) is still computed fresh per request. No
// Cache-Control is added: the browser must refetch after an SSE update,
// and the payload's own asOf label stays the freshness source of truth.
const derivedCache = createPayloadCache();
async function derivedViews(history) {
  await ensureFastState();
  const key = `${historyCache.signature}|${fastState.lastScanAt ?? ""}|${fastState.events.length}`;
  return derivedCache.get(key, () => {
    const events = mergeEvents(history.events, fastState.events);
    const insights = computeInsights(history.snapshots, events);
    // history.snapshots is a bounded window; the digest must still
    // report the true number of captures on disk.
    if (insights.digest) {
      insights.digest.snapshotCount = history.totalCount;
      insights.digest.baselineOnly = history.totalCount < 2;
    }
    // Series points were accumulated across every capture while
    // streaming; the window-only recompute would truncate rare DEXes.
    if (history.series) insights.series = history.series;
    return { snapshots: history.snapshots, events, insights, boards: null };
  });
}

const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png" };

function json(res, code, body, extraHeaders = {}) {
  res.writeHead(code, { "content-type": "application/json", ...SECURITY_HEADERS, ...extraHeaders });
  res.end(JSON.stringify(body));
}

// Credit-spending routes (trail, OHLCV, proxy) are rate limited per IP:
// 30/min burst is far above judge browsing (a trail view is 1 request,
// timeframe clicks are a few) but stops a script burning the CoinGecko
// budget with varying addresses. A generous global bucket backstops
// spoofed X-Forwarded-For churn. Snapshot views, status, SSE and static
// files spend no credits and are not limited here.
const creditLimiter = createRateLimiter({ limit: 30, windowMs: 60_000 });
const creditGlobalLimiter = createRateLimiter({ limit: 300, windowMs: 60_000 });
function guardCreditRoute(req, res) {
  if (!client.connected) return true; // keyless: no credits to protect
  const perIp = creditLimiter.check(clientIp(req));
  const global = perIp.ok ? creditGlobalLimiter.check("global") : perIp;
  if (perIp.ok && global.ok) return true;
  const retryAfterSeconds = Math.max(perIp.retryAfterSeconds, global.retryAfterSeconds);
  json(res, 429, {
    ok: false, status: "rate-limited",
    error: "Too many lookups from this connection. Wait a few seconds and try again.",
    retryAfterSeconds, attribution: "Data: CoinGecko API",
  }, { "retry-after": String(retryAfterSeconds) });
  return false;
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

async function handleRequest(req, res) {
  // Read-only tool: nothing here accepts writes.
  if (req.method !== "GET" && req.method !== "HEAD") {
    return json(res, 405, { ok: false, status: "method-not-allowed" });
  }
  const url = new URL(req.url, `http://localhost:${port}`);

  // Healthcheck for the host (Railway healthcheckPath). No secrets, no
  // market data: just liveness plus how many snapshots are on disk.
  if (url.pathname === "/healthz") {
    // Cheap liveness only: count files + read the newest capture.
    // Never parse the whole history for a healthcheck.
    const names = await listSnapshots(snapshotDir).catch(() => []);
    const latest = await readLatestSnapshot(snapshotDir).catch(() => null);
    return json(res, 200, {
      ok: true,
      status: "ok",
      snapshotCount: names.length,
      latestSnapshotAt: latest?.capturedAt ?? null,
      keyConfigured: client.connected,
    });
  }

  if (url.pathname === "/api/status") {
    const latest = await readLatestSnapshot(snapshotDir).catch(() => null);
    await ensureFastState();
    return json(res, 200, {
      ...client.status(),
      latestSnapshotAt: latest?.capturedAt ?? null,
      latestFastScanAt: fastState.lastScanAt,
      live: liveStatus(),
      attribution: "Data: CoinGecko API",
    });
  }

  // SSE push: a small signal when a capture/fast scan lands; the browser
  // refetches the JSON views. Flag off -> 404, browser keeps polling.
  if (url.pathname === "/api/stream") {
    if (!liveEnabled) return json(res, 404, { ok: false, status: "live-updates-off" });
    const ip = clientIp(req);
    if (!sseHub.canAdd(ip)) {
      return json(res, 503, { ok: false, status: "stream-full", error: "Too many live connections; polling instead." });
    }
    res.writeHead(200, { ...sseHeaders(), ...SECURITY_HEADERS });
    sseHub.add(res, ip);
    res.write(`event: hello\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
    req.on("close", () => sseHub.remove(res));
    return;
  }

  // Snapshot-derived views. These read only local, timestamped captures —
  // with no captures yet they report waiting, never sample data.
  if (url.pathname === "/api/feed" || url.pathname === "/api/boards") {
    const history = await loadHistory();
    const derived = await derivedViews(history);
    const { events, insights } = derived;
    const latest = history.latest;
    if (url.pathname === "/api/feed") {
      return json(res, 200, {
        ok: Boolean(latest),
        status: latest ? "live" : "waiting-for-live-data",
        asOf: latest?.capturedAt ?? null,
        cohort: latest?.cohort ?? null,
        snapshotCount: history.totalCount,
        baselineOnly: history.totalCount < 2 && !events.length,
        latestFastScanAt: fastState.lastScanAt,
        live: liveStatus(),
        events: events.slice(0, 100),
        insights,
        attribution: "Data: CoinGecko API",
      });
    }
    derived.boards ??= aggregateBoards(derived.snapshots, events);
    return json(res, 200, {
      ok: Boolean(latest),
      status: latest ? "live" : "waiting-for-live-data",
      asOf: latest?.capturedAt ?? null,
      snapshotCount: history.totalCount,
      ...derived.boards,
      insights,
      attribution: "Data: CoinGecko API",
    });
  }

  // Token Trail: whitelisted token lookups only (pools + info + data),
  // transformed server-side with the health score and fragmentation view.
  // Each panel degrades independently; the key never leaves this process.
  const trailMatch = url.pathname.match(/^\/api\/trail\/([A-Za-z0-9]{32,44})$/);
  if (trailMatch) {
    if (!guardCreditRoute(req, res)) return;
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
    if (!guardCreditRoute(req, res)) return;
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
    const history = await loadHistory();
    const events = await mergedEventsFrom(history);
    try {
      const svg = recapShareCardSvg(computeInsights(history.snapshots, events).digest, events);
      res.writeHead(200, { "content-type": "image/svg+xml", ...SECURITY_HEADERS });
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
        if (!guardCreditRoute(req, res)) return;
        const result = await client.get(build(m));
        return json(res, result.ok ? 200 : result.status === "waiting-for-key" ? 503 : 502, result);
      }
    }
    return json(res, 404, { ok: false, status: "not-found", error: "Unknown API route." });
  }

  // The share-card builder is shared verbatim with the browser (pure string
  // functions, no secrets, no data) so cards render identically in tests,
  // on the server, and in the page. Exact-path whitelist only.
  if (url.pathname === "/lib/sharecard.mjs" || url.pathname === "/lib/ohlcv.mjs" || url.pathname === "/lib/live.mjs" || url.pathname === "/lib/cardlayout.mjs" || url.pathname === "/lib/cardmodal.mjs") {
    const body = await readFile(path.join(root, "..", "src", "lib", path.basename(url.pathname)));
    res.writeHead(200, { "content-type": "text/javascript", ...SECURITY_HEADERS });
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
    const headers = { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", ...SECURITY_HEADERS };
    res.writeHead(200, headers);
    res.end(body);
  } catch {
    if (path.extname(file) || file.startsWith(".")) return json(res, 404, { error: "not found" });
    // SPA fallback for extensionless routes only
    const body = await readFile(path.join(publicDir, "index.html"));
    res.writeHead(200, { "content-type": "text/html", ...SECURITY_HEADERS });
    res.end(body);
  }
}

// Top-level error boundary: an unexpected throw (malformed request
// target, corrupt snapshot shape) must answer 500, never crash the
// process mid-judging. Message logged server-side; no stack to client.
const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error(`Request failed: ${err?.message ?? err}`);
    if (!res.headersSent) json(res, 500, { ok: false, status: "internal-error", error: "Something went wrong on the server. Try again shortly." });
    else res.end();
  });
});

server.listen(port, host, () => {
  console.log(`PoolHop running at http://${host}:${port}`);
  console.log(client.connected ? "CoinGecko key: configured (server-side)." : "CoinGecko key: not set — honest waiting states shown.");
  startCaptureScheduler();
  startSnapshotWatcher();
});

// External captures (e.g. a local cron writing snapshots beside a dev
// server) also push live: watch the snapshot file list and broadcast
// when it changes. Our own captures broadcast directly and update the
// shared signature so they never double-fire here.
let lastSnapshotSignature = null;
function startSnapshotWatcher() {
  if (!liveEnabled) return;
  const check = async () => {
    const names = await listSnapshots(snapshotDir).catch(() => []);
    const signature = names.join("|");
    if (lastSnapshotSignature != null && signature !== lastSnapshotSignature) {
      sseHub.broadcast("update", { reason: "full-capture", at: new Date().toISOString() });
    }
    lastSnapshotSignature = signature;
  };
  check();
  setInterval(check, 5_000).unref();
}

// Optional in-process capture schedule for hosting
// (POOLHOP_CAPTURE_INTERVAL_MINUTES=15 on Railway). A separate cron
// service cannot share the web service's volume, so the process that
// owns the volume does the capturing. Off unless the variable is set,
// so local runs and judge clones never call the API unasked. A capture
// only runs when the latest snapshot is at least one interval old, so
// restarts and redeploys do not create duplicates.
//
// Option B: between full captures, a lean fast scan (new + trending,
// 2 pages each, 4 credits) runs every POOLHOP_FAST_SCAN_MINUTES
// (default 2) unless POOLHOP_LIVE_UPDATES=0. One shared lock means a
// fast scan and a full capture never overlap; full wins the tick.
// Either landing broadcasts an SSE update to connected browsers.
function startCaptureScheduler() {
  const intervalMinutes = captureIntervalMinutes;
  if (!intervalMinutes || intervalMinutes <= 0) return;
  if (!client.connected) {
    console.warn("Capture schedule set but no CoinGecko key configured; captures will not run.");
    return;
  }
  let running = false;
  let failures = 0;
  let pausedUntilMs = 0;

  const broadcastUpdate = (reason, extra = {}) => {
    if (liveEnabled) sseHub.broadcast("update", { reason, at: new Date().toISOString(), ...extra });
  };

  async function runFullCapture() {
    const { snapshot, apiCalls } = await captureSnapshot(captureClient, snapshotDir, {
      pages: Number(process.env.POOLHOP_CAPTURE_PAGES ?? 5),
      liqPools: Number(process.env.POOLHOP_CAPTURE_LIQ_POOLS ?? 12),
    });
    await ensureFastState();
    fastState.creditsUsed += apiCalls;
    // Seen fast pools are now part of the full record; start fresh so
    // the next fast diff is against this baseline.
    fastState.seenPools = [];
    fastState = await saveFastState(fastScanDir, fastState);
    console.log(`Snapshot captured: ${snapshot.pools.length} pools at ${snapshot.capturedAt} (${apiCalls} credits)`);
    broadcastUpdate("full-capture", { snapshotAt: snapshot.capturedAt });
  }

  async function runFastScan() {
    await ensureFastState();
    const baseline = await readLatestSnapshot(snapshotDir).catch(() => null);
    const { pools, apiCalls } = await fetchFastScan(captureClient);
    const scannedAt = new Date().toISOString();
    const history = await loadHistory();
    const knownMoveKeys = new Set([
      ...history.events.map(moveKey),
      ...fastState.events.map(moveKey),
    ]);
    const fresh = detectFastEvents({
      baseline,
      priorFastPools: fastState.seenPools,
      scanPools: pools,
      knownMoveKeys,
      scannedAt,
    });
    const seenByAddress = new Map(fastState.seenPools.map((p) => [p.address, p]));
    for (const p of pools) seenByAddress.set(p.address, minimalPool(p));
    fastState.seenPools = [...seenByAddress.values()];
    fastState.events = [...fastState.events, ...fresh];
    fastState.lastScanAt = scannedAt;
    fastState.creditsUsed += apiCalls;
    fastState = await saveFastState(fastScanDir, fastState);
    console.log(`Fast scan: ${pools.length} pools, ${fresh.length} new move(s) at ${scannedAt} (${apiCalls} credits)`);
    broadcastUpdate("fast-scan", { scannedAt, newEvents: fresh.length });
  }

  const tick = async () => {
    if (running) return;
    const latest = await readLatestSnapshot(snapshotDir).catch(() => null);
    await ensureFastState();
    const guard = guardrailMode({ creditsUsed: creditEstimate(), budget: creditBudget });
    const effectiveFast = liveEnabled
      ? effectiveFastMinutes({ configuredMinutes: fastScanMinutes(), mode: guard.mode }) : 0;
    const action = decideCaptureAction({
      nowMs: Date.now(),
      running,
      pausedUntilMs,
      lastFullAtMs: latest ? Date.parse(latest.capturedAt) : null,
      fullIntervalMinutes: intervalMinutes,
      lastFastAtMs: fastState.lastScanAt ? Date.parse(fastState.lastScanAt) : null,
      fastIntervalMinutes: effectiveFast,
    });
    if (action === "none") return;
    running = true;
    try {
      if (action === "full") await runFullCapture();
      else await runFastScan();
      failures = 0;
      // Our own capture changed the file list; do not rebroadcast it.
      lastSnapshotSignature = (await listSnapshots(snapshotDir).catch(() => [])).join("|");
    } catch (err) {
      // A failed capture/scan must never take the site down. Back off
      // doubling (5m, 10m, 20m... cap 60m); a 429 pauses everything.
      failures += 1;
      const backoffMs = Math.min(60, 5 * 2 ** (failures - 1)) * 60_000;
      pausedUntilMs = Date.now() + backoffMs;
      if (err.apiCalls) {
        await ensureFastState();
        fastState.creditsUsed += err.apiCalls;
        fastState = await saveFastState(fastScanDir, fastState).catch(() => fastState);
      }
      console.error(`${action === "full" ? "Snapshot capture" : "Fast scan"} failed: ${err.message} (retry in ${backoffMs / 60000}m)`);
    } finally {
      running = false;
    }
  };
  console.log(`Capture schedule: full every ${intervalMinutes} minutes into ${snapshotDir}` +
    (liveEnabled ? `; fast scan every ${fastScanMinutes()} minutes; SSE push on` : "; live updates off"));
  tick();
  setInterval(tick, 15_000).unref();
}

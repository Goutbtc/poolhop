// OHLCV + holders-chart transforms and chart geometry.
//
// Shapes verified live on 2026-12-10 against the complimentary key:
// - Pool OHLCV: data.attributes.ohlcv_list rows are
//   [unixSeconds, open, high, low, close, volumeUsd], newest first.
//   Timeframes minute/hour/day all returned HTTP 200; limit works.
// - Holders chart: data.attributes.token_holders_list rows are
//   [isoTimestamp, holderCount], oldest first, roughly every 15 minutes.
// This module is pure (no fetch, no DOM) and is shared verbatim with the
// browser, like sharecard.mjs, so tests exercise the exact chart code.

const num = (v) => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export const OHLCV_TIMEFRAMES = Object.freeze(["minute", "hour", "day"]);

// API body -> candles oldest first. Rows with any missing OHLC value are
// dropped, never zero-filled. Volume may be null when the API omits it.
export function ohlcvFromApi(body) {
  const rows = body?.data?.attributes?.ohlcv_list;
  const candles = [];
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const [t, o, h, l, c, v] = row.map(num);
      if (t == null || o == null || h == null || l == null || c == null) continue;
      if (o < 0 || h < 0 || l < 0 || c < 0 || h < l) continue; // corrupt row
      candles.push({ t, o, h, l, c, v: v != null && v >= 0 ? v : null });
    }
  }
  candles.sort((a, b) => a.t - b.t);
  for (let i = candles.length - 1; i > 0; i--) {
    if (candles[i].t === candles[i - 1].t) candles.splice(i - 1, 1); // keep newest dup
  }
  const meta = body?.meta ?? {};
  return {
    candles,
    base: meta.base ? { symbol: meta.base.symbol ?? null, address: meta.base.address ?? null } : null,
    quote: meta.quote ? { symbol: meta.quote.symbol ?? null, address: meta.quote.address ?? null } : null,
  };
}

// Holders chart body -> 7d trend summary, or null when there is not
// enough real data to state a trend (fewer than two points, or a zero
// starting count). changePct is a percentage, e.g. -0.15 means -0.15%.
export function holdersTrendFromApi(body) {
  const rows = body?.data?.attributes?.token_holders_list;
  if (!Array.isArray(rows)) return null;
  const points = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const count = num(row[1]);
    const at = typeof row[0] === "string" ? row[0] : null;
    if (count == null || !at || Number.isNaN(Date.parse(at))) continue;
    points.push({ at, count });
  }
  points.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  if (!(first.count > 0)) return null;
  return {
    points: points.length,
    fromAt: first.at,
    toAt: last.at,
    fromCount: first.count,
    toCount: last.count,
    changePct: Math.round(((last.count / first.count) - 1) * 10000) / 100,
  };
}

// Price formatting that keeps small long-tail prices readable without
// inventing precision: more decimals the smaller the price.
export function formatPrice(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  const digits = abs >= 100 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 5 : abs >= 0.0001 ? 7 : 9;
  const fixed = v.toFixed(digits);
  return `$${digits > 2 ? fixed.replace(/0+$/, "").replace(/\.$/, ".0") : fixed}`;
}

// Pure chart geometry: candle bodies/wicks, volume bars, axis ticks.
// The browser renders SVG from this; tests pin the maths down.
export function chartGeometry(candles, { width = 720, height = 340 } = {}) {
  const list = (candles ?? []).filter(
    (c) => [c.t, c.o, c.h, c.l, c.c].every((x) => typeof x === "number" && Number.isFinite(x))
  );
  const padL = 8, padR = 76, padT = 12, padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const volH = Math.round(plotH * 0.16);
  const priceH = plotH - volH - 10;
  if (!list.length) {
    return { width, height, empty: true, candles: [], yTicks: [], xTicks: [], plot: { x: padL, y: padT, w: plotW, h: priceH } };
  }
  let min = Math.min(...list.map((c) => c.l));
  let max = Math.max(...list.map((c) => c.h));
  if (min === max) { const pad = Math.abs(min) * 0.01 || 1; min -= pad; max += pad; }
  const spanPad = (max - min) * 0.06;
  min -= spanPad; max += spanPad;
  const y = (price) => padT + ((max - price) / (max - min)) * priceH;
  const slot = plotW / list.length;
  const bodyW = Math.max(1, Math.min(14, slot * 0.62));
  const maxVol = Math.max(0, ...list.map((c) => (typeof c.v === "number" ? c.v : 0)));
  const volBase = padT + priceH + 10 + volH;

  const out = list.map((c, i) => {
    const cx = padL + slot * (i + 0.5);
    const up = c.c >= c.o;
    const bodyTop = y(Math.max(c.o, c.c));
    const bodyBottom = y(Math.min(c.o, c.c));
    return {
      ...c,
      up,
      cx,
      bodyX: cx - bodyW / 2,
      bodyY: bodyTop,
      bodyW,
      bodyH: Math.max(1, bodyBottom - bodyTop),
      wickTop: y(c.h),
      wickBottom: y(c.l),
      volY: maxVol > 0 && typeof c.v === "number" ? volBase - (c.v / maxVol) * volH : volBase,
      volH: maxVol > 0 && typeof c.v === "number" ? (c.v / maxVol) * volH : 0,
    };
  });

  const yTicks = [];
  for (let i = 0; i <= 4; i++) {
    const price = min + ((max - min) * i) / 4;
    yTicks.push({ price, y: y(price), label: formatPrice(price) });
  }
  const xTickIdx = [...new Set([0, Math.floor(list.length / 3), Math.floor((2 * list.length) / 3), list.length - 1])];
  const xTicks = xTickIdx.map((i) => ({ t: list[i].t, x: out[i].cx }));
  return {
    width, height, empty: false, candles: out, yTicks, xTicks,
    min, max, maxVol,
    plot: { x: padL, y: padT, w: plotW, h: priceH },
    volBase,
    last: out[out.length - 1],
  };
}

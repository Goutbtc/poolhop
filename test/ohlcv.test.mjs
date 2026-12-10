// OHLCV/holders tests use synthetic fixtures in the exact shapes verified
// live on 2026-12-10 (ohlcv_list newest first; holders list oldest first).
// Test-only, never rendered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ohlcvFromApi, holdersTrendFromApi, chartGeometry, formatPrice } from "../src/lib/ohlcv.mjs";

const ohlcvBody = {
  data: {
    attributes: {
      ohlcv_list: [
        [300, 3, 4, 2.5, 3.5, 900],
        [200, 2, 3, 1.5, 3, 700],
        [100, 1, 2, 0.5, 2, null],
        [50, null, 1, 1, 1, 10], // missing open: dropped, never zero-filled
      ],
    },
  },
  meta: {
    base: { symbol: "ABC", address: "TokenAddr111" },
    quote: { symbol: "SOL", address: "So111" },
  },
};

test("ohlcvFromApi sorts oldest first, drops incomplete rows, keeps meta", () => {
  const { candles, base, quote } = ohlcvFromApi(ohlcvBody);
  assert.equal(candles.length, 3);
  assert.deepEqual(candles.map((c) => c.t), [100, 200, 300]);
  assert.equal(candles[0].v, null);
  assert.equal(base.symbol, "ABC");
  assert.equal(quote.symbol, "SOL");
  assert.deepEqual(ohlcvFromApi(null).candles, []);
  assert.deepEqual(ohlcvFromApi({}).candles, []);
});

test("holdersTrendFromApi computes the real change, refuses thin data", () => {
  const trend = holdersTrendFromApi({
    data: {
      attributes: {
        token_holders_list: [
          ["2026-12-03T00:00:00Z", 1000],
          ["2026-12-06T00:00:00Z", 1050],
          ["2026-12-10T00:00:00Z", 1100],
        ],
      },
    },
  });
  assert.equal(trend.points, 3);
  assert.equal(trend.fromCount, 1000);
  assert.equal(trend.toCount, 1100);
  assert.equal(trend.changePct, 10);
  assert.equal(holdersTrendFromApi({ data: { attributes: { token_holders_list: [["2026-12-10T00:00:00Z", 5]] } } }), null);
  assert.equal(holdersTrendFromApi(null), null);
  assert.equal(
    holdersTrendFromApi({ data: { attributes: { token_holders_list: [["2026-12-03T00:00:00Z", 0], ["2026-12-10T00:00:00Z", 5]] } } }),
    null
  );
});

test("chartGeometry places candles, wicks, volume and ticks inside the plot", () => {
  const { candles } = ohlcvFromApi(ohlcvBody);
  const g = chartGeometry(candles, { width: 720, height: 340 });
  assert.equal(g.empty, false);
  assert.equal(g.candles.length, 3);
  for (const c of g.candles) {
    assert.ok(c.bodyX >= g.plot.x && c.bodyX + c.bodyW <= g.plot.x + g.plot.w);
    assert.ok(c.wickTop <= c.bodyY && c.wickBottom >= c.bodyY + c.bodyH - 1);
    assert.ok(c.volY + c.volH <= g.volBase + 0.001);
  }
  assert.equal(g.candles[0].volH, 0); // null volume: no bar, not invented
  assert.ok(g.candles[2].volH > g.candles[1].volH);
  assert.equal(g.yTicks.length, 5);
  assert.ok(g.yTicks[4].price > g.yTicks[0].price);
  assert.equal(g.last.t, 300);
  assert.equal(g.last.up, true);
});

test("chartGeometry handles empty and flat series honestly", () => {
  assert.equal(chartGeometry([]).empty, true);
  const flat = chartGeometry([{ t: 1, o: 2, h: 2, l: 2, c: 2, v: 0 }]);
  assert.equal(flat.empty, false);
  assert.ok(flat.max > flat.min);
  assert.ok(flat.candles[0].bodyH >= 1);
});

test("formatPrice keeps small prices readable", () => {
  assert.equal(formatPrice(123.456), "$123.46");
  assert.equal(formatPrice(0.057888), "$0.05789");
  assert.equal(formatPrice(0.0000123), "$0.0000123");
  assert.equal(formatPrice(null), "—");
});

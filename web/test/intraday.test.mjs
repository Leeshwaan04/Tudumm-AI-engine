import { test } from "node:test";
import assert from "node:assert/strict";

const { intradayStats, sessionVwap, volumeProfile } = await import("../src/engine/intraday.ts");

const bar = (t, o, h, l, c, v) => ({ t, o, h, l, c, v });

test("session VWAP resets at the Indian trading-date boundary", () => {
  const first = Date.UTC(2026, 10, 13, 3, 45) / 1000;
  const nextDay = first + 86_400;
  const values = sessionVwap([
    bar(first, 100, 102, 98, 100, 10),
    bar(first + 900, 102, 104, 100, 102, 10),
    bar(nextDay, 200, 202, 198, 200, 10),
  ]);
  assert.equal(values[0]?.value, 100);
  assert.equal(values[1]?.value, 101);
  assert.equal(values[2]?.value, 200);
});

test("profile levels cover the 70% value area and expose OHLC-estimated bins", () => {
  const profile = volumeProfile([
    bar(1, 100, 102, 100, 101, 100),
    bar(2, 104, 106, 104, 105, 300),
  ], 12);
  assert.ok(profile);
  assert.ok(profile.val <= profile.poc && profile.poc <= profile.vah);
  assert.equal(profile.bins.length, 12);
  assert.ok(Math.abs(profile.bins.reduce((sum, volume) => sum + volume, 0) - 400) < 1e-8);
});

test("intraday stats avoid unsupported relative volume and opening range claims", () => {
  assert.deepEqual(intradayStats([]), { atr: null, relativeVolume: null, openingRange: null });
  const start = Date.UTC(2026, 10, 13, 3, 45) / 1000;
  const bars = Array.from({ length: 22 }, (_, i) => bar(start + i * 900, 100 + i, 102 + i, 99 + i, 101 + i, 10 + i));
  const stats = intradayStats(bars);
  assert.deepEqual(stats.openingRange, { high: 103, low: 99 });
  assert.ok(stats.atr !== null && stats.atr > 0);
  assert.ok(stats.relativeVolume !== null && stats.relativeVolume > 0);
});

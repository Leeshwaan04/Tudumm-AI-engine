import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const { createDemoCandles, createDemoDepth, createDemoInstrument, createDemoProfile } = await import("../src/engine/demo.ts");
const demoCss = await readFile(new URL("../src/styles/demo.css", import.meta.url), "utf8");
const demoPage = await readFile(new URL("../src/pages/DemoChart.tsx", import.meta.url), "utf8");
const liveChart = await readFile(new URL("../src/components/LiveChart.tsx", import.meta.url), "utf8");

test("demo preview candles are deterministic, valid, and confined to one sample session", () => {
  const bars = createDemoCandles();
  assert.deepEqual(bars, createDemoCandles());
  assert.equal(bars.length, 25);
  assert.equal(bars[0]?.t, Date.UTC(2026, 10, 13, 3, 45) / 1000);
  for (const bar of bars) {
    assert.ok(bar.l <= bar.o && bar.l <= bar.c);
    assert.ok(bar.h >= bar.o && bar.h >= bar.c);
    assert.ok(bar.v > 0);
  }
});

test("demo instrument is marked non-live and cannot carry a trading signal", () => {
  const instrument = createDemoInstrument(createDemoCandles().at(-1).c);
  assert.equal(instrument.live, false);
  assert.equal(instrument.source, "SIMULATED demo");
  assert.equal(instrument.signal.status, "sit_out");
  assert.equal(instrument.signal.live, false);
});

test("demo profile is a deterministic descending OHLCV estimate", () => {
  const profile = createDemoProfile(createDemoCandles());
  assert.equal(profile.rows.length, 36);
  assert.ok(profile.rows.every((row, index) => index === 0 || profile.rows[index - 1].price > row.price));
  assert.equal(profile.rows.filter((row) => row.level === "poc").length, 1);
  assert.ok(profile.rows.every((row) => row.volume >= 0 && row.width >= 0 && row.width <= 100));
  assert.ok(profile.val <= profile.poc && profile.poc <= profile.vah);
});

test("demo depth is fixed illustrative data centered on a reference and has no live signal", () => {
  const center = 25_900;
  const rows = createDemoDepth(center);
  assert.equal(rows.length, 11);
  assert.equal(rows.filter((row) => row.reference).length, 1);
  assert.equal(rows.find((row) => row.reference).price, center);
  assert.ok(rows.every((row) => row.bidQty >= 0 && row.askQty >= 0 && row.bidVolume > 0 && row.askVolume > 0));
  assert.deepEqual(rows, createDemoDepth(center));
});

test("demo chart stacks the profile below a full-width plot on tablet and mobile", () => {
  const narrowLayout = demoCss.slice(demoCss.indexOf("@media (max-width: 820px)"), demoCss.indexOf("@media (max-width: 620px)"));
  assert.match(narrowLayout, /\.demo-chart-layout\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(narrowLayout, /\.demo-profile\s*\{[^}]*border-top:\s*1px solid var\(--line\)/);
  assert.match(narrowLayout, /\.demo-profile__rows\s*\{\s*grid-template-rows:\s*repeat\(36,\s*14px\)/);
  assert.match(narrowLayout, /\.demo-profile__row\s*\{[^}]*font-size:\s*11px/);
});

test("demo ticket and safety disclosures remain readable without fading disabled controls", () => {
  assert.match(demoCss, /\.demo-disclosure\s*\{[^}]*font-size:\s*12px/);
  assert.match(demoCss, /\.demo-ticket__fields label\s*\{[^}]*font-size:\s*12px/);
  assert.match(demoCss, /\.demo-ticket__fields input,\s*\.demo-ticket__fields select\s*\{[^}]*font:\s*12px var\(--font-mono\);[^}]*opacity:\s*1/);
  assert.match(demoCss, /\.demo-ticket__actions button\s*\{[^}]*font:\s*12px var\(--font-mono\);[^}]*opacity:\s*1/);
  assert.match(demoCss, /\.demo-ticket__note\s*\{[^}]*font-size:\s*12px/);
  assert.match(demoCss, /\.demo-warning\s*\{[^}]*font-size:\s*12px/);
});

test("chart renderer resizes from its container and window resize events", () => {
  assert.match(liveChart, /autoSize:\s*false/);
  assert.match(liveChart, /new ResizeObserver\(resizeChart\)/);
  assert.match(liveChart, /c\.resize\(clientWidth,\s*clientHeight,\s*true\)/);
  assert.match(liveChart, /window\.addEventListener\("resize",\s*resizeChart\)/);
  assert.match(liveChart, /resizeObserver\.disconnect\(\)/);
  assert.match(liveChart, /window\.removeEventListener\("resize",\s*resizeChart\)/);
});

test("depth and profile labels use readable size and contrast", () => {
  assert.match(demoCss, /\.demo-depth__columns\s*\{[^}]*color:\s*var\(--text-2\);[^}]*font-size:\s*10px/);
  assert.match(demoCss, /\.demo-vap__legend\s*\{[^}]*color:\s*var\(--text-2\);[^}]*font-size:\s*10px/);
  assert.match(demoCss, /\.demo-vap__row\s*\{[^}]*color:\s*var\(--text-2\);[^}]*font-size:\s*10px/);
  assert.match(demoCss, /\.demo-profile__row\s*\{[^}]*color:\s*var\(--text-2\);[^}]*font-size:\s*10px/);
  assert.match(demoCss, /\.demo-depth__note\s*\{[^}]*color:\s*var\(--text-2\);[^}]*font-size:\s*11px/);
  assert.match(demoCss, /\.demo-footnote\s*\{[^}]*color:\s*var\(--text-2\);[^}]*font-size:\s*11px/);
});

test("every disabled ticket control references its inert-state explanation", () => {
  const controls = [...demoPage.matchAll(/<(?:select|input|button)\b[^>]*>/g)].filter(([tag]) => /\bdisabled\b/.test(tag));
  assert.equal(controls.length, 6);
  assert.ok(controls.every(([tag]) => tag.includes('aria-describedby="demo-ticket-note"')));
});

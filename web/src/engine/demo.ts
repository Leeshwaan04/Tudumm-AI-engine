import type { Instrument } from "./types";
import type { Bar } from "../api/market";

export interface DemoProfileRow {
  price: number;
  volume: number;
  width: number;
  level: "poc" | "vah" | "val" | null;
}

export interface DemoProfile {
  rows: DemoProfileRow[];
  poc: number | null;
  vah: number | null;
  val: number | null;
}

export interface DemoDepthRow {
  price: number;
  bidQty: number;
  askQty: number;
  bidVolume: number;
  askVolume: number;
  reference: boolean;
}

const DEMO_START = Date.UTC(2026, 10, 13, 3, 45) / 1000;

/** Reproducible sample candles for the isolated chart preview; never used by live market state. */
export function createDemoCandles(): Bar[] {
  let close = 25_962.4;
  return Array.from({ length: 25 }, (_, index) => {
    const open = close;
    close = Math.max(1, open + Math.sin(index * 1.71) * 22 + Math.cos(index * 0.63) * 8 + 1.2);
    const high = Math.max(open, close) + 4 + Math.abs(Math.sin(index * 2.37)) * 12;
    const low = Math.min(open, close) - 4 - Math.abs(Math.cos(index * 1.29)) * 11;
    return {
      t: DEMO_START + index * 900,
      o: open,
      h: high,
      l: low,
      c: close,
      v: Math.round(18_000 + Math.sin(index * 0.87) * 9_000 + Math.cos(index * 1.43) * 4_000),
    };
  });
}

/** OHLCV-derived profile rows for the isolated preview; these are not exchange volume-at-price. */
export function createDemoProfile(bars: Bar[], binCount = 36): DemoProfile {
  if (!bars.length || binCount < 2) return { rows: [], poc: null, vah: null, val: null };
  const low = Math.min(...bars.map((bar) => bar.l));
  const high = Math.max(...bars.map((bar) => bar.h));
  const width = (high - low) / binCount;
  const bins = new Array<number>(binCount).fill(0);
  if (width > 0) {
    for (const bar of bars) {
      const range = bar.h - bar.l;
      if (range <= 0) continue;
      const first = Math.max(0, Math.floor((bar.l - low) / width));
      const last = Math.min(binCount - 1, Math.floor((bar.h - low) / width));
      for (let index = first; index <= last; index++) {
        const binLow = low + index * width;
        const overlap = Math.max(0, Math.min(bar.h, binLow + width) - Math.max(bar.l, binLow));
        bins[index] = (bins[index] ?? 0) + Math.max(0, bar.v) * overlap / range;
      }
    }
  } else {
    bins[0] = bars.reduce((sum, bar) => sum + Math.max(0, bar.v), 0);
  }
  const maxVolume = Math.max(...bins);
  let pocIndex = bins.findIndex((volume) => volume === maxVolume);
  if (pocIndex < 0) pocIndex = 0;
  const total = bins.reduce((sum, volume) => sum + volume, 0);
  const target = total * 0.7;
  let accumulated = bins[pocIndex] ?? 0;
  let left = pocIndex;
  let right = pocIndex;
  while (accumulated < target && (left > 0 || right < binCount - 1)) {
    const below = left > 0 ? bins[left - 1] ?? 0 : -1;
    const above = right < binCount - 1 ? bins[right + 1] ?? 0 : -1;
    if (above > below) {
      right++;
      accumulated += bins[right] ?? 0;
    } else {
      left--;
      accumulated += bins[left] ?? 0;
    }
  }
  const price = (index: number) => low + (index + 0.5) * width;
  return {
    rows: bins.map((volume, index) => ({
      price: price(index),
      volume,
      width: maxVolume > 0 ? Math.max(3, (volume / maxVolume) * 100) : 0,
      level: (index === pocIndex ? "poc" : index === right ? "vah" : index === left ? "val" : null) as DemoProfileRow["level"],
    })).reverse(),
    poc: low + (pocIndex + 0.5) * width,
    vah: low + (right + 1) * width,
    val: low + left * width,
  };
}

/** Fixed illustrative depth rows, deliberately disconnected from market and broker state. */
export function createDemoDepth(referencePrice: number, levels = 5): DemoDepthRow[] {
  const step = 5;
  return Array.from({ length: levels * 2 + 1 }, (_, index) => {
    const offset = levels - index;
    const price = referencePrice + offset * step;
    const reference = offset === 0;
    const seed = index + 3;
    return {
      price,
      bidQty: offset < 0 ? Math.round(120 + Math.abs(Math.sin(seed * 1.37)) * 720) : 0,
      askQty: offset > 0 ? Math.round(110 + Math.abs(Math.cos(seed * 1.19)) * 680) : 0,
      bidVolume: Math.round(80 + Math.abs(Math.sin(seed * 0.83)) * 540),
      askVolume: Math.round(75 + Math.abs(Math.cos(seed * 0.91)) * 510),
      reference,
    };
  });
}

export function createDemoInstrument(price: number): Instrument {
  return {
      symbol: "NIFTY",
      name: "NIFTY 50",
      exchange: "NSE",
      market: "IN",
      assetClass: "index",
      currency: "INR",
      decimals: 2,
      price,
      prevClose: 25_884.1,
      aliases: ["NIFTY 50"],
      source: "SIMULATED demo",
      live: false,
      signal: {
        id: "DEMO-NIFTY",
        symbol: "NIFTY",
        status: "sit_out",
        regime: "unknown",
        issuedMinutesAgo: 0,
        layers: { price: null, flow: null, derivatives: null, fundamentals: null, context: null },
        thesis: "Demo chart preview only. Signal generation is disabled.",
        invalidation: null,
        live: false,
        sitOutReason: "No signal generation in demo mode.",
        candidate: null,
        lastClosed: null,
      },
  };
}

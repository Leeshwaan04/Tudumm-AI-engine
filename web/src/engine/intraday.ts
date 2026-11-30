import type { Bar } from "../api/market";

export interface VolumeProfile {
  poc: number;
  vah: number;
  val: number;
  bins: number[];
}

export interface IntradayStats {
  atr: number | null;
  relativeVolume: number | null;
  openingRange: { high: number; low: number } | null;
}

const IST_OFFSET_SECONDS = 19_800;
const istDay = (t: number) => Math.floor((t + IST_OFFSET_SECONDS) / 86_400);

/** Session-anchored VWAP; candle volume is exchange-reported, not bid/ask classified. */
export function sessionVwap(bars: Bar[]): { t: number; value: number }[] {
  const out: { t: number; value: number }[] = [];
  let day = -1;
  let pv = 0;
  let volume = 0;
  for (const bar of bars) {
    const nextDay = istDay(bar.t);
    if (nextDay !== day) {
      day = nextDay;
      pv = 0;
      volume = 0;
    }
    if (bar.v > 0) {
      pv += ((bar.h + bar.l + bar.c) / 3) * bar.v;
      volume += bar.v;
    }
    if (volume > 0) out.push({ t: bar.t, value: pv / volume });
  }
  return out;
}

/** Approximate profile: 15m OHLCV is distributed uniformly over each candle's price range. */
export function volumeProfile(bars: Bar[], bins = 36): VolumeProfile | null {
  if (!bars.length || bins < 2) return null;
  const low = Math.min(...bars.map((bar) => bar.l));
  const high = Math.max(...bars.map((bar) => bar.h));
  if (!Number.isFinite(low) || !Number.isFinite(high)) return null;
  const width = (high - low) / bins;
  const volumes = new Array<number>(bins).fill(0);
  if (width <= 0) {
    volumes[0] = bars.reduce((sum, bar) => sum + Math.max(0, bar.v), 0);
  } else {
    for (const bar of bars) {
      if (!(bar.v > 0)) continue;
      const range = bar.h - bar.l;
      if (!(range > 0)) {
        const index = Math.min(bins - 1, Math.max(0, Math.floor((bar.c - low) / width)));
        volumes[index] = (volumes[index] ?? 0) + bar.v;
        continue;
      }
      const first = Math.max(0, Math.floor((bar.l - low) / width));
      const last = Math.min(bins - 1, Math.floor((bar.h - low) / width));
      for (let index = first; index <= last; index++) {
        const binLow = low + index * width;
        const overlap = Math.max(0, Math.min(bar.h, binLow + width) - Math.max(bar.l, binLow));
        volumes[index] = (volumes[index] ?? 0) + bar.v * overlap / range;
      }
    }
  }
  const total = volumes.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return null;
  let pocIndex = 0;
  for (let i = 1; i < bins; i++) if ((volumes[i] ?? 0) > (volumes[pocIndex] ?? 0)) pocIndex = i;
  const target = total * 0.7;
  let accumulated = volumes[pocIndex] ?? 0;
  let left = pocIndex;
  let right = pocIndex;
  while (accumulated < target && (left > 0 || right < bins - 1)) {
    const below = left > 0 ? volumes[left - 1] ?? 0 : -1;
    const above = right < bins - 1 ? volumes[right + 1] ?? 0 : -1;
    if (above > below) {
      right++;
      accumulated += above;
    } else {
      left--;
      accumulated += below;
    }
  }
  return {
    poc: low + (pocIndex + 0.5) * width,
    val: low + left * width,
    vah: low + (right + 1) * width,
    bins: volumes,
  };
}

export function intradayStats(bars: Bar[]): IntradayStats {
  const last = bars.at(-1);
  if (!last) return { atr: null, relativeVolume: null, openingRange: null };
  const currentDay = bars.filter((bar) => istDay(bar.t) === istDay(last.t));
  const firstTwo = currentDay.slice(0, 2);
  const openingRange = firstTwo.length === 2
    ? { high: Math.max(...firstTwo.map((bar) => bar.h)), low: Math.min(...firstTwo.map((bar) => bar.l)) }
    : null;
  const ranges = bars.slice(-15).map((bar, index, tail) => {
    const previous = index === 0 ? bars[bars.length - 16] : tail[index - 1];
    return previous
      ? Math.max(bar.h - bar.l, Math.abs(bar.h - previous.c), Math.abs(bar.l - previous.c))
      : bar.h - bar.l;
  });
  const atr = ranges.length >= 14 ? ranges.slice(-14).reduce((sum, value) => sum + value, 0) / 14 : null;
  const priorVolumes = bars.slice(-21, -1).map((bar) => bar.v).filter((value) => value > 0);
  const average = priorVolumes.length ? priorVolumes.reduce((sum, value) => sum + value, 0) / priorVolumes.length : 0;
  return {
    atr,
    relativeVolume: average > 0 ? last.v / average : null,
    openingRange,
  };
}

// India via 5paisa: map Tudumm symbols to 5paisa scrip codes, backfill daily history, and turn
// MarketFeedV3 ticks into quotes + today's forming daily bar.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INSTRUMENTS } from "../../worker/src/market/instruments.ts";
import type { CandleRow, QuoteRow, SnapshotRow } from "../../worker/src/market/types.ts";
import type { VixHistorySnapshot } from "../../worker/src/market/snapshots.ts";
import { roundTo } from "../../worker/src/engine/util.ts";
import type { FivePaisa, FpScrip, FpTick } from "./fivepaisa.ts";
import { parseNetDate } from "./fivepaisa.ts";

export const IN_DEFS = INSTRUMENTS.filter((i) => i.market === "IN");
export const VIX = "INDIAVIX";
const MAX_LIVE_QUOTE_AGE_MS = 120_000;

/** Index names as they can appear in the scrip master (Name / FullName / SymbolRoot / ScripData). */
const INDEX_NAMES: Record<string, string[]> = {
  NIFTY: ["NIFTY", "NIFTY 50", "NIFTY50", "NIFTY_EQ", "NIFTY 50_EQ"],
  BANKNIFTY: ["BANKNIFTY", "NIFTY BANK", "BANK NIFTY", "BANKNIFTY_EQ", "NIFTY BANK_EQ"],
  [VIX]: ["INDIAVIX", "INDIA VIX", "INDIAVIX_EQ", "INDIA VIX_EQ"],
};
/** Last-resort index codes widely used with 5paisa's feed. Only used when name matching fails, and logged. */
const INDEX_FALLBACK: Record<string, number> = { NIFTY: 999920000, BANKNIFTY: 999920005 };

export function istYmd(ms: number): string {
  return new Date(ms + 330 * 60000).toISOString().slice(0, 10);
}
/** Daily candle key used everywhere in Tudumm: 00:00 UTC of the IST trading date. */
export function dayT(ymd: string): number {
  return Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10)) / 1000;
}

/* ---------------- scrip master ---------------- */

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export interface ScripRow {
  exch: string;
  exchType: string;
  code: number;
  names: string[]; // upper-cased Name, FullName, SymbolRoot, ScripData
  series: string;
  scripType: string;
  expiry: string;
  strikeRate: number | null;
  tickSize: number | null;
  lotSize: number | null;
  qtyLimit: number | null;
  multiplier: number | null;
  isin: string;
  scripData: string;
  fullName: string;
}

export function parseScripMaster(csv: string): ScripRow[] {
  const rows = parseCsv(csv);
  const head = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
  const col = (n: string) => head.indexOf(n.toLowerCase());
  const iEx = col("Exch");
  const iTy = col("ExchType");
  const iCode = col("ScripCode") >= 0 ? col("ScripCode") : col("Scripcode");
  if (iEx < 0 || iTy < 0 || iCode < 0) throw new Error(`scrip master: unexpected header (${head.slice(0, 8).join(",")})`);
  const nameCols = ["Name", "FullName", "SymbolRoot", "ScripData"].map(col).filter((k) => k >= 0);
  const iSeries = col("Series");
  const iType = col("ScripType");
  const iExpiry = col("Expiry");
  const iStrike = col("StrikeRate");
  const iTick = col("TickSize");
  const iLot = col("LotSize");
  const iQtyLimit = col("QtyLimit");
  const iMultiplier = col("Multiplier");
  const iIsin = col("ISIN");
  const iScripData = col("ScripData");
  const iFullName = col("FullName");
  const out: ScripRow[] = [];
  for (const r of rows) {
    const code = Number(r[iCode]);
    if (!Number.isFinite(code) || code <= 0) continue;
    const numeric = (i: number): number | null => {
      if (i < 0) return null;
      const raw = String(r[i] ?? "").trim();
      if (!raw) return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };
    out.push({
      exch: String(r[iEx] ?? "").trim(),
      exchType: String(r[iTy] ?? "").trim().toUpperCase(),
      code,
      names: nameCols.map((k) => String(r[k] ?? "").trim().toUpperCase()).filter(Boolean),
      series: iSeries >= 0 ? String(r[iSeries] ?? "").trim().toUpperCase() : "",
      scripType: iType >= 0 ? String(r[iType] ?? "").trim().toUpperCase() : "",
      expiry: iExpiry >= 0 ? String(r[iExpiry] ?? "").trim() : "",
      strikeRate: numeric(iStrike),
      tickSize: numeric(iTick),
      lotSize: numeric(iLot),
      qtyLimit: numeric(iQtyLimit),
      multiplier: numeric(iMultiplier),
      isin: iIsin >= 0 ? String(r[iIsin] ?? "").trim().toUpperCase() : "",
      scripData: iScripData >= 0 ? String(r[iScripData] ?? "").trim().toUpperCase() : "",
      fullName: iFullName >= 0 ? String(r[iFullName] ?? "").trim() : "",
    });
  }
  return out;
}

/** Resolve NSE cash scrip codes for the India universe + India VIX. `overrides` wins (FIVEPAISA_SCRIPS). */
export function resolveScrips(rows: ScripRow[], overrides: Record<string, number>): { map: Map<string, FpScrip>; notes: string[] } {
  const map = new Map<string, FpScrip>();
  const notes: string[] = [];
  const nseCash = rows.filter((r) => r.exch === "N" && r.exchType === "C");
  const want = [...IN_DEFS.map((i) => ({ symbol: i.symbol, data: i.dataSymbol.toUpperCase(), index: i.assetClass === "index" })), { symbol: VIX, data: VIX, index: true }];
  for (const w of want) {
    const o = overrides[w.symbol];
    if (o) {
      map.set(w.symbol, { exch: "N", exchType: "C", code: o });
      notes.push(`${w.symbol}=${o} (override)`);
      continue;
    }
    let hit: ScripRow | undefined;
    if (w.index) {
      const names = INDEX_NAMES[w.symbol] ?? [w.data];
      hit = nseCash.find((r) => r.names.some((n) => names.includes(n)) && r.code >= 999_000_000) ?? nseCash.find((r) => r.names.some((n) => names.includes(n)) && r.series !== "EQ");
    } else {
      hit = nseCash.find((r) => r.names.includes(`${w.data}_EQ`)) ?? nseCash.find((r) => r.names.includes(w.data) && (r.series === "EQ" || r.series === ""));
    }
    if (hit) {
      map.set(w.symbol, { exch: "N", exchType: "C", code: hit.code });
      notes.push(`${w.symbol}=${hit.code}`);
    } else if (INDEX_FALLBACK[w.symbol]) {
      map.set(w.symbol, { exch: "N", exchType: "C", code: INDEX_FALLBACK[w.symbol] as number });
      notes.push(`${w.symbol}=${INDEX_FALLBACK[w.symbol]} (fallback code: not found by name; verify or set FIVEPAISA_SCRIPS)`);
    } else notes.push(`${w.symbol}: NOT FOUND (set FIVEPAISA_SCRIPS=${w.symbol}=<code>)`);
  }
  return { map, notes };
}

/** Newest cached scrip master for a segment (any date), or null. */
export function latestCached(dir: string, segment: string): { file: string; ymd: string } | null {
  if (!existsSync(dir)) return null;
  const re = new RegExp(`^scrips-${segment}-(\\d{4}-\\d{2}-\\d{2})\\.csv$`);
  const hits = readdirSync(dir)
    .map((f) => ({ f, m: re.exec(f) }))
    .filter((x): x is { f: string; m: RegExpExecArray } => !!x.m)
    .sort((a, b) => (a.m[1] as string).localeCompare(b.m[1] as string));
  const last = hits[hits.length - 1];
  return last ? { file: join(dir, last.f), ymd: last.m[1] as string } : null;
}

export const FIVEPAISA_SCRIP_SEGMENTS = ["nse_eq", "nse_fo", "bse_eq", "bse_fo", "ncd_fo", "mcx_fo", "all"] as const;

export interface ScripCatalog {
  rows: ScripRow[];
  segments: { name: string; rowCount: number; asOfDate: string; usedCache: boolean }[];
}

/** Load the requested 5paisa instrument segments, keeping cache fallback visible to callers. */
export async function loadScripCatalog(
  fp: Pick<FivePaisa, "scripMasterCsv">,
  cacheDir: string,
  requested: readonly string[],
  nowMs: number,
): Promise<ScripCatalog> {
  const segments = [...new Set(requested)];
  if (!segments.length) throw new Error("at least one 5paisa scrip-master segment is required");
  if (segments.length > 7 || segments.some((s) => !(FIVEPAISA_SCRIP_SEGMENTS as readonly string[]).includes(s))) {
    throw new Error(`unsupported 5paisa scrip-master segment (supported: ${FIVEPAISA_SCRIP_SEGMENTS.join(", ")})`);
  }

  const dir = join(cacheDir, "5paisa");
  mkdirSync(dir, { recursive: true });
  const today = istYmd(nowMs);
  const rows = new Map<string, ScripRow>();
  const summaries: ScripCatalog["segments"] = [];

  for (const segment of segments) {
    const file = join(dir, `scrips-${segment}-${today}.csv`);
    let csv: string;
    let asOfDate = today;
    let usedCache = false;
    if (existsSync(file)) csv = readFileSync(file, "utf8");
    else {
      try {
        csv = await fp.scripMasterCsv(segment);
        writeFileSync(file, csv);
      } catch (error) {
        const old = latestCached(dir, segment);
        if (!old) {
          const reason = error instanceof Error ? error.message : "unknown error";
          throw new Error(`5paisa ${segment} scrip master unavailable and no cached copy exists: ${reason}`, { cause: error });
        }
        csv = readFileSync(old.file, "utf8");
        asOfDate = old.ymd;
        usedCache = true;
      }
    }

    const parsed = parseScripMaster(csv);
    if (!parsed.length) throw new Error(`5paisa ${segment} scrip master contained no valid instruments`);
    for (const row of parsed) rows.set(`${row.exch}|${row.exchType}|${row.code}`, row);
    summaries.push({ name: segment, rowCount: parsed.length, asOfDate, usedCache });
  }

  return { rows: [...rows.values()], segments: summaries };
}

/**
 * Scrip master for NSE cash, cached per IST day under runner/.cache/5paisa/. 5paisa rebuilds it around
 * midnight and answers 404 ("Cache not available ... retry") meanwhile, so a failed download falls back
 * to the newest cached copy: the codes of these instruments practically never change.
 */
export async function loadScrips(fp: FivePaisa, cacheDir: string, overrides: Record<string, number>, nowMs: number) {
  const dir = join(cacheDir, "5paisa");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `scrips-nse_eq-${istYmd(nowMs)}.csv`);
  let csv: string;
  let fallbackNote: string | null = null;
  if (existsSync(file)) csv = readFileSync(file, "utf8");
  else {
    try {
      csv = await fp.scripMasterCsv("nse_eq");
      writeFileSync(file, csv);
    } catch (e) {
      const old = latestCached(dir, "nse_eq");
      if (!old) throw e;
      csv = readFileSync(old.file, "utf8");
      fallbackNote = `today's scrip master isn't available yet (${e instanceof Error ? e.message : "error"}); using the copy from ${old.ymd}`;
    }
  }
  let res = resolveScrips(parseScripMaster(csv), overrides);
  // NSE indices may live only in the full master; try it once if any index is unresolved
  if ([...IN_DEFS.filter((i) => i.assetClass === "index").map((i) => i.symbol), VIX].some((s) => !res.map.has(s) || res.notes.some((n) => n.startsWith(`${s}=`) && n.includes("fallback")))) {
    const allFile = join(dir, `scrips-all-${istYmd(nowMs)}.csv`);
    try {
      let all: string;
      if (existsSync(allFile)) all = readFileSync(allFile, "utf8");
      else {
        all = await fp.scripMasterCsv("all");
        writeFileSync(allFile, all);
      }
      res = resolveScrips(parseScripMaster(csv + "\n" + all.split(/\r?\n/).slice(1).join("\n")), overrides);
    } catch {
      /* keep the nse_eq result */
    }
  }
  if (fallbackNote) res.notes.unshift(fallbackNote);
  return res;
}

/* ---------------- history ---------------- */

export async function backfillDaily(fp: FivePaisa, scrips: Map<string, FpScrip>, nowMs: number, days: number) {
  const to = istYmd(nowMs);
  const from = istYmd(nowMs - days * 86400000);
  const candles: CandleRow[] = [];
  const vixHist: [string, number][] = [];
  const errors: string[] = [];
  const lastTwo = new Map<string, { prev: number | null; last: number; ymd: string }>();
  for (const [symbol, s] of scrips) {
    try {
      const rows = await fp.historical(s, "1d", from, to);
      const closes: { ymd: string; c: number }[] = [];
      for (const [ts, o, h, l, c, v] of rows) {
        const ymd = ts.slice(0, 10);
        if (!(o > 0 && h > 0 && l > 0 && c > 0 && h >= l)) continue;
        closes.push({ ymd, c });
        if (symbol === VIX) vixHist.push([ymd, c]);
        else candles.push({ symbol, tf: "1D", t: dayT(ymd), o, h, l, c, v: Number.isFinite(v) && v >= 0 ? v : 0 });
      }
      const last = closes[closes.length - 1];
      if (last) lastTwo.set(symbol, { prev: closes.length > 1 ? (closes[closes.length - 2] as { c: number }).c : null, last: last.c, ymd: last.ymd });
    } catch (e) {
      errors.push(`${symbol}: ${e instanceof Error ? e.message : "failed"}`);
    }
    await new Promise((r) => setTimeout(r, 250)); // be polite: sequential with a small gap
  }
  return { candles, vixHist, lastTwo, errors };
}

export function vixSnapshot(hist: [string, number][], asOf: string): SnapshotRow {
  const sorted = [...new Map(hist).entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-260);
  const json: VixHistorySnapshot = { label: "India VIX", history: sorted, asOf };
  return { key: "ctx:IN", json, asOf, source: "5paisa" };
}

/* ---------------- live state from ticks ---------------- */

export class IndiaBook {
  bySymbol = new Map<string, FpScrip>();
  byToken = new Map<number, string>();
  quotes = new Map<string, QuoteRow>();
  bars = new Map<string, CandleRow>();
  private intradayBars = new Map<string, CandleRow>();
  private dirtyIntraday = new Set<string>();
  private volumeBaseline = new Map<string, { day: string; bucket: number; total: number }>();
  private lastMarketTickMs = new Map<string, number>();
  lastTickMs = new Map<string, number>();
  dirty = new Set<string>();
  vixHist: [string, number][] = [];

  setScrips(m: Map<string, FpScrip>): void {
    this.bySymbol = m;
    this.byToken = new Map([...m.entries()].map(([sym, s]) => [s.code, sym]));
  }

  apply(t: FpTick, nowMs: number): void {
    const sym = t.Token !== undefined ? this.byToken.get(t.Token) : undefined;
    if (!sym) return;
    const last = Number(t.LastRate);
    if (!Number.isFinite(last) || last <= 0) return;
    const tickMs = parseNetDate(t.TickDt);
    if (tickMs === null || tickMs > nowMs || nowMs - tickMs > MAX_LIVE_QUOTE_AGE_MS) return;
    if (tickMs < (this.lastMarketTickMs.get(sym) ?? 0)) return;
    this.lastMarketTickMs.set(sym, tickMs);
    const previousClose = Number(t.PClose);
    const pc = Number.isFinite(previousClose) && previousClose > 0 ? previousClose : null;
    const pos = (x: unknown) => {
      const value = Number(x);
      return Number.isFinite(value) && value > 0 ? value : null;
    };
    const nonNegative = (x: unknown) => {
      const value = Number(x);
      return Number.isFinite(value) && value >= 0 ? value : null;
    };
    const volume = nonNegative(t.TotalQty);
    const q: QuoteRow = {
      symbol: sym,
      price: last,
      prevClose: pc,
      changePct: pc ? roundTo(((last - pc) / pc) * 100, 3) : Number.isFinite(t.ChgPcnt) ? roundTo(Number(t.ChgPcnt), 3) : null,
      dayOpen: pos(t.OpenRate),
      dayHigh: pos(t.High),
      dayLow: pos(t.Low),
      volume: volume || null,
      bid: pos(t.BidRate),
      ask: pos(t.OffRate),
      bidSize: nonNegative(t.BidQty),
      askSize: nonNegative(t.OffQty),
      asOf: new Date(tickMs).toISOString(),
      source: "5paisa",
    };
    this.quotes.set(sym, q);
    this.lastTickMs.set(sym, nowMs);
    this.dirty.add(sym);
    if (sym === VIX) return;
    const day = istYmd(tickMs);
    const bucket = Math.floor(tickMs / 900_000) * 900;
    const baseline = this.volumeBaseline.get(sym);
    const barVolume = volume !== null && baseline?.day === day && baseline.bucket === bucket && volume >= baseline.total
      ? volume - baseline.total
      : 0;
    if (volume !== null) this.volumeBaseline.set(sym, { day, bucket, total: volume });
    const key = `${sym}|${bucket}`;
    const previous = this.intradayBars.get(key);
    this.intradayBars.set(key, previous
      ? { ...previous, h: Math.max(previous.h, last), l: Math.min(previous.l, last), c: last, v: previous.v + barVolume }
      : { symbol: sym, tf: "15m", t: bucket, o: last, h: last, l: last, c: last, v: barVolume });
    this.dirtyIntraday.add(key);
    if (this.intradayBars.size > 5000) {
      const oldest = this.intradayBars.keys().next().value as string | undefined;
      if (oldest) {
        this.intradayBars.delete(oldest);
        this.dirtyIntraday.delete(oldest);
      }
    }
    // today's forming daily bar (the engine only evaluates completed bars; the lifecycle uses its
    // high/low so a stop or target touched intraday resolves even between pushes)
    const o = pos(t.OpenRate);
    const h = Math.max(pos(t.High) ?? last, last);
    const l = Math.min(pos(t.Low) ?? last, last);
    if (o) this.bars.set(sym, { symbol: sym, tf: "1D", t: dayT(istYmd(nowMs)), o, h: Math.max(h, o), l: Math.min(l, o), c: last, v: volume ?? 0 });
  }

  pendingIntradayCandles(): CandleRow[] {
    return [...this.dirtyIntraday].flatMap((key) => {
      const bar = this.intradayBars.get(key);
      return bar ? [bar] : [];
    });
  }

  acknowledgeIntradayCandles(sent: CandleRow[]): void {
    for (const bar of sent) {
      const key = `${bar.symbol}|${bar.t}`;
      if (this.intradayBars.get(key) === bar) this.dirtyIntraday.delete(key);
    }
  }

  /** Symbols without a websocket tick for `quietMs` (candidates for the REST fallback). */
  quiet(nowMs: number, quietMs: number): string[] {
    return [...this.bySymbol.keys()].filter((s) => nowMs - (this.lastTickMs.get(s) ?? 0) > quietMs);
  }

  takeQuotes(all: boolean, nowIso: string): QuoteRow[] {
    const syms = all ? [...this.quotes.keys()] : [...this.dirty];
    this.dirty.clear();
    const nowMs = Date.parse(nowIso);
    return syms
      .map((s) => this.quotes.get(s))
      .filter((q): q is QuoteRow => {
        if (!q) return false;
        const ageMs = nowMs - Date.parse(q.asOf);
        return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= MAX_LIVE_QUOTE_AGE_MS;
      });
  }
}

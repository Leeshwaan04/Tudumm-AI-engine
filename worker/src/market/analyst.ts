// Analyst-published calls. An analyst scores the same five layers as the engine, sets the levels, and
// the call then runs through the SAME lifecycle, outbox and hash-chained ledger as an engine call.
// Validation is pure; publishAnalystCall only needs a MarketDb (unit-tested on node:sqlite).
import type { Candle, Direction, LayerId } from "../engine/types";
import { AGREE, LAYER_IDS } from "../engine/types";
import { roundTo } from "../engine/util";
import type { InstrumentDef } from "./types";
import type { MarketDb, SqlStmt } from "./store";
import { parseJson, readCandlesStmt, stmt } from "./store";
import type { Pending, SignalRow } from "./service";
import { eventStmt, insertSignalStmt, queueLedger, readHead, sigId } from "./service";

export const ANALYST_STRATEGY = "analyst_research";
/** Same bar the engine has to clear: at least this many layers scoring >= AGREE for the call. */
export const MIN_AGREE = 3;
export const MAX_BARS = 60;

export interface AnalystCall {
  symbol: string;
  direction: Direction;
  entryLow: number;
  entryHigh: number;
  stop: number;
  target1: number;
  target2: number;
  /** 50..90: conviction score, shown to users as "confidence". */
  confidence: number;
  expiryBars: number;
  pendingBars: number;
  /** score: -100..100, positive = supports the call; null = layer not used (note says why). */
  layers: Record<LayerId, { score: number | null; note: string }>;
  thesis: string;
  invalidation: string;
  disclosure: string;
}

export interface AnalystRef {
  id: string;
  name: string;
  regNo: string | null;
}

export class CallError extends Error {
  code: string;
  field: string | null;
  status: number;
  constructor(code: string, message: string, field: string | null = null, status = 400) {
    super(message);
    this.code = code;
    this.field = field;
    this.status = status;
  }
}

const bad = (field: string, message: string) => new CallError("invalid_input", message, field);

/** Round to the instrument's precision and check that the levels describe a coherent trade at `price`. */
export function checkLevels<T extends Pick<AnalystCall, "direction" | "entryLow" | "entryHigh" | "stop" | "target1" | "target2">>(c: T, decimals: number, price: number): T {
  const o = { ...c };
  for (const k of ["entryLow", "entryHigh", "stop", "target1", "target2"] as const) o[k] = roundTo(c[k], decimals);
  const long = o.direction === "LONG";
  if (o.entryLow > o.entryHigh) throw bad("entryLow", "must not be above the top of the entry zone");
  if (long ? o.stop >= o.entryLow : o.stop <= o.entryHigh) throw bad("stop", `must be ${long ? "below" : "above"} the entry zone for a ${o.direction}`);
  if (long ? o.target1 <= o.entryHigh : o.target1 >= o.entryLow) throw bad("target1", `must be ${long ? "above" : "below"} the entry zone for a ${o.direction}`);
  if (long ? o.target2 <= o.target1 : o.target2 >= o.target1) throw bad("target2", `must be ${long ? "above" : "below"} target 1 for a ${o.direction}`);
  if (long ? price <= o.stop : price >= o.stop) throw bad("stop", `is already hit: the last price is ${price}`);
  if (long ? price >= o.target1 : price <= o.target1) throw bad("target1", `is already reached: the last price is ${price}`);
  return o;
}

export function agreeing(layers: AnalystCall["layers"]): number {
  return LAYER_IDS.filter((l) => (layers[l].score ?? -100) >= AGREE).length;
}

const H4 = 14400;
const DAY = 86400;

export interface BarAnchor {
  issuedBarT: number;
  formingT: number | null;
  formingHigh: number | null;
  formingLow: number | null;
}

/**
 * Where the lifecycle starts counting. The engine issues right after a bar completes; an analyst can
 * publish at any moment, when the current bar already has a high and low from BEFORE the call. Those
 * must never fill the entry or hit a stop/target, so the range printed so far becomes the lifecycle's
 * watermark. If that range isn't known, the current bar is skipped and only live prices count today.
 */
export function anchorBar(i: InstrumentDef, bars: readonly Candle[], quote: { price: number; dayHigh: number | null; dayLow: number | null; asOf: string }, nowSec: number): BarAnchor {
  const intraday = i.tf === "4H";
  const size = intraday ? H4 : DAY;
  const cur = Math.floor(nowSec / size) * size;
  const skip: BarAnchor = { issuedBarT: cur, formingT: null, formingHigh: null, formingLow: null };
  const stored = bars.find((b) => b.t === cur);
  const over = !intraday && nowSec >= cur + i.closeOffsetSec;
  if (over) return skip; // today's session is finished: its bar is history even if it arrives later
  // Nothing printed yet today: the whole bar comes after the call. (NSE opens 03:45 UTC, US 13:30 UTC at
  // the earliest; ECB reference rates are one fix per day, final by closeOffsetSec.)
  const opens = i.market === "IN" ? 13_500 : i.ohlc ? 48_600 : i.closeOffsetSec;
  if (!intraday && !stored && nowSec < cur + opens) return { ...skip, issuedBarT: cur - size };
  let hi = stored?.h ?? null;
  let lo = stored?.l ?? null;
  const sameDay = quote.asOf.slice(0, 10) === new Date(nowSec * 1000).toISOString().slice(0, 10);
  if (!intraday && sameDay && quote.dayHigh !== null && quote.dayLow !== null) {
    hi = Math.max(hi ?? quote.dayHigh, quote.dayHigh);
    lo = Math.min(lo ?? quote.dayLow, quote.dayLow);
  }
  if (hi === null || lo === null) return skip;
  return { issuedBarT: cur - size, formingT: cur, formingHigh: Math.max(hi, quote.price), formingLow: Math.min(lo, quote.price) };
}

export interface PublishInput {
  def: InstrumentDef;
  call: AnalystCall;
  analyst: AnalystRef;
  now: Date;
  requireApproval: boolean;
  /** Freshly fetched bars (crypto); otherwise the stored ones are used. */
  bars?: Candle[];
  /** Extra writes committed in the same batch (draft removal, audit row). */
  extra?: (signalId: string) => SqlStmt[];
}

export async function publishAnalystCall(db: MarketDb, input: PublishInput): Promise<{ id: string; status: "active" | "pending"; held: boolean }> {
  const { def: i, analyst, now } = input;
  const nowIso = now.toISOString();
  const nowSec = Math.floor(now.getTime() / 1000);
  const [q, open, inst, strat, state, stored] = await db.read([
    stmt(`SELECT price, day_high, day_low, as_of, source FROM quotes WHERE symbol = ?`, i.symbol),
    stmt(`SELECT id, analyst_name FROM live_signals WHERE symbol = ? AND status IN ('pending', 'active', 't1_hit')`, i.symbol),
    stmt(`SELECT enabled FROM instruments WHERE symbol = ?`, i.symbol),
    stmt(`SELECT enabled FROM strategies WHERE strategy = ? AND market = ?`, ANALYST_STRATEGY, i.market),
    stmt(`SELECT view FROM engine_state WHERE symbol = ?`, i.symbol),
    readCandlesStmt([i.symbol], i.tf, 3),
  ]);
  if (inst?.[0] && Number(inst[0].enabled) === 0) throw new CallError("instrument_disabled", `${i.symbol} is switched off.`, "symbol", 409);
  if (strat?.[0] && Number(strat[0].enabled) === 0) throw new CallError("publishing_paused", `Analyst calls are paused for ${i.market} by the owner.`, "symbol", 409);
  if (open?.[0]) throw openCallError(i.symbol, open[0].analyst_name === null ? "the engine" : String(open[0].analyst_name));
  const qr = q?.[0];
  const price = qr ? Number(qr.price) : 0;
  if (!qr || !(price > 0)) throw new CallError("no_price", `There's no price for ${i.symbol} yet, so the call can't be tracked.`, "symbol", 409);
  if (nowSec - Date.parse(String(qr.as_of)) / 1000 > i.staleAfterSec) throw new CallError("stale_price", `The last ${i.symbol} price is from ${String(qr.as_of)}. Publish once the feed is fresh.`, "symbol", 409);

  const decimals = price < 1 ? Math.max(i.decimals, 4) : i.decimals;
  const c = checkLevels(input.call, decimals, price);
  if (agreeing(c.layers) < MIN_AGREE) throw new CallError("insufficient_agreement", `At least ${MIN_AGREE} layers must score +${AGREE} or more for the call; ${agreeing(c.layers)} do.`, "layers");

  const num = (x: unknown) => (x === null || x === undefined ? null : Number(x));
  const bars = input.bars ?? (stored ?? []).map((r) => ({ t: Number(r.t), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), v: Number(r.v) }));
  const anchor = anchorBar(i, bars, { price, dayHigh: num(qr.day_high), dayLow: num(qr.day_low), asOf: String(qr.as_of) }, nowSec);
  const mid = (c.entryLow + c.entryHigh) / 2;
  const rr = (t: number) => roundTo(Math.abs(t - mid) / Math.abs(mid - c.stop), 2);
  const status = price >= c.entryLow && price <= c.entryHigh ? "active" : "pending";
  const held = input.requireApproval;
  const pick = (f: (l: LayerId) => unknown, keep: (l: LayerId) => boolean = () => true) => JSON.stringify(Object.fromEntries(LAYER_IDS.filter(keep).map((l) => [l, f(l)])));
  const row: SignalRow = {
    id: sigId(i.symbol, now),
    symbol: i.symbol,
    market: i.market,
    status,
    held: held ? 1 : 0,
    hold_reason: held ? "approval_required" : null,
    published: held ? 0 : 1,
    direction: c.direction,
    style: i.style,
    timeframe: i.tf,
    tf_sec: i.tfSec,
    strategy: ANALYST_STRATEGY,
    strategy_label: "Analyst research",
    regime: parseJson<{ regime?: string } | null>(state?.[0]?.view, null)?.regime ?? "unknown",
    confidence: c.confidence / 100,
    entry_low: c.entryLow,
    entry_high: c.entryHigh,
    stop: c.stop,
    stop_current: c.stop,
    target1: c.target1,
    target2: c.target2,
    rr1: rr(c.target1),
    rr2: rr(c.target2),
    decimals,
    layers: pick((l) => c.layers[l].score),
    layer_notes: pick((l) => c.layers[l].note, (l) => c.layers[l].score === null),
    layer_detail: pick((l) => c.layers[l].note),
    thesis: c.thesis,
    invalidation: c.invalidation,
    issued_at: nowIso,
    issued_bar_t: anchor.issuedBarT,
    expiry_bars: c.expiryBars,
    pending_bars: c.pendingBars,
    bars_elapsed: 0,
    checked_through_t: null,
    forming_t: anchor.formingT,
    forming_hi: anchor.formingHigh,
    forming_lo: anchor.formingLow,
    activated_at: status === "active" ? nowIso : null,
    t1_at: null,
    closed_at: null,
    closed_bar_t: null,
    outcome: null,
    exit_price: null,
    r: null,
    source: String(qr.source),
    freshness: i.freshness,
    updated_at: nowIso,
    analyst_id: analyst.id,
    analyst_name: analyst.name,
    analyst_reg_no: analyst.regNo,
    disclosure: c.disclosure,
  };
  const detail = { status, entryLow: c.entryLow, entryHigh: c.entryHigh, stop: c.stop, target1: c.target1, target2: c.target2, confidence: row.confidence, strategy: ANALYST_STRATEGY, engine: "analyst", analyst: analyst.name };

  // The cron or live feed may append to the ledger between our head read and our write. The chain
  // trigger then aborts the whole batch, so nothing is half-written and we retry on the new head.
  for (let attempt = 0; ; attempt++) {
    const p: Pending = { stmts: [], events: [], ledger: [], head: await readHead(db) };
    p.stmts.push(insertSignalStmt(row, `analyst:${analyst.id}`));
    const ev = { signalId: row.id, symbol: i.symbol, market: i.market, direction: c.direction, at: nowIso };
    if (held) p.stmts.push(eventStmt({ ...ev, type: "held", detail: { ...detail, reason: "approval_required" } }));
    else {
      await queueLedger(p, row, "issue", nowIso);
      p.stmts.push(eventStmt({ ...ev, type: "issued", detail }));
    }
    try {
      await db.write([...p.stmts, ...(input.extra?.(row.id) ?? [])]);
      return { id: row.id, status, held };
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (/live_signals\.symbol/.test(m)) throw openCallError(i.symbol, null);
      if (/live_signals\.id/.test(m)) throw new CallError("too_soon", `A ${i.symbol} call was already issued this minute. Try again in a minute.`, null, 409);
      if (attempt < 3 && /ledger_chain_mismatch|live_ledger\./.test(m)) continue;
      throw e;
    }
  }
}

function openCallError(symbol: string, by: string | null): CallError {
  return new CallError("open_call_exists", `${symbol} already has an open call${by ? ` from ${by}` : ""}. Only one call per instrument can be open; it has to close first.`, "symbol", 409);
}

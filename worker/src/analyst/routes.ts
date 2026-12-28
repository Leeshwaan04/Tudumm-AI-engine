// Research analyst desk API (/api/analyst/*). Its own cookie and session table: an analyst can read
// market data and manage their own drafts and calls, and nothing else (no users, flags or engine).
import { audit } from "../lib/audit";
import { hashSecret } from "../lib/crypto";
import { all, first, newId, nowIso, run } from "../lib/db";
import { json } from "../lib/edge";
import { ANALYST_COOKIE, clearHostCookie, HttpError, readJsonObject, userAgent } from "../lib/http";
import { hit } from "../lib/ratelimit";
import { analystCookie, createAnalystSession } from "../lib/session";
import * as v from "../lib/validate";
import type { Ctx, RouteDef } from "../api/context";
import { param, requireAnalyst } from "../api/context";
import { AGREE, LAYER_IDS, type Candle, type LayerId } from "../engine/types";
import { fetchKlines } from "../data/binance";
import { fetchBybitKlines } from "../data/bybit";
import { ANALYST_STRATEGY, CallError, MAX_BARS, MIN_AGREE, publishAnalystCall, type AnalystCall } from "../market/analyst";
import { BY_SYMBOL } from "../market/instruments";
import { dispatchOutbox } from "../market/outbox";
import { invalidateSignalRow, loadSignal, readFlag, type SignalRow } from "../market/service";
import { d1Db, parseJson, stmt } from "../market/store";
import type { InstrumentDef } from "../market/types";
import { buildUniverse, publicSignal } from "../market/universe";

/* ---------------- session ---------------- */

async function login(c: Ctx): Promise<Response> {
  const body = await readJsonObject(c.req, 2048);
  const ipH = await c.ipHash();
  const ip = ipH.slice(0, 12);
  const rl = await hit(c.env, `analyst_login:ip:${ipH}`, 5, 900);
  if (!rl.ok) throw new HttpError(429, "rate_limited", { retryAfter: rl.retryAfter }, { "retry-after": String(Math.max(1, rl.retryAfter)) });
  const key = typeof body.key === "string" ? body.key.trim() : "";
  const row = /^[A-Za-z0-9_-]{43}$/.test(key)
    ? await first<{ id: string }>(c.env, "SELECT id FROM analysts WHERE key_hash = ? AND status = 'active'", await hashSecret(c.env, "analyst_key", key))
    : null;
  if (!row) {
    await audit(c.env, "anonymous", "analyst.login.failure", "analyst_session", null, { ip });
    throw new HttpError(401, "invalid_credentials", { message: "That access key isn't valid. Ask the owner for a new one." });
  }
  const s = await createAnalystSession(c.env, row.id, ipH, userAgent(c.req));
  await audit(c.env, `analyst:${row.id.slice(0, 8)}`, "analyst.login.success", "analyst_session", s.id, { ip });
  c.cookies.push(analystCookie(s.token));
  return json({ ok: true, expiresAt: s.expiresAt });
}

async function logout(c: Ctx): Promise<Response> {
  const a = requireAnalyst(c);
  await run(c.env, "UPDATE analyst_sessions SET revoked_at = ? WHERE id = ?", nowIso(), a.sessionId);
  c.cookies.push(clearHostCookie(ANALYST_COOKIE, "Strict"));
  return json({ ok: true });
}

async function me(c: Ctx): Promise<Response> {
  const a = requireAnalyst(c);
  const approval = await readFlag(d1Db(c.env.DB), "require_signal_approval", false);
  return json({ ok: true, name: a.name, regNo: a.regNo, expiresAt: a.expiresAt, approvalRequired: approval, rules: { minAgree: MIN_AGREE, agreeScore: AGREE, maxBars: MAX_BARS } });
}

/* ---------------- desk ---------------- */

/** Every instrument with its price, any open call, and the engine's latest reading of each layer. */
async function desk(c: Ctx): Promise<Response> {
  const a = requireAnalyst(c);
  const db = d1Db(c.env.DB);
  const [u, [states, open, strat]] = await Promise.all([
    buildUniverse(db),
    db.read([
      stmt(`SELECT symbol, evaluated_at, view FROM engine_state`),
      stmt(`SELECT id, symbol, status, held, direction, analyst_id, analyst_name FROM live_signals WHERE status IN ('pending', 'active', 't1_hit')`),
      stmt(`SELECT market, enabled FROM strategies WHERE strategy = ?`, ANALYST_STRATEGY),
    ]),
  ]);
  const st = new Map((states ?? []).map((r) => [String(r.symbol), r]));
  const op = new Map((open ?? []).map((r) => [String(r.symbol), r]));
  const paused = new Set((strat ?? []).filter((r) => Number(r.enabled) === 0).map((r) => String(r.market)));
  return json({
    items: u.instruments.map((i) => {
      const def = BY_SYMBOL.get(i.symbol) as InstrumentDef;
      const s = st.get(i.symbol);
      const view = parseJson<{ candidate?: string | null; regime?: string; layers?: unknown; layerDetail?: unknown; thesis?: string } | null>(s?.view, null);
      const o = op.get(i.symbol);
      return {
        symbol: i.symbol,
        name: i.name,
        market: i.market,
        currency: i.currency,
        decimals: i.decimals,
        price: i.price,
        changePct: i.changePct,
        asOf: i.asOf,
        stale: i.stale,
        freshness: i.freshness,
        timeframe: def.tf,
        style: def.style,
        expiryBars: def.expiryBars,
        pendingBars: def.pendingBars,
        paused: paused.has(i.market),
        openCall: o
          ? { id: String(o.id), status: String(o.status), held: Number(o.held) === 1, direction: String(o.direction), by: o.analyst_id === null ? "engine" : String(o.analyst_name), mine: o.analyst_id === a.id }
          : null,
        engine: view ? { evaluatedAt: String(s?.evaluated_at), candidate: view.candidate ?? null, regime: view.regime ?? null, layers: view.layers ?? {}, layerDetail: view.layerDetail ?? {}, thesis: view.thesis ?? "" } : null,
      };
    }),
  });
}

async function calls(c: Ctx): Promise<Response> {
  const a = requireAnalyst(c);
  const [rows, drafts] = await Promise.all([
    all<SignalRow & { close_reason: string | null }>(c.env, "SELECT * FROM live_signals WHERE analyst_id = ? ORDER BY issued_at DESC LIMIT 100", a.id),
    all<{ id: string; symbol: string; payload: string; updated_at: string }>(c.env, "SELECT id, symbol, payload, updated_at FROM analyst_drafts WHERE analyst_id = ? ORDER BY updated_at DESC LIMIT 100", a.id),
  ]);
  const now = Date.now();
  return json({
    calls: rows.map((r) => ({ ...publicSignal(r, now), held: r.held === 1, published: r.published === 1, decimals: r.decimals, outcome: r.outcome, exitPrice: r.exit_price, r: r.r, closedAt: r.closed_at, closeReason: r.close_reason })),
    drafts: drafts.map((d) => ({ id: d.id, symbol: d.symbol, updatedAt: d.updated_at, form: parseJson<Record<string, unknown>>(d.payload, {}) })),
  });
}

/* ---------------- drafts ---------------- */

const FORM_KEYS = ["direction", "entryLow", "entryHigh", "stop", "target1", "target2", "confidence", "expiryBars", "pendingBars", "layers", "thesis", "invalidation", "holdsPosition", "disclosure"] as const;

async function saveDraft(c: Ctx): Promise<Response> {
  const a = requireAnalyst(c);
  const body = await readJsonObject(c.req);
  const symbol = instrument(body.symbol).symbol;
  const payload = JSON.stringify(Object.fromEntries(FORM_KEYS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]])));
  const now = nowIso();
  if (c.params.id !== undefined) {
    const res = await run(c.env, "UPDATE analyst_drafts SET symbol = ?, payload = ?, updated_at = ? WHERE id = ? AND analyst_id = ?", symbol, payload, now, v.uuid(c.params.id), a.id);
    if (!res.meta.changes) throw new HttpError(404, "not_found");
    return json({ ok: true, id: c.params.id, updatedAt: now });
  }
  const n = await first<{ n: number }>(c.env, "SELECT COUNT(*) AS n FROM analyst_drafts WHERE analyst_id = ?", a.id);
  if ((n?.n ?? 0) >= 100) throw new HttpError(409, "too_many_drafts", { message: "You have 100 drafts. Delete some first." });
  const id = newId();
  await run(c.env, "INSERT INTO analyst_drafts (id, analyst_id, symbol, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", id, a.id, symbol, payload, now, now);
  return json({ ok: true, id, updatedAt: now }, {}, 201);
}

async function deleteDraft(c: Ctx): Promise<Response> {
  const a = requireAnalyst(c);
  const res = await run(c.env, "DELETE FROM analyst_drafts WHERE id = ? AND analyst_id = ?", v.uuid(param(c, "id")), a.id);
  if (!res.meta.changes) throw new HttpError(404, "not_found");
  return json({ ok: true });
}

/* ---------------- publish / close ---------------- */

function instrument(x: unknown): InstrumentDef {
  const def = BY_SYMBOL.get(v.symbol(x));
  if (!def) throw v.invalid("symbol", "isn't an instrument Tudumm covers");
  return def;
}

function parseCall(body: Record<string, unknown>, def: InstrumentDef): AnalystCall {
  const px = (k: string) => v.num(body[k], k, { gt: 0, max: 1e9 });
  const raw = (body.layers && typeof body.layers === "object" ? body.layers : {}) as Record<string, unknown>;
  const layers = {} as AnalystCall["layers"];
  for (const l of LAYER_IDS) {
    const x = (raw[l] && typeof raw[l] === "object" ? raw[l] : {}) as Record<string, unknown>;
    const score = x.score === null || x.score === undefined ? null : v.num(x.score, `layers.${l}`, { min: -100, max: 100, integer: true });
    layers[l as LayerId] = { score, note: v.str(x.note ?? "", `layers.${l}.note`, { min: score === null ? 3 : 10, max: 600 }) };
  }
  const holds = v.bool(body.holdsPosition, "holdsPosition");
  const more = holds ? v.str(body.disclosure ?? "", "disclosure", { min: 5, max: 400 }) : v.optStr(body.disclosure, "disclosure", { max: 400 });
  return {
    symbol: def.symbol,
    direction: v.oneOf(body.direction, "direction", ["LONG", "SHORT"] as const),
    entryLow: px("entryLow"),
    entryHigh: px("entryHigh"),
    stop: px("stop"),
    target1: px("target1"),
    target2: px("target2"),
    confidence: v.num(body.confidence, "confidence", { min: 50, max: 90, integer: true }),
    expiryBars: v.num(body.expiryBars, "expiryBars", { min: 1, max: MAX_BARS, integer: true }),
    pendingBars: v.num(body.pendingBars, "pendingBars", { min: 1, max: MAX_BARS, integer: true }),
    layers,
    thesis: v.str(body.thesis, "thesis", { min: 40, max: 2000, multiline: true }),
    invalidation: v.str(body.invalidation, "invalidation", { min: 10, max: 500 }),
    disclosure: `${holds ? "The analyst holds a position in this instrument." : "The analyst reports no position in this instrument."}${more ? ` ${more}` : ""}`,
  };
}

/** Crypto bars come straight from the venue so the forming bar's range is current. */
async function freshBars(def: InstrumentDef): Promise<Candle[] | undefined> {
  if (def.source !== "binance") return undefined;
  try {
    return await fetchKlines(def.dataSymbol, "4h", 3);
  } catch {
    try {
      return await fetchBybitKlines(def.dataSymbol, "4H", 3);
    } catch {
      return undefined; // stored bars
    }
  }
}

async function publish(c: Ctx): Promise<Response> {
  const a = requireAnalyst(c);
  const body = await readJsonObject(c.req);
  const def = instrument(body.symbol);
  const call = parseCall(body, def);
  const draftId = body.draftId === undefined || body.draftId === null ? null : v.uuid(body.draftId, "draftId");
  const db = d1Db(c.env.DB);
  const [requireApproval, bars] = await Promise.all([readFlag(db, "require_signal_approval", false), freshBars(def)]);
  let out: Awaited<ReturnType<typeof publishAnalystCall>>;
  try {
    out = await publishAnalystCall(db, {
      def,
      call,
      analyst: { id: a.id, name: a.name, regNo: a.regNo },
      now: new Date(),
      requireApproval,
      bars,
      extra: (id) => [
        ...(draftId ? [stmt("DELETE FROM analyst_drafts WHERE id = ? AND analyst_id = ?", draftId, a.id)] : []),
        stmt(
          "INSERT INTO audit_log (id, actor, action, target_type, target_id, detail, created_at) VALUES (?, ?, 'analyst.publish', 'signal', ?, ?, ?)",
          newId(),
          a.actor,
          id,
          JSON.stringify({ analyst: a.name, symbol: def.symbol, direction: call.direction, held: requireApproval }),
          nowIso(),
        ),
      ],
    });
  } catch (e) {
    if (e instanceof CallError) throw new HttpError(e.status, e.code, { message: e.message, ...(e.field ? { field: e.field } : {}) });
    throw e;
  }
  c.exec.waitUntil(dispatchOutbox(c.env, db));
  return json({ ok: true, ...out }, {}, 201);
}

async function close(c: Ctx): Promise<Response> {
  const a = requireAnalyst(c);
  const id = v.signalId(param(c, "id"), "id");
  const body = await readJsonObject(c.req, 4096);
  const reason = v.str(body.reason, "reason", { min: 3, max: 250 });
  const db = d1Db(c.env.DB);
  const row = await loadSignal(db, id);
  if (!row || row.analyst_id !== a.id) throw new HttpError(404, "not_found");
  const r = await invalidateSignalRow(db, id, a.name, reason, new Date());
  if (!r.ok) throw new HttpError(409, r.error ?? "close_failed", { message: r.error === "already_closed" ? "This call has already closed." : "The call couldn't be closed." });
  await audit(c.env, a.actor, "analyst.close", "signal", id, { reason });
  c.exec.waitUntil(dispatchOutbox(c.env, db));
  return json({ ok: true });
}

export const analystRoutes: RouteDef[] = [
  { method: "POST", path: "/api/analyst/login", auth: "none", noWriteLimit: true, handler: login },
  { method: "POST", path: "/api/analyst/logout", auth: "analyst", handler: logout },
  { method: "GET", path: "/api/analyst/me", auth: "analyst", handler: me },
  { method: "GET", path: "/api/analyst/desk", auth: "analyst", handler: desk },
  { method: "GET", path: "/api/analyst/calls", auth: "analyst", handler: calls },
  { method: "POST", path: "/api/analyst/drafts", auth: "analyst", handler: saveDraft },
  { method: "PUT", path: "/api/analyst/drafts/:id", auth: "analyst", handler: saveDraft },
  { method: "DELETE", path: "/api/analyst/drafts/:id", auth: "analyst", handler: deleteDraft },
  { method: "POST", path: "/api/analyst/publish", auth: "analyst", handler: publish },
  { method: "POST", path: "/api/analyst/signals/:id/close", auth: "analyst", handler: close },
];

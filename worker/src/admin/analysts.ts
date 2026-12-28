// Admin: research analysts (create, edit, rotate key, disable). The access key is 256-bit random,
// returned once and stored only as a hash; rotating or disabling also ends every open session.
import { auditStmt } from "../lib/audit";
import { hashSecret, randomToken } from "../lib/crypto";
import { all, first, newId, nowIso } from "../lib/db";
import { json } from "../lib/edge";
import { HttpError, readJsonObject } from "../lib/http";
import * as v from "../lib/validate";
import type { Ctx, RouteDef } from "../api/context";
import { param, requireAdmin } from "../api/context";

interface AnalystRow {
  id: string;
  name: string;
  reg_no: string | null;
  status: string;
  key_created_at: string;
  created_at: string;
  last_login_at: string | null;
}

const COLS = "id, name, reg_no, status, key_created_at, created_at, last_login_at";
const nameOf = (x: unknown) => v.str(x, "name", { min: 2, max: 80 });
const regOf = (x: unknown) => v.optStr(x, "regNo", { min: 3, max: 40, pattern: /^[A-Za-z0-9 /._-]+$/ }) ?? null;

async function load(c: Ctx): Promise<AnalystRow> {
  const row = await first<AnalystRow>(c.env, `SELECT ${COLS} FROM analysts WHERE id = ?`, v.uuid(param(c, "id")));
  if (!row) throw new HttpError(404, "not_found");
  return row;
}

const endSessions = (c: Ctx, id: string) => c.env.DB.prepare("UPDATE analyst_sessions SET revoked_at = ? WHERE analyst_id = ? AND revoked_at IS NULL").bind(nowIso(), id);

async function list(c: Ctx): Promise<Response> {
  requireAdmin(c);
  const rows = await all<AnalystRow & { calls: number; open: number; closed: number; wins: number; total_r: number | null }>(
    c.env,
    `SELECT ${COLS.split(", ").map((x) => `a.${x}`).join(", ")}, COUNT(s.id) AS calls,
            COALESCE(SUM(s.status <> 'closed'), 0) AS open, COALESCE(SUM(s.status = 'closed'), 0) AS closed,
            COALESCE(SUM(s.status = 'closed' AND s.r > 0), 0) AS wins, SUM(CASE WHEN s.status = 'closed' THEN s.r END) AS total_r
     FROM analysts a LEFT JOIN live_signals s ON s.analyst_id = a.id AND s.published = 1
     GROUP BY a.id ORDER BY a.created_at LIMIT 200`,
  );
  return json({
    items: rows.map((r) => ({
      id: r.id,
      name: r.name,
      regNo: r.reg_no,
      status: r.status,
      keyCreatedAt: r.key_created_at,
      createdAt: r.created_at,
      lastLoginAt: r.last_login_at,
      calls: r.calls,
      open: r.open,
      closed: r.closed,
      wins: r.wins,
      totalR: r.total_r === null ? null : Math.round(r.total_r * 100) / 100,
    })),
  });
}

async function create(c: Ctx): Promise<Response> {
  const a = requireAdmin(c);
  const body = await readJsonObject(c.req, 4096);
  const name = nameOf(body.name);
  const regNo = regOf(body.regNo);
  const id = newId();
  const key = randomToken();
  const now = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO analysts (id, name, reg_no, status, key_hash, key_created_at, created_at) VALUES (?, ?, ?, 'active', ?, ?, ?)").bind(id, name, regNo, await hashSecret(c.env, "analyst_key", key), now, now),
    auditStmt(c.env, a.actor, "analyst.create", "analyst", id, { name, regNo }),
  ]);
  return json({ ok: true, id, key }, {}, 201);
}

async function update(c: Ctx): Promise<Response> {
  const a = requireAdmin(c);
  const row = await load(c);
  const body = await readJsonObject(c.req, 4096);
  const name = body.name === undefined ? row.name : nameOf(body.name);
  const regNo = body.regNo === undefined ? row.reg_no : regOf(body.regNo);
  const status = body.status === undefined ? row.status : v.oneOf(body.status, "status", ["active", "disabled"] as const);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE analysts SET name = ?, reg_no = ?, status = ? WHERE id = ?").bind(name, regNo, status, row.id),
    ...(status === "disabled" ? [endSessions(c, row.id)] : []),
    auditStmt(c.env, a.actor, "analyst.update", "analyst", row.id, { name, regNo, status, previous: { name: row.name, regNo: row.reg_no, status: row.status } }),
  ]);
  return json({ ok: true });
}

async function rotateKey(c: Ctx): Promise<Response> {
  const a = requireAdmin(c);
  const row = await load(c);
  await readJsonObject(c.req, 1024);
  const key = randomToken();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE analysts SET key_hash = ?, key_created_at = ? WHERE id = ?").bind(await hashSecret(c.env, "analyst_key", key), nowIso(), row.id),
    endSessions(c, row.id),
    auditStmt(c.env, a.actor, "analyst.key_rotate", "analyst", row.id),
  ]);
  return json({ ok: true, key });
}

export const adminAnalystRoutes: RouteDef[] = [
  { method: "GET", path: "/api/admin/analysts", auth: "admin", handler: list },
  { method: "POST", path: "/api/admin/analysts", auth: "admin", handler: create },
  { method: "PATCH", path: "/api/admin/analysts/:id", auth: "admin", handler: update },
  { method: "POST", path: "/api/admin/analysts/:id/key", auth: "admin", handler: rotateKey },
];

// Analyst-published calls: level checks, bar anchoring, ledger, lifecycle. Run: npm run test:analyst
import "../../runner/lib/register.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

const { MemDb } = await import("../../runner/lib/memdb.ts");
const { publishAnalystCall, checkLevels, anchorBar, CallError } = await import("../src/market/analyst.ts");
const { runCycle, holdSignal, invalidateSignalRow } = await import("../src/market/service.ts");
const { verifyChain } = await import("../src/engine/ledger.ts");
const { buildUniverse, ledgerOut } = await import("../src/market/universe.ts");
const { BY_SYMBOL } = await import("../src/market/instruments.ts");
const { upsertCandles, upsertQuotes, stmt } = await import("../src/market/store.ts");
type AnalystCall = import("../src/market/analyst.ts").AnalystCall;
type InstrumentDef = import("../src/market/types.ts").InstrumentDef;

const REL = BY_SYMBOL.get("RELIANCE") as InstrumentDef;
const DAY0 = Date.UTC(2026, 10, 18) / 1000; // a Wednesday
const at = (h: number, m = 0) => new Date((DAY0 + h * 3600 + m * 60) * 1000);
const analyst = { id: "a1", name: "Asha Rao", regNo: "INH000000001" };
const layer = (score: number | null) => ({ score, note: score === null ? "Not used for this call" : "Evidence for this layer" });
const call = (o: Partial<AnalystCall> = {}): AnalystCall => ({
  symbol: "RELIANCE", direction: "LONG", entryLow: 1000, entryHigh: 1010, stop: 980, target1: 1040, target2: 1060, confidence: 65, expiryBars: 20, pendingBars: 5,
  layers: { price: layer(60), flow: layer(30), derivatives: layer(20), fundamentals: layer(null), context: layer(-10) },
  thesis: "Base breakout with rising delivery volumes and long build-up in futures.", invalidation: "Daily close below 980", disclosure: "The analyst reports no position in this instrument.", ...o,
});
const quote = (price: number, when: Date, dayHigh: number, dayLow: number) =>
  upsertQuotes([{ symbol: "RELIANCE", price, prevClose: 1000, changePct: 0, dayHigh, dayLow, asOf: when.toISOString(), source: "5paisa" }], when.toISOString());

async function setup(price = 1005, when = at(6)) {
  const db = new MemDb(["0002_market.sql", "0004_lifecycle_forming.sql", "0005_analyst.sql"]);
  // the session already ranged from 970 to 1045 before the call: through both the stop and T1
  await db.write(quote(price, when, 1045, 970));
  return db;
}
const pub = (db: InstanceType<typeof MemDb>, o: Partial<AnalystCall> = {}, now = at(6), requireApproval = false) => publishAnalystCall(db, { def: REL, call: call(o), analyst, now, requireApproval });
const sig = async (db: InstanceType<typeof MemDb>) => (await db.read([stmt("SELECT * FROM live_signals")]))[0]![0]!;
const code = (c: string, field?: string) => (e: unknown) => e instanceof CallError && e.code === c && (!field || e.field === field);

test("levels must be coherent for the direction and not already hit", () => {
  assert.throws(() => checkLevels(call({ stop: 1001 }), 2, 1005), code("invalid_input", "stop"));
  assert.throws(() => checkLevels(call({ target1: 1009 }), 2, 1005), code("invalid_input", "target1"));
  assert.throws(() => checkLevels(call({ target2: 1040 }), 2, 1005), code("invalid_input", "target2"));
  assert.throws(() => checkLevels(call(), 2, 979), code("invalid_input", "stop"));
  assert.throws(() => checkLevels(call(), 2, 1040), code("invalid_input", "target1"));
  const short = { direction: "SHORT" as const, stop: 1030, target1: 970, target2: 950 };
  assert.equal(checkLevels(call(short), 2, 1005).stop, 1030);
  assert.throws(() => checkLevels(call({ ...short, stop: 990 }), 2, 1005), code("invalid_input", "stop"));
});

test("publishing writes an attributed call and a valid ledger entry", async () => {
  const db = await setup();
  const r = await pub(db);
  assert.equal(r.status, "active");
  const [led] = await db.read([stmt("SELECT * FROM live_ledger ORDER BY seq")]);
  assert.equal(led!.length, 1);
  assert.equal((await verifyChain(led!.map(ledgerOut) as never)).ok, true);
  const s = (await buildUniverse(db, at(6).getTime())).instruments.find((x) => x.symbol === "RELIANCE")!.signal as Record<string, unknown>;
  assert.equal(s.id, r.id);
  assert.equal(s.engine, "analyst");
  assert.equal((s.analyst as { name: string }).name, "Asha Rao");
  assert.deepEqual(s.layerNotes, { fundamentals: "Not used for this call" });
});

test("prices printed before the call never fill, stop or hit a target on it", async () => {
  const db = await setup();
  await pub(db);
  const bar = (h: number, l: number, c: number) => upsertCandles([{ symbol: "RELIANCE", tf: "1D", t: DAY0, o: 1000, h, l, c, v: 1 }]);
  await db.write([...bar(1045, 970, 1006), ...quote(1006, at(6, 5), 1045, 970)]);
  await runCycle(db, { now: at(6, 5), runBy: "ingest", evaluate: [] });
  assert.equal((await sig(db)).status, "active", "the pre-call range is ignored");
  await db.write([...bar(1045, 970, 1041), ...quote(1041, at(7), 1045, 970)]);
  await runCycle(db, { now: at(7), runBy: "ingest", evaluate: [] });
  assert.equal((await sig(db)).status, "t1_hit", "a live price at T1 after the call counts");
  await db.write([...bar(1061, 970, 1058), ...quote(1058, at(8), 1061, 970)]);
  await runCycle(db, { now: at(8), runBy: "ingest", evaluate: [] });
  const s = await sig(db);
  assert.equal(s.outcome, "target", "a new high after the call counts");
  const [led] = await db.read([stmt("SELECT * FROM live_ledger ORDER BY seq")]);
  assert.deepEqual(led!.map((e) => e.type), ["issue", "close"]);
  assert.equal((await verifyChain(led!.map(ledgerOut) as never)).ok, true);
});

test("bar anchor: before the open, mid-session without a range, and after the close", () => {
  const q = { price: 1005, dayHigh: null, dayLow: null, asOf: at(0).toISOString() };
  assert.equal(anchorBar(REL, [], q, DAY0 + 2 * 3600).issuedBarT, DAY0 - 86400, "pre-open: today's bar counts in full");
  assert.equal(anchorBar(REL, [], q, DAY0 + 6 * 3600).issuedBarT, DAY0, "unknown range: today's bar is skipped");
  assert.equal(anchorBar(REL, [], { ...q, dayHigh: 1045, dayLow: 970 }, DAY0 + 12 * 3600).issuedBarT, DAY0, "after the close: today's bar is history");
});

test("guards: agreement, stale price, open call, kill switch", async () => {
  await assert.rejects(pub(await setup(), { layers: { ...call().layers, derivatives: layer(10) } }), code("insufficient_agreement"));
  await assert.rejects(pub(await setup(), {}, new Date(at(6).getTime() + 30 * 86400_000)), code("stale_price"));
  const db = await setup();
  await pub(db);
  await assert.rejects(pub(db, {}, at(6, 2)), code("open_call_exists"));
  const off = await setup();
  await off.write([stmt("UPDATE strategies SET enabled = 0 WHERE strategy = 'analyst_research' AND market = 'IN'")]);
  await assert.rejects(pub(off), code("publishing_paused"));
});

test("a ledger race is retried on the new head and leaves one intact chain", async () => {
  const db = await setup();
  const write = db.write.bind(db);
  let raced = false;
  db.write = async (s) => {
    if (!raced) {
      raced = true;
      await write(upsertQuotes([{ symbol: "TCS", price: 1005, prevClose: 1000, changePct: 0, asOf: at(6).toISOString(), source: "5paisa" }], at(6).toISOString()));
      await publishAnalystCall(db, { def: BY_SYMBOL.get("TCS") as InstrumentDef, call: call({ symbol: "TCS" }), analyst, now: at(6), requireApproval: false });
    }
    return write(s);
  };
  await pub(db);
  const [led] = await db.read([stmt("SELECT * FROM live_ledger ORDER BY seq")]);
  assert.deepEqual(led!.map((e) => e.symbol), ["TCS", "RELIANCE"]);
  assert.equal((await verifyChain(led!.map(ledgerOut) as never)).ok, true);
});

test("approval: held calls stay off the ledger until released; closing is recorded", async () => {
  const db = await setup();
  const r = await pub(db, {}, at(6), true);
  assert.equal(r.held, true);
  const count = async () => (await db.read([stmt("SELECT type FROM live_ledger ORDER BY seq")]))[0]!.map((x) => x.type);
  assert.deepEqual(await count(), []);
  await holdSignal(db, r.id, false, "admin", "ok", at(6, 1));
  assert.deepEqual(await count(), ["issue"]);
  await invalidateSignalRow(db, r.id, analyst.name, "Thesis broken", at(6, 2));
  assert.deepEqual(await count(), ["issue", "close"]);
  assert.equal((await sig(db)).outcome, "invalidated");
});

test("the engine still issues and runs without the analyst migration", async () => {
  const db = new MemDb();
  await runCycle(db, { now: at(6), runBy: "cron", evaluate: ["RELIANCE"] });
  assert.equal((await db.read([stmt("SELECT COUNT(*) AS n FROM engine_state")]))[0]![0]!.n, 1);
});

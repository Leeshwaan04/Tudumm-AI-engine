// Unit tests for the live feed's pure parts: TOTP (RFC 6238 vectors), scrip-master parsing and
// resolution, tick -> quote/bar, 5paisa date parsing, websocket host routing. Run: npm run test:live
import "../lib/register.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { base32Decode, totp } from "./totp.ts";
import { IndiaBook, dayT, istYmd, latestCached, loadScripCatalog, loadScrips, parseScripMaster, resolveScrips, vixSnapshot } from "./india.ts";
import { mkdtempSync, writeFileSync as wf } from "node:fs";
import { tmpdir } from "node:os";
import { join as pj } from "node:path";
const { IndiaDerivativesBook, selectNseIndexDerivatives } = await import("./derivatives.ts");
import { feedUrlFor, parseFeedMessage, parseNetDate } from "./fivepaisa.ts";

// RFC 6238 appendix B, SHA-1 seed "12345678901234567890" (base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ); 6-digit = last 6 of the 8-digit values
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
test("totp: RFC 6238 SHA-1 vectors (6 digits)", () => {
  assert.equal(totp(SEED, 59_000), "287082");
  assert.equal(totp(SEED, 1111111109_000), "081804");
  assert.equal(totp(SEED, 1111111111_000), "050471");
  assert.equal(totp(SEED, 1234567890_000), "005924");
  assert.equal(totp(SEED, 2000000000_000), "279037");
  assert.equal(totp(SEED, 20000000000_000), "353130");
});

test("totp: base32 tolerates spaces/lowercase/padding and rejects garbage", () => {
  assert.deepEqual(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq"), Buffer.from("12345678901234567890"));
  assert.deepEqual(base32Decode("MZXW6==="), Buffer.from("foo"));
  assert.throws(() => base32Decode("not-base32!"), /base32/);
  assert.throws(() => base32Decode("   "), /empty/);
});

const CSV = [
  "Exch,ExchType,ScripCode,Name,Expiry,ScripType,StrikeRate,FullName,TickSize,LotSize,QtyLimit,Multiplier,SymbolRoot,BOCOAllowed,ISIN,ScripData,Series",
  'N,C,2885,RELIANCE,1980-01-01 00:00:00,XX,0,"RELIANCE INDUSTRIES, LTD",0.05,1,0,1,RELIANCE,Y,INE002A01018,RELIANCE_EQ,EQ',
  "N,C,1333,HDFCBANK,1980-01-01 00:00:00,XX,0,HDFC BANK LTD,0.05,1,0,1,HDFCBANK,Y,INE040A01034,HDFCBANK_EQ,EQ",
  "N,C,11536,TCS,1980-01-01 00:00:00,XX,0,TATA CONSULTANCY,0.05,1,0,1,TCS,Y,INE467B01029,TCS_EQ,EQ",
  "N,C,1594,INFY,1980-01-01 00:00:00,XX,0,INFOSYS,0.05,1,0,1,INFY,Y,INE009A01021,INFY_EQ,EQ",
  "N,C,4963,ICICIBANK,1980-01-01 00:00:00,XX,0,ICICI BANK,0.05,1,0,1,ICICIBANK,Y,INE090A01021,ICICIBANK_EQ,EQ",
  "N,C,3045,SBIN,1980-01-01 00:00:00,XX,0,STATE BANK,0.05,1,0,1,SBIN,Y,INE062A01020,SBIN_EQ,EQ",
  "N,C,99999,SBIN,1980-01-01 00:00:00,XX,0,STATE BANK BE,0.05,1,0,1,SBIN,Y,INE062A01020,SBIN_BE,BE",
  "N,C,999920000,NIFTY,1980-01-01 00:00:00,EQ,0,NIFTY 50,0.05,1,0,1,NIFTY,N,,NIFTY,",
  "N,C,999920005,BANKNIFTY,1980-01-01 00:00:00,EQ,0,NIFTY BANK,0.05,1,0,1,BANKNIFTY,N,,BANKNIFTY,",
  "N,C,999920019,INDIAVIX,1980-01-01 00:00:00,EQ,0,INDIA VIX,0.05,1,0,1,INDIAVIX,N,,INDIAVIX,",
  "N,D,35001,NIFTY,2026-11-26 00:00:00,XX,0,NIFTY 26 Nov 2026,0.05,75,0,1,NIFTY,N,,NIFTY_20261126,",
  "N,D,35002,NIFTY,2026-11-26 00:00:00,CE,22000,NIFTY 26 Nov 2026 CE 22000,0.05,75,1800,1,NIFTY,N,,NIFTY_20261126_CE_22000,",
].join("\r\n");

test("scrip master: parses cash and F&O metadata and resolves the India universe + VIX", () => {
  const rows = parseScripMaster(CSV);
  assert.equal(rows.length, 12);
  assert.equal(rows[0]?.names.includes("RELIANCE INDUSTRIES, LTD"), true);
  assert.equal(rows[0]?.isin, "INE002A01018");
  assert.equal(rows[0]?.tickSize, 0.05);
  assert.equal(rows[0]?.lotSize, 1);
  const future = rows.find((r) => r.code === 35001);
  assert.equal(future?.expiry, "2026-11-26 00:00:00");
  assert.equal(future?.scripData, "NIFTY_20261126");
  assert.equal(future?.lotSize, 75);
  const option = rows.find((r) => r.code === 35002);
  assert.equal(option?.scripType, "CE");
  assert.equal(option?.strikeRate, 22000);
  assert.equal(option?.qtyLimit, 1800);
  assert.equal(option?.scripData, "NIFTY_20261126_CE_22000");
  const { map, notes } = resolveScrips(rows, {});
  assert.deepEqual(Object.fromEntries([...map].map(([k, v]) => [k, v.code])), {
    NIFTY: 999920000, BANKNIFTY: 999920005, RELIANCE: 2885, HDFCBANK: 1333, TCS: 11536, INFY: 1594, ICICIBANK: 4963, SBIN: 3045, INDIAVIX: 999920019,
  });
  assert.ok(notes.every((n) => !n.includes("NOT FOUND")));
  // F&O rows (ExchType D) must never be picked for the cash index
  assert.notEqual(map.get("NIFTY")?.code, 35001);
});

test("scrip master: overrides win; unknown index falls back with a visible note; missing VIX is reported", () => {
  const rows = parseScripMaster(CSV.split("\r\n").filter((l) => !/NIFTY|INDIAVIX/.test(l) || l.startsWith("Exch")).join("\n"));
  const { map, notes } = resolveScrips(rows, { RELIANCE: 42 });
  assert.equal(map.get("RELIANCE")?.code, 42);
  assert.equal(map.get("NIFTY")?.code, 999920000);
  assert.ok(notes.some((n) => n.startsWith("NIFTY=999920000 (fallback")));
  assert.ok(notes.some((n) => n.startsWith("INDIAVIX: NOT FOUND")));
  assert.throws(() => parseScripMaster("foo,bar\n1,2"), /unexpected header/);
});

test("scrip catalog: loads multiple 5paisa segments, deduplicates requests, and reports cache fallback", async () => {
  const root = mkdtempSync(pj(tmpdir(), "tudumm-catalog-"));
  const lines = CSV.split(/\r?\n/);
  const header = lines[0] as string;
  const cashCsv = [header, ...lines.slice(1).filter((line) => line.startsWith("N,C,"))].join("\n");
  const foCsv = [header, ...lines.slice(1).filter((line) => line.startsWith("N,D,"))].join("\n");
  const calls: string[] = [];
  const first = await loadScripCatalog(
    { scripMasterCsv: async (segment) => {
      calls.push(segment);
      return segment === "nse_eq" ? cashCsv : foCsv;
    } },
    root,
    ["nse_eq", "nse_fo", "nse_fo"],
    Date.UTC(2026, 10, 11, 18, 40),
  );
  assert.deepEqual(calls, ["nse_eq", "nse_fo"]);
  assert.equal(first.rows.length, 12);
  assert.deepEqual(first.segments.map((s) => [s.name, s.rowCount, s.usedCache]), [["nse_eq", 10, false], ["nse_fo", 2, false]]);

  const cached = await loadScripCatalog(
    { scripMasterCsv: async () => { throw new Error("offline"); } },
    root,
    ["nse_eq"],
    Date.UTC(2026, 10, 12, 18, 40),
  );
  assert.equal(cached.segments[0]?.asOfDate, "2026-11-12");
  assert.equal(cached.segments[0]?.usedCache, true);
  assert.equal(cached.rows.length, 10);
});

test("NSE index derivatives: selects nearest expiries and publishes fresh 5paisa option/future prices", () => {
  const now = Date.UTC(2026, 10, 13, 5, 0);
  const contracts = selectNseIndexDerivatives(parseScripMaster(CSV), now, new Map([["NIFTY", 22050]]));
  assert.deepEqual(contracts.map((c) => [c.kind, c.expiry, c.scrip.code]), [
    ["option", "2026-11-26", 35002],
    ["future", "2026-11-26", 35001],
  ]);
  const invalidBook = new IndiaDerivativesBook(contracts);
  invalidBook.apply([{ Token: 35002, LastRate: 150, TickDt: "/Date(-62135596800000)/" }], now);
  assert.equal(invalidBook.takeSnapshots(new Map(), now).length, 0);

  const book = new IndiaDerivativesBook(contracts);
  const tickDt = `/Date(${now})/`;
  book.apply([
    { Token: 35002, LastRate: 150, TotalQty: 1234, TickDt: tickDt },
    { Token: 35001, LastRate: 22100, BidRate: 22099, OffRate: 22101, TotalQty: 456, TickDt: tickDt },
  ], now);
  const snapshots = book.takeSnapshots(new Map([["NIFTY", {
    symbol: "NIFTY", price: 22050, prevClose: 22000, changePct: 0.227,
    asOf: new Date(now).toISOString(), source: "5paisa",
  }]]), now);
  assert.equal(snapshots.length, 1);
  const chain = snapshots[0]?.json as {
    pcr: number | null;
    maxPain: number | null;
    oiAvailable: boolean;
    quoteCoverage: { selected: number; listed: number; live: number; oldestQuoteAgeSec: number };
    futuresMarket: { price: number; bid: number | null; ask: number | null } | null;
    rows: { callLTP: number | null }[];
  };
  assert.equal(chain.oiAvailable, false);
  assert.equal(chain.pcr, null);
  assert.equal(chain.maxPain, null);
  assert.deepEqual(chain.quoteCoverage, { selected: 1, listed: 1, live: 1, oldestQuoteAgeSec: 0 });
  assert.deepEqual(chain.futuresMarket && [chain.futuresMarket.price, chain.futuresMarket.bid, chain.futuresMarket.ask], [22100, 22099, 22101]);
  assert.equal(chain.rows[0]?.callLTP, 150);

  const spotsAt = (time: number) => new Map([["NIFTY", {
    symbol: "NIFTY", price: 22050, prevClose: 22000, changePct: 0.227,
    asOf: new Date(time).toISOString(), source: "5paisa" as const,
  }]]);
  book.applyOpenInterest([{ Token: 35002, OpenInterest: 100 }], now + 1000);
  book.apply([{ Token: 35002, LastRate: 151, TickDt: `/Date(${now + 1000})/` }], now + 1000);
  const withOi = book.takeSnapshots(spotsAt(now + 1000), now + 1000)[0]?.json as typeof chain;
  assert.equal(withOi.oiAvailable, true);

  const afterOiStales = now + 61_001;
  book.apply([{ Token: 35002, LastRate: 152, TickDt: `/Date(${afterOiStales})/` }], afterOiStales);
  const staleOi = book.takeSnapshots(spotsAt(afterOiStales), afterOiStales)[0]?.json as typeof chain;
  assert.equal(staleOi.oiAvailable, false);
  assert.equal(staleOi.pcr, null);
});

test("NSE index derivatives: bounds near-ATM subscriptions and withholds partial-expiry OI analytics", () => {
  const now = Date.UTC(2026, 10, 13, 5, 0);
  const generated = Array.from({ length: 120 }, (_, i) => {
    const strike = 18025 + i * 50;
    return (["CE", "PE"] as const).map((type, side) =>
      `N,D,${40000 + i * 2 + side},NIFTY,2026-11-26 00:00:00,${type},${strike},NIFTY 26 Nov 2026 ${type} ${strike},0.05,75,0,1,NIFTY,N,,NIFTY_20261126_${type}_${strike},`
    );
  }).flat();
  const rows = parseScripMaster(`${CSV}\r\n${generated.join("\r\n")}`);
  const contracts = selectNseIndexDerivatives(rows, now, new Map([["NIFTY", 22000]]));
  const options = contracts.filter((c) => c.kind === "option");
  assert.equal(options.length, 99);
  assert.equal(options[0]?.listedOptionCount, 241);
  assert.ok(contracts.length < 500);
  assert.ok(options.every((c) => Math.abs((c.strike ?? 0) - 22000) <= 1250));

  const book = new IndiaDerivativesBook(contracts);
  const nowIso = new Date(now).toISOString();
  book.apply([{ Token: options[0]!.scrip.code, LastRate: 150, TickDt: `/Date(${now})/` }], now);
  book.applyOpenInterest(options.map((c) => ({ Token: c.scrip.code, OpenInterest: 100 })), now);
  const snapshot = book.takeSnapshots(new Map([["NIFTY", {
    symbol: "NIFTY", price: 22000, prevClose: 21900, changePct: 0.456,
    asOf: nowIso, source: "5paisa" as const,
  }]]), now)[0]?.json as {
    pcr: number | null;
    maxPain: number | null;
    callWall: number | null;
    putWall: number | null;
    oiAvailable: boolean;
    quoteCoverage: { selected: number; listed: number; live: number; oldestQuoteAgeSec: number };
  };
  assert.equal(snapshot.oiAvailable, true);
  assert.deepEqual(snapshot.quoteCoverage, { selected: 99, listed: 241, live: 1, oldestQuoteAgeSec: 0 });
  assert.equal(snapshot.pcr, null);
  assert.equal(snapshot.maxPain, null);
  assert.equal(snapshot.callWall, null);
  assert.equal(snapshot.putWall, null);
});

test("5paisa feed: parses quote and OI packets independently and rejects malformed rows", () => {
  const parsed = parseFeedMessage(JSON.stringify([
    { Exch: "N", ExchType: "D", Token: 35002, LastRate: 150, TotalQty: 1234, TickDt: "/Date(1794546000000)/" },
    { Exch: "N", ExchType: "D", Token: 35002, OpenInterest: 9876, DayHiOI: 10000, DayLoOI: 9000 },
    { Token: "invalid", LastRate: 1, OpenInterest: 1 },
    { Token: 35003, LastRate: "not-a-number", OpenInterest: null },
  ]));
  assert.deepEqual(parsed.ticks, [{
    Exch: "N", ExchType: "D", Token: 35002, LastRate: 150, LastQty: undefined, TotalQty: 1234,
    High: undefined, Low: undefined, OpenRate: undefined, PClose: undefined, AvgRate: undefined,
    BidQty: undefined, BidRate: undefined, OffQty: undefined, OffRate: undefined, ChgPcnt: undefined,
    TickDt: "/Date(1794546000000)/",
  }]);
  assert.deepEqual(parsed.openInterest, [{ Token: 35002, OpenInterest: 9876, DayHiOI: 10000, DayLoOI: 9000 }]);
  assert.throws(() => parseFeedMessage("not json"), SyntaxError);
});

test("ticks: quote fields, forming daily bar, VIX has no bar, unknown tokens ignored", () => {
  const book = new IndiaBook();
  book.setScrips(new Map([["SBIN", { exch: "N", exchType: "C", code: 3045 }], ["INDIAVIX", { exch: "N", exchType: "C", code: 999920019 }]]));
  const now = Date.UTC(2026, 10, 11, 6, 0, 0); // 11:30 IST
  book.apply({ Token: 3045, LastRate: 812.5, PClose: 800, OpenRate: 805, High: 815, Low: 801, TotalQty: 123456, BidRate: 812.45, OffRate: 812.55, BidQty: 10, OffQty: 20, TickDt: `/Date(${now - 1000}+0530)/` }, now);
  book.apply({ Token: 999920019, LastRate: 13.2, PClose: 13.0, OpenRate: 13.1, High: 13.4, Low: 12.9, TickDt: `/Date(${now})/` }, now);
  book.apply({ Token: 1, LastRate: 1 }, now);
  book.apply({ Token: 3045, LastRate: 0 }, now); // ignored: no price
  const q = book.quotes.get("SBIN");
  assert.equal(q?.price, 812.5);
  assert.equal(q?.changePct, 1.563);
  assert.equal(q?.source, "5paisa");
  assert.equal(q?.asOf, new Date(now - 1000).toISOString());
  assert.deepEqual(book.bars.get("SBIN"), { symbol: "SBIN", tf: "1D", t: dayT("2026-11-11"), o: 805, h: 815, l: 801, c: 812.5, v: 123456 });
  assert.equal(book.bars.has("INDIAVIX"), false);
  assert.equal(book.quotes.size, 2);
  assert.deepEqual(book.takeQuotes(false, new Date(now).toISOString()).map((x) => x.symbol).sort(), ["INDIAVIX", "SBIN"]);
  assert.equal(book.takeQuotes(false, new Date(now).toISOString()).length, 0, "dirty set clears after a push");
  const heartbeat = book.takeQuotes(true, new Date(now + 60_000).toISOString());
  assert.equal(heartbeat.find((q) => q.symbol === "SBIN")?.asOf, new Date(now - 1000).toISOString(), "heartbeat preserves the provider timestamp");
  assert.equal(book.takeQuotes(true, new Date(now + 121_000).toISOString()).length, 0, "stale quotes are omitted from heartbeats");
  assert.deepEqual(book.quiet(now + 30_000, 20_000).sort(), ["INDIAVIX", "SBIN"]);
});

test("ticks: aggregates 5paisa ticks into retry-safe 15-minute cash candles with delta volume", () => {
  const book = new IndiaBook();
  book.setScrips(new Map([["SBIN", { exch: "N", exchType: "C", code: 3045 }]]));
  const open = Date.UTC(2026, 10, 13, 3, 45);
  const tick = (offset: number, price: number, volume: number) => {
    const at = open + offset;
    book.apply({ Token: 3045, LastRate: price, OpenRate: 800, TotalQty: volume, TickDt: `/Date(${at})/` }, at);
  };
  tick(1_000, 800, 100);
  tick(60_000, 802, 150);
  const first = book.pendingIntradayCandles();
  assert.deepEqual(first, [{ symbol: "SBIN", tf: "15m", t: open / 1000, o: 800, h: 802, l: 800, c: 802, v: 50 }]);
  tick(90_000, 803, 175);
  book.acknowledgeIntradayCandles(first);
  assert.equal(book.pendingIntradayCandles()[0]?.c, 803, "an older in-flight candle must not acknowledge a newer tick");
  book.acknowledgeIntradayCandles(book.pendingIntradayCandles());
  assert.equal(book.pendingIntradayCandles().length, 0);

  tick(15 * 60_000 + 1_000, 804, 225);
  const next = book.pendingIntradayCandles()[0];
  assert.deepEqual(next, { symbol: "SBIN", tf: "15m", t: open / 1000 + 900, o: 804, h: 804, l: 804, c: 804, v: 0 });
  const nextDay = open + 86_400_000;
  book.apply({ Token: 3045, LastRate: 805, OpenRate: 805, TotalQty: 20, TickDt: `/Date(${nextDay})/` }, nextDay);
  assert.equal(book.pendingIntradayCandles().find((bar) => bar.t === Math.floor(nextDay / 900_000) * 900)?.v, 0, "cumulative volume resets daily");
});

test("ticks: stale, missing, zero-time, and non-finite price values cannot refresh live quotes", () => {
  const book = new IndiaBook();
  book.setScrips(new Map([["SBIN", { exch: "N", exchType: "C", code: 3045 }]]));
  const now = Date.UTC(2026, 10, 11, 6, 0, 0);
  book.apply({ Token: 3045, LastRate: 800, PClose: 790, OpenRate: 795, High: 801, Low: 794, TickDt: `/Date(${now - 600_000}+0530)/` }, now);
  book.apply({ Token: 3045, LastRate: 801, TickDt: "/Date(-62135596800000)/" }, now);
  book.apply({ Token: 3045, LastRate: 802 }, now);
  book.apply({ Token: 3045, LastRate: 803, TickDt: "/Date(0)/" }, now);
  book.apply({ Token: 3045, LastRate: Infinity, TickDt: `/Date(${now})/` }, now);
  assert.equal(book.quotes.has("SBIN"), false);
  book.apply({ Token: 3045, LastRate: 804, TickDt: `/Date(${now - 1000})/` }, now);
  assert.equal(book.quotes.get("SBIN")?.asOf, new Date(now - 1000).toISOString());
});

test("dates, IST and feed host routing", () => {
  assert.equal(parseNetDate("/Date(1706956047000+0530)/"), 1706956047000);
  assert.equal(parseNetDate("/Date(-62135596800000)/"), null);
  assert.equal(parseNetDate(undefined), null);
  assert.equal(istYmd(Date.UTC(2026, 10, 10, 19, 0)), "2026-11-11"); // 00:30 IST next day
  assert.equal(dayT("2026-11-11"), Date.UTC(2026, 10, 11) / 1000);
  const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
  assert.match(feedUrlFor(jwt({ RedirectServer: "A" })), /^wss:\/\/aopenfeed\./);
  assert.match(feedUrlFor(jwt({ RedirectServer: "B" })), /^wss:\/\/bopenfeed\./);
  assert.match(feedUrlFor(jwt({ RedirectServer: "C" })), /^wss:\/\/openfeed\./);
  assert.match(feedUrlFor("garbage"), /^wss:\/\/openfeed\./);
});

test("VIX snapshot: dedupes by date (later wins), sorted, capped at 260", () => {
  const hist: [string, number][] = [];
  for (let k = 0; k < 300; k++) hist.push([new Date(Date.UTC(2025, 0, 1) + k * 86400000).toISOString().slice(0, 10), 10 + k / 100]);
  hist.push(["2025-01-01", 99]);
  const s = vixSnapshot(hist, "2026-11-11T00:00:00.000Z");
  const h = (s.json as { history: [string, number][] }).history;
  assert.equal(h.length, 260);
  assert.equal(s.key, "ctx:IN");
  assert.equal(s.source, "5paisa");
  assert.ok(h.every((x, i) => i === 0 || (h[i - 1] as [string, number])[0] < x[0]));
});

test("scrip master: a failed download falls back to the newest cached copy (5paisa rebuilds it around midnight)", async () => {
  const root = mkdtempSync(pj(tmpdir(), "tudumm-sm-"));
  const dir = pj(root, "5paisa");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  wf(pj(dir, "scrips-nse_eq-2026-11-09.csv"), "old");
  wf(pj(dir, "scrips-nse_eq-2026-11-11.csv"), CSV);
  wf(pj(dir, "scrips-all-2026-11-12.csv"), "other segment");
  assert.equal(latestCached(dir, "nse_eq")?.ymd, "2026-11-11");
  assert.equal(latestCached(pj(root, "missing"), "nse_eq"), null);
  const fp = { scripMasterCsv: async () => { throw new Error("scrip master nse_eq: HTTP 404"); } } as any;
  const r = await loadScrips(fp, root, {}, Date.UTC(2026, 10, 11, 18, 40)); // 00:10 IST on the 12th
  assert.equal(r.map.get("RELIANCE")?.code, 2885);
  assert.equal(r.map.size, 9);
  assert.match(r.notes[0] ?? "", /isn't available yet .*2026-11-11/);
  // with no cache at all the error surfaces (the clock retries the login later)
  await assert.rejects(loadScrips(fp, mkdtempSync(pj(tmpdir(), "tudumm-sm-")), {}, Date.now()), /404/);
});

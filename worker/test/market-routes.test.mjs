import "../../runner/lib/register.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";

const { handleMarket } = await import("../src/market/routes.ts");
const { handleIngest } = await import("../src/market/ingest.ts");
const subtle = globalThis.crypto.subtle;
const originalTimingSafeEqual = subtle.timingSafeEqual;
subtle.timingSafeEqual = (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b));

function envFor(batch) {
  return {
    DB: {
      prepare(sql) {
        return {
          bind(...params) {
            return { sql, params };
          },
        };
      },
      async batch(statements) {
        return batch(statements);
      },
    },
  };
}

const ctx = { waitUntil() {} };

test("ledger head uses the indexed head sequence rather than a full-table count", async () => {
  let sql = "";
  const env = envFor(async (statements) => {
    sql = statements[0].sql;
    return [{ results: [{ seq: 42, hash: "head-hash", at: "2026-11-13T10:00:00.000Z" }] }];
  });
  const response = await handleMarket(new Request("https://api.test/api/v1/market/ledger/head"), env, ctx);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    count: 42,
    headSeq: 42,
    headHash: "head-hash",
    asOf: "2026-11-13T10:00:00.000Z",
  });
  assert.doesNotMatch(sql, /COUNT\s*\(/i);
});

test("D1 read quota exhaustion returns a retryable JSON response", async () => {
  const env = envFor(async () => {
    throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.");
  });
  const response = await handleMarket(new Request("https://api.test/api/v1/market/universe"), env, ctx);
  assert.equal(response.status, 503);
  assert.ok(Number(response.headers.get("Retry-After")) > 0);
  assert.match((await response.json()).detail, /read quota.*midnight UTC/i);
});

test("ingest returns a retryable JSON response when D1 writes fail", async () => {
  const env = envFor(async () => {
    throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.");
  });
  env.INGEST_TOKEN = "test-token";
  const request = new Request("https://api.test/api/internal/ingest", {
    method: "POST",
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: JSON.stringify({ job: "test-job", health: [{ source: "5paisa", ok: true, error: null }] }),
  });
  const response = await handleIngest(request, env, ctx);
  assert.equal(response.status, 503);
  assert.ok(Number(response.headers.get("Retry-After")) > 0);
  assert.equal((await response.json()).error, "market_unavailable");
});

test("Indian 15-minute candles serve stored 5paisa bars without daily-price fallback", async () => {
  const env = envFor(async (statements) => statements.map(({ sql }) => {
    if (sql.includes("SELECT symbol, t, o, h, l, c, v FROM")) {
      return { results: [{ symbol: "SBIN", t: 1_794_540_600, o: 800, h: 805, l: 799, c: 804, v: 250 }] };
    }
    return { results: [{ source: "5paisa", as_of: "2026-11-13T04:00:00.000Z" }] };
  }));
  const response = await handleMarket(new Request("https://api.test/api/v1/market/candles?symbol=SBIN&tf=15m&limit=400"), env, ctx);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.source, "5paisa");
  assert.equal(payload.tf, "15m");
  assert.equal(payload.bars.length, 1);
  assert.match(payload.note, /current bar is still forming/);
});

test("Indian 15-minute candles are unavailable rather than mislabeled when only EOD data exists", async () => {
  const env = envFor(async (statements) => statements.map(({ sql }) => sql.includes("SELECT symbol, t, o, h, l, c, v FROM")
    ? { results: [{ symbol: "SBIN", t: 1_794_540_600, o: 800, h: 805, l: 799, c: 804, v: 250 }] }
    : { results: [{ source: "nse-archives", as_of: "2026-11-12T10:30:00.000Z" }] }));
  const response = await handleMarket(new Request("https://api.test/api/v1/market/candles?symbol=SBIN&tf=15m"), env, ctx);
  const payload = await response.json();
  assert.equal(payload.source, "nse-archives");
  assert.deepEqual(payload.bars, []);
  assert.match(payload.note, /no alternate source is presented as intraday data/);
});

after(() => {
  if (originalTimingSafeEqual) subtle.timingSafeEqual = originalTimingSafeEqual;
  else delete subtle.timingSafeEqual;
});

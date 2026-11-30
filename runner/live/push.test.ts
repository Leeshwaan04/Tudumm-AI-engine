import "../lib/register.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ingest, IngestDeferred } from "./push.ts";

test("ingest honors Retry-After and avoids retrying an exhausted D1 endpoint", async () => {
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response('{"error":"market_unavailable"}', { status: 503, headers: { "Retry-After": "120" } });
  };
  try {
    const ingest = new Ingest("https://example.test/ingest", "token");
    await assert.rejects(ingest.send({ job: "test" }), IngestDeferred);
    await assert.rejects(ingest.send({ job: "test" }), IngestDeferred);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

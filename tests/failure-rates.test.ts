import { test } from "node:test";
import assert from "node:assert/strict";
import { COUNTED_ELSEWHERE, FAILURE_RATE_THRESHOLD, FAILURE_TYPES, failureRates, totalRequests } from "../lib/failure-rates.ts";

test("requests are API requests, page renders and MCP tool calls together", () => {
  assert.equal(totalRequests({ api: 27, pages: 20_917, mcp_tool_calls: 56 }), 21_000);
  assert.equal(totalRequests({ api: 0, pages: 0, mcp_tool_calls: 0 }), 0);
});

test("the threshold is 0.03% of requests", () => {
  assert.equal(FAILURE_RATE_THRESHOLD, 0.0003);
});

test("each failure type sums its own keys and ignores every other key", () => {
  const r = failureRates({ "error:db_timeout": 7, "error:503": 9, "error:metrics_flush_failed": 2, "search:total": 500 }, 10_000);
  const byType = Object.fromEntries(r.types.map((t) => [t.type, t]));
  assert.deepEqual(byType.db_timeout, { type: "db_timeout", keys: ["error:db_timeout"], count: 7, rate: 0.0007 });
  assert.equal(byType.db_connect.count, 0);
  assert.equal(r.types.reduce((s, t) => s + t.count, 0), 7);
});

test("a type is over the threshold only when its rate is strictly above it", () => {
  const r = failureRates({ "error:5xx": 3, "error:db_connect": 4, "error:embed_abort": 2 }, 10_000);
  assert.deepEqual(r.over_threshold, ["db_connect"]);
  assert.equal(r.threshold, FAILURE_RATE_THRESHOLD);
});

test("rates keep six decimals, enough to read against a threshold of 0.0003", () => {
  const r = failureRates({ "error:side_write_timeout": 1 }, 21_000);
  assert.equal(r.types.find((t) => t.type === "side_write_lost")?.rate, 0.000048);
});

test("with no requests every rate is zero and no type is over", () => {
  const r = failureRates({ "error:5xx": 5 }, 0);
  assert.ok(r.types.every((t) => t.rate === 0));
  assert.deepEqual(r.over_threshold, []);
});

test("every type is built from error: keys, and no key is counted in two types", () => {
  const keys = Object.values(FAILURE_TYPES).flat();
  assert.ok(keys.every((k) => k.startsWith("error:")));
  assert.equal(new Set(keys).size, keys.length);
});

test("a key counted elsewhere is in no type and names only real types", () => {
  const keys = Object.values(FAILURE_TYPES).flat();
  for (const [key, types] of Object.entries(COUNTED_ELSEWHERE)) {
    assert.ok(!keys.includes(key), key);
    assert.ok(types.length > 0, key);
    for (const t of types) assert.ok(Object.hasOwn(FAILURE_TYPES, t), `${key} -> ${t}`);
  }
});

test("the result lists the keys counted elsewhere, without counts", () => {
  const r = failureRates({ "error:503": 4 }, 100);
  assert.deepEqual(r.counted_elsewhere, [
    { key: "error:503", counted_as: ["db_timeout", "db_connect"] },
    { key: "error:metrics_flush_failed", counted_as: ["side_write_lost"] },
  ]);
});

test("the result survives a JSON round trip unchanged", () => {
  const r = failureRates({ "error:db_timeout": 1 }, 100);
  assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
});

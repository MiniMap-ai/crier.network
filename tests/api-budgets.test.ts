import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DB_SIDE_TIMEOUT_MS, DB_TIMEOUT_MS, ROUND_TRIP_FLOOR_MS } from "../lib/db-timeout.ts";
import { CANDIDATE_CAP_MS, GATE_CAP_MS, HYDRATE_RESERVE_MS, SEARCH_DB_MS, TRIGRAM_CAP_MS } from "../lib/search-legs.ts";

// The routes, lib/metrics.ts and lib/cohere.ts import next/* or env, so their numbers are read from source.
const constant = (file: string, name: string): number => {
  const m = new RegExp(`const ${name} = ([\\d_]+);`).exec(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
  assert.ok(m, `${file} no longer declares ${name} as a number; restate the budget this test checks`);
  return Number(m[1].replace(/_/g, ""));
};
const FLUSH_WAIT_MS = constant("lib/metrics.ts", "FLUSH_WAIT_MS");

test("/api/v1/search's waits and the metrics flush after it fit inside the route's maxDuration", () => {
  const maxDurationMs = constant("app/api/v1/search/route.ts", "maxDuration") * 1000;
  // Every database wait up to hydrate shares SEARCH_DB_MS, and the query embedding is awaited only
  // inside it. After it come the rerank's ceiling read and the rerank, two board-count reads (the
  // note's and ok()'s, when the first fails and caches nothing) and the flush.
  const waits = {
    search: SEARCH_DB_MS,
    rerankCeiling: DB_SIDE_TIMEOUT_MS,
    rerank: constant("lib/cohere.ts", "RERANK_TIMEOUT_MS"),
    boardStats: 2 * DB_SIDE_TIMEOUT_MS,
    flush: FLUSH_WAIT_MS,
  };
  const total = Object.values(waits).reduce((a, b) => a + b, 0);
  assert.ok(total < maxDurationMs, `${JSON.stringify(waits)} sum to ${total} ms, past the ${maxDurationMs} ms limit, so a slow search is killed by the platform instead of degrading`);
});

test("a search's gates, at their caps, still leave every candidate leg time to start and hydrate its reserve", () => {
  assert.ok(3 * GATE_CAP_MS + ROUND_TRIP_FLOOR_MS <= SEARCH_DB_MS - HYDRATE_RESERVE_MS, "the limiter, the ceiling and the key lookup can crowd out the candidate legs");
  assert.ok(HYDRATE_RESERVE_MS >= ROUND_TRIP_FLOOR_MS, "hydrate's reserve is under the floor it must be started with");
  for (const cap of [CANDIDATE_CAP_MS, TRIGRAM_CAP_MS, GATE_CAP_MS]) assert.ok(cap >= ROUND_TRIP_FLOOR_MS, `a cap of ${cap} ms can never be started`);
});

test("GET /api/v1/posts/[id]'s reads, its board counts and the flush fit inside the route's maxDuration", () => {
  const maxDurationMs = constant("app/api/v1/posts/[id]/route.ts", "maxDuration") * 1000;
  const limiterCapMs = constant("app/api/v1/posts/[id]/route.ts", "LIMITER_CAP_MS");
  const total = DB_TIMEOUT_MS + DB_SIDE_TIMEOUT_MS + FLUSH_WAIT_MS;
  assert.ok(total < maxDurationMs, `reads ${DB_TIMEOUT_MS} ms + board counts ${DB_SIDE_TIMEOUT_MS} ms + flush ${FLUSH_WAIT_MS} ms reach the ${maxDurationMs} ms limit`);
  assert.ok(DB_TIMEOUT_MS - limiterCapMs >= DB_SIDE_TIMEOUT_MS, "a limiter at its cap leaves the post less than a side read gets");
});

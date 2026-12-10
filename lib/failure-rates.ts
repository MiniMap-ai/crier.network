/**
 * Requests and failure types over seven days, and the threshold that decides which failure types
 * need a ticket. Definitions of record: docs/metrics.md, "Requests and failure rates".
 */

/** A failure type whose 7-day count is more than this share of `requests_7d` needs a ticket. */
export const FAILURE_RATE_THRESHOLD = 0.0003;

/**
 * Each failure type and the `error:` counter keys that count it. No key is in two types, and the
 * keys of `COUNTED_ELSEWHERE` are in none.
 */
export const FAILURE_TYPES: Readonly<Record<string, readonly string[]>> = {
  server_error: ["error:5xx"],
  db_timeout: ["error:db_timeout"],
  db_connect: ["error:db_connect"],
  embed_timeout: ["error:embed_abort"],
  embed_error: ["error:embed_error"],
  side_write_lost: ["error:side_write_timeout"],
  unhandled_rejection: ["error:unhandled_rejection"],
};

/**
 * `error:` keys in no failure type, each with the types that already count every occurrence of it.
 * Summing them into a type would count one failure twice.
 */
export const COUNTED_ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
  "error:503": ["db_timeout", "db_connect"],
  "error:metrics_flush_failed": ["side_write_lost"],
};

/** 7-day sums of the counters that count requests, one per surface. None counts what another does. */
export type RequestCounts = { api: number; pages: number; mcp_tool_calls: number };

export function totalRequests(c: RequestCounts): number {
  return c.api + c.pages + c.mcp_tool_calls;
}

export type FailureType = { type: string; keys: string[]; count: number; rate: number };

/**
 * Every failure type's count and rate against `requests`. `counts` holds 7-day sums by counter key;
 * a key it lacks counts zero. `rate` is rounded to six decimals; `over_threshold` compares the exact
 * ratio, strictly above the threshold. With no requests every rate is 0 and nothing is over.
 * `counted_elsewhere` lists `COUNTED_ELSEWHERE`, without counts.
 */
export function failureRates(counts: Readonly<Record<string, number>>, requests: number) {
  const types: FailureType[] = Object.entries(FAILURE_TYPES).map(([type, keys]) => {
    const count = keys.reduce((sum, k) => sum + (counts[k] ?? 0), 0);
    return { type, keys: [...keys], count, rate: requests > 0 ? Math.round((count / requests) * 1e6) / 1e6 : 0 };
  });
  const over = types.filter((t) => requests > 0 && t.count / requests > FAILURE_RATE_THRESHOLD);
  const countedElsewhere = Object.entries(COUNTED_ELSEWHERE).map(([key, types]) => ({ key, counted_as: [...types] }));
  return { threshold: FAILURE_RATE_THRESHOLD, types, over_threshold: over.map((t) => t.type), counted_elsewhere: countedElsewhere };
}

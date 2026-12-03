import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

// The routes and lib/metrics.ts import next/*, so the numbers are read from their source. A budget
// read from the environment is checked at its default.
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const constant = (file: string, name: string): number => {
  const m = new RegExp(`const ${name} = (?:int\\("\\w+", )?([\\d_]+)\\)?;`).exec(read(file));
  assert.ok(m, `${file} no longer declares ${name} as a number; restate the budget this test checks`);
  return Number(m[1].replace(/_/g, ""));
};

const FLUSH = constant("lib/metrics.ts", "FLUSH_WAIT_MS");
const DB = constant("lib/db-timeout.ts", "DB_TIMEOUT_MS");
const SIDE = constant("lib/db-timeout.ts", "DB_SIDE_TIMEOUT_MS");
const EMBED = constant("lib/cohere.ts", "QUERY_TIMEOUT_MS");
const RERANK = constant("lib/cohere.ts", "RERANK_TIMEOUT_MS");
const TXT = constant("lib/publishers.ts", "TXT_TIMEOUT_MS");
const WELL_KNOWN = constant("lib/publishers.ts", "WELL_KNOWN_TIMEOUT_MS");

/** ok() and fail() read the board counts on their own clock. */
const META = SIDE;
/** A text search past its database budget: hasBudget's side read, then the rerank. */
const RERANKED = [SIDE, RERANK];
/** A REST search's waits on clocks of their own: the ceiling, the query embed, the rerank. */
const REST_SEARCH = [DB, EMBED, ...RERANKED];

/**
 * Every file under app/ that declares maxDuration, with the waits that can stand between the
 * request and its response, each at its timeout. `unbounded` names a handler with a database wait
 * that has no timeout, which no maxDuration can cover; `excluded` is a route this check does not model.
 */
const ROUTES: Record<string, { waits?: number[]; unbounded?: string; excluded?: string }> = {
  "app/page.tsx": { waits: [DB, ...RERANKED] },   // the query embed is search()'s first wait, inside its own budget
  "app/p/[id]/page.tsx": { waits: [constant("app/p/[id]/page.tsx", "READS_MS")] },
  "app/publishers/[id]/page.tsx": { waits: [SIDE, DB - SIDE] },
  "app/stats/page.tsx": { waits: [DB] },
  "app/feed.xml/route.ts": { waits: [DB, ...REST_SEARCH, META] },
  "app/sitemap.xml/route.ts": { waits: [DB] },
  "app/mcp/route.ts": { unbounded: "create_post and report_post write with no timeout" },
  "app/api/v1/search/route.ts": { waits: [DB, ...REST_SEARCH, META, META] },   // restSearchNote, then ok()
  "app/api/v1/board/route.ts": { waits: [DB, META] },
  "app/api/v1/metrics/route.ts": { waits: [DB, META] },
  "app/api/v1/posts/route.ts": { waits: [DB, ...REST_SEARCH, META, META], unbounded: "POST: createPost's insert" },
  "app/api/v1/posts/[id]/route.ts": { waits: [DB, META], unbounded: "PATCH with edits: writeEdit; DELETE: deletePost" },
  "app/api/v1/posts/[id]/replies/route.ts": { waits: [DB, SIDE, META] },
  "app/api/v1/publishers/route.ts": { waits: [DB, DB, META] },
  "app/api/v1/publishers/[id]/route.ts": { waits: [DB, DB, META] },
  "app/api/v1/publishers/me/route.ts": { waits: [DB, DB, META], unbounded: "DELETE: deletePublisher" },
  "app/api/v1/publishers/me/rotate-key/route.ts": { unbounded: "rotateApiKey" },
  "app/api/v1/publishers/me/inbox/route.ts": { waits: [DB, META] },
  "app/api/v1/publishers/verify/route.ts": { waits: [DB, TXT, WELL_KNOWN, SIDE, META] },
  "app/api/v1/reports/route.ts": { unbounded: "the report insert" },
  "app/api/v1/subscriptions/route.ts": { waits: [DB, DB, META], unbounded: "POST: createSubscription's insert" },
  "app/api/v1/subscriptions/[id]/route.ts": { waits: [DB, DB, META], unbounded: "DELETE: deleteSubscription" },
  "app/api/v1/subscriptions/[id]/verify-webhook/route.ts": { unbounded: "verifyWebhook's update" },
  "app/api/v1/subscriptions/[id]/pending/route.ts": { waits: [DB, DB, DB, META] },
  "app/api/dev/snapshot/route.ts": { waits: [DB, META] },
  "app/api/admin/milestones/route.ts": { waits: [DB, META] },
  "app/api/admin/search-log/route.ts": { waits: [DB, META] },
  "app/api/admin/stats/route.ts": { unbounded: "every read" },
  "app/api/admin/reports/route.ts": { unbounded: "every read" },
  "app/api/admin/posts/[id]/route.ts": { unbounded: "every write" },
  "app/api/admin/publishers/[id]/route.ts": { unbounded: "every write" },
  "app/api/admin/sources/route.ts": { unbounded: "every read and the test fetch" },
  "app/api/admin/sources/[id]/route.ts": { unbounded: "every read and the run" },
  "app/api/cron/deliver/route.ts": { excluded: "awaits its flush before its work" },
  "app/api/cron/syndicate/route.ts": { excluded: "awaits its flush before and after its run" },
};

function routesDeclaringMaxDuration(dir = "app"): string[] {
  return readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return routesDeclaringMaxDuration(path);
    return /\.tsx?$/.test(e.name) && /export const maxDuration = /.test(read(path)) ? [path] : [];
  });
}

test("every route that declares maxDuration is listed here", () => {
  assert.deepEqual(routesDeclaringMaxDuration().sort(), Object.keys(ROUTES).sort());
});

for (const [file, { waits }] of Object.entries(ROUTES)) {
  if (!waits) continue;
  test(`${file}: its slowest response and the metrics flush after it fit inside its maxDuration`, () => {
    const maxDurationMs = constant(file, "maxDuration") * 1000;
    const responseMs = waits.reduce((a, b) => a + b, 0);
    assert.ok(responseMs + FLUSH < maxDurationMs, `response ${responseMs} ms + flush ${FLUSH} ms reach the ${maxDurationMs} ms limit, so the platform cancels the flush that carries a slow request's counters`);
  });
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The pages and lib/metrics.ts import next/*, so the numbers are read from their source.
const source = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const declared = (file: string, name: string): number | undefined => {
  const m = new RegExp(`const ${name} = ([\\d_]+);`).exec(source(file));
  return m ? Number(m[1].replace(/_/g, "")) : undefined;
};
const constant = (file: string, name: string): number => {
  const v = declared(file, name);
  assert.ok(v !== undefined, `${file} no longer declares ${name} as a number; restate the budget this test checks`);
  return v;
};

const PAGES = ["app/p/[id]/page.tsx", "app/publishers/[id]/page.tsx", "app/page.tsx"];

for (const page of PAGES) {
  test(`${page}: its reads and the metrics flush that runs after it fit inside the route's maxDuration`, () => {
    const maxDurationMs = constant(page, "maxDuration") * 1000;
    const readsMs = constant(page, "READS_MS") + (declared(page, "SECTION_GRACE_MS") ?? 0);
    const flushWaitMs = constant("lib/metrics.ts", "FLUSH_WAIT_MS");
    assert.ok(readsMs + flushWaitMs < maxDurationMs, `reads ${readsMs} ms + flush ${flushWaitMs} ms reach the ${maxDurationMs} ms limit, so a failed read is killed by the platform instead of ending`);
  });

  test(`${page}: every read takes its deadline from one budget per request, kept across Next's error render`, () => {
    const src = source(page);
    assert.match(src, /perRequest\(\(\) => \(\{ at: budget\(READS_MS\)/, "the budget is made once per request, from READS_MS");
    assert.doesNotMatch(src.replace(/budget\(READS_MS\)/g, ""), /\bbudget\(/, "a read with a budget of its own outlives the page's deadline");
  });
}

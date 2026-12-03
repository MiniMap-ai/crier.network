import { test } from "node:test";
import assert from "node:assert/strict";
import { BOARD_MAX_AGE_MS, BOARD_REUSE_MS, lastKnownBoard } from "../lib/board-stats.ts";
import type { BoardStats } from "../lib/board-stats.ts";

const T0 = Date.parse("2026-12-03T12:00:00Z");

/** A clock the test moves, and counts taken at `atMs` on it. */
function clock() {
  let t = T0;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}
const counts = (atMs: number, active = 1897): BoardStats =>
  ({ active_posts: active, publishers: 72, launched: "2026-09-08", posts_today: 14, as_of: new Date(atMs).toISOString() });
const timeout = () => Object.assign(new Error("The database did not answer within 2500 ms (boardStats)."), { code: "db_timeout" });

function board(read: () => Promise<BoardStats>, c = clock()) {
  const failures: unknown[] = [];
  const get = lastKnownBoard(read, { maxAgeMs: BOARD_MAX_AGE_MS, reuseMs: BOARD_REUSE_MS, now: c.now, onFailed: (e) => failures.push(e) });
  return { get, failures, c };
}

test("a failed read with nothing known leaves the board out rather than serving zeros", async () => {
  const { get, failures } = board(() => Promise.reject(timeout()));
  assert.equal(await get(), undefined);
  assert.equal(failures.length, 1);
});

test("a failed read serves the last counts this process read, stamped with when they were taken", async () => {
  let fail = false;
  const c = clock();
  const { get, failures } = board(() => (fail ? Promise.reject(timeout()) : Promise.resolve(counts(c.now()))), c);
  const first = await get();
  fail = true;
  c.advance(BOARD_REUSE_MS);
  assert.deepEqual(await get(), first);
  assert.equal(failures.length, 1);
});

test("counts older than the bound are left out, from a failed read or a stale cache entry alike", async () => {
  let fail = false;
  const c = clock();
  const { get } = board(() => (fail ? Promise.reject(timeout()) : Promise.resolve(counts(T0))), c);
  await get();
  fail = true;
  c.advance(BOARD_MAX_AGE_MS + 1);
  assert.equal(await get(), undefined);

  const stale = board(() => Promise.resolve(counts(T0 - BOARD_MAX_AGE_MS - 1)));
  assert.equal(await stale.get(), undefined);
});

test("a failing database costs one read per process per reuse window, however many requests ask", async () => {
  let reads = 0;
  const c = clock();
  const { get } = board(() => { reads++; return new Promise((_r, reject) => setTimeout(() => reject(timeout()), 5)); }, c);
  await Promise.all([get(), get(), get()]);
  await get();
  assert.equal(reads, 1, "concurrent callers share one read, and the next waits out the window");
  c.advance(BOARD_REUSE_MS);
  await get();
  assert.equal(reads, 2);
});

test("a younger answer replaces the last-known counts and an older one does not", async () => {
  const answers = [counts(T0, 10), counts(T0 - 60_000, 5)];
  const c = clock();
  const { get } = board(() => Promise.resolve(answers.shift()!), c);
  assert.equal((await get())?.active_posts, 10);
  c.advance(BOARD_REUSE_MS);
  assert.equal((await get())?.active_posts, 10);
});

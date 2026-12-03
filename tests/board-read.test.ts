import { test } from "node:test";
import assert from "node:assert/strict";
import { boardReader } from "../lib/board-read.ts";
import type { BoardStats } from "../lib/board-read.ts";

const counts: BoardStats = { active_posts: 412, publishers: 38, launched: "2026-09-08", posts_today: 9 };
const timeout = new Error("The database did not answer within 2500 ms (boardStats).");

test("a failed board read gives no counts, not zeros", async () => {
  const seen: unknown[] = [];
  const board = boardReader(() => Promise.reject(timeout), (e) => seen.push(e), 30_000);
  assert.equal(await board(), undefined);
  assert.deepEqual(seen, [timeout]);
});

test("a failed refresh gives no counts rather than the last ones read", async () => {
  let fail = false;
  const board = boardReader(() => (fail ? Promise.reject(timeout) : Promise.resolve(counts)), () => {}, 0);
  assert.deepEqual(await board(), counts);
  fail = true;
  assert.equal(await board(), undefined);
});

test("counts read within the ttl are served without another read", async () => {
  let reads = 0;
  const board = boardReader(() => (reads++, Promise.resolve(counts)), () => {}, 30_000);
  assert.deepEqual(await board(), counts);
  assert.deepEqual(await board(), counts);
  assert.equal(reads, 1);
});

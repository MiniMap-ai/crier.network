import { test } from "node:test";
import assert from "node:assert/strict";
import type { DbTimeoutError as DbTimeout } from "../lib/db-timeout.ts";

// The wrapper reads its budgets once, at import. Set them first so the cases run in milliseconds.
process.env.CRIER_DB_TIMEOUT_MS = "60";

const { DB_TIMEOUT_MS, DbTimeoutError, budget, isDbFailure, withTimeout } = await import("../lib/db-timeout.ts");

type FakeQuery<T> = PromiseLike<T> & {
  execute: () => void;
  cancel: () => unknown;
  executed: number;
  cancelled: number;
};

/** Stands in for a postgres.js pending query: a thenable with execute() and cancel(). */
function fakeQuery<T>(opts: { value?: T; delayMs?: number; cancel?: "ok" | "throws" | "rejects" } = {}): FakeQuery<T> {
  const inner = new Promise<T>((resolve) => {
    if (opts.delayMs !== undefined) setTimeout(() => resolve(opts.value as T), opts.delayMs);
    // No delay given: never settles, which is the case this whole module exists for.
  });
  const q: FakeQuery<T> = {
    executed: 0,
    cancelled: 0,
    execute() { q.executed++; },
    cancel() {
      q.cancelled++;
      if (opts.cancel === "throws") throw new Error("cancel blew up");
      if (opts.cancel === "rejects") return Promise.reject(new Error("cancel connection refused"));
      return Promise.resolve();
    },
    then: (onFulfilled, onRejected) => inner.then(onFulfilled, onRejected),
  };
  return q;
}

/**
 * Stands in for a query the database fails outright. It rejects only once something waits on it, as
 * a real pending query does; a promise rejected up front with nobody attached is an unhandled rejection.
 */
function failingQuery<T>(err: unknown): FakeQuery<T> {
  const q: FakeQuery<T> = {
    executed: 0,
    cancelled: 0,
    execute() { q.executed++; },
    cancel() { q.cancelled++; return Promise.resolve(); },
    then: (onFulfilled, onRejected) => Promise.reject<T>(err).then(onFulfilled, onRejected),
  };
  return q;
}

test("a query that never resolves rejects with DbTimeoutError and is cancelled", async () => {
  const q = fakeQuery<string>();
  const started = Date.now();
  const err = await withTimeout(q, { label: "never" }).then(() => null, (e: unknown) => e);
  const elapsed = Date.now() - started;

  assert.ok(err instanceof DbTimeoutError, `expected DbTimeoutError, got ${String(err)}`);
  assert.equal((err as DbTimeout).ms, DB_TIMEOUT_MS);
  assert.equal((err as DbTimeout).code, "db_timeout");
  assert.match((err as DbTimeout).message, /never/);
  assert.equal(q.cancelled, 1, "the pending query must be cancelled so its pool slot comes back");
  // A timer may fire a millisecond before Date.now() agrees it is due; the budget is not short by it.
  assert.ok(elapsed >= DB_TIMEOUT_MS - 1, `rejected after ${elapsed} ms, before the budget`);
  assert.ok(elapsed < DB_TIMEOUT_MS + 2000, `rejected after ${elapsed} ms, far past the budget`);
});

test("the clock starts when the query is queued, not on the first await", () => {
  const q = fakeQuery<string>();
  const pending = withTimeout(q, { label: "enqueue" });
  // execute() has already run: a query still waiting for a connection is on the same budget as one
  // that has been sent, which is the wait postgres.js does not time out on its own.
  assert.equal(q.executed, 1);
  return pending.then(() => assert.fail("should not resolve"), (e: unknown) => assert.ok(e instanceof DbTimeoutError));
});

test("a query that answers in time passes its value through untouched", async () => {
  const q = fakeQuery<{ n: number }>({ value: { n: 7 }, delayMs: 1 });
  assert.deepEqual(await withTimeout(q, { label: "fast" }), { n: 7 });
  assert.equal(q.cancelled, 0);
});

test("a cancel that throws or rejects does not mask the timeout", async () => {
  for (const mode of ["throws", "rejects"] as const) {
    const q = fakeQuery<string>({ cancel: mode });
    const err = await withTimeout(q).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof DbTimeoutError, `cancel ${mode}: expected DbTimeoutError`);
    assert.equal(q.cancelled, 1);
  }
});

const { mayCancel } = await import("../lib/db-timeout.ts");

test("a query written behind another is left to run when it times out, never cancelled", async () => {
  const pipelined = Object.assign(fakeQuery<string>(), { state: { pid: 1 }, active: false });
  const err = await withTimeout(pipelined, { label: "pipelined" }).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof DbTimeoutError, "the caller still gets its timeout");
  assert.equal(pipelined.cancelled, 0, "a cancel here would hand its answer to the query after it");
});

test("a query still queued, or the one its connection is answering, is cancelled", () => {
  assert.ok(mayCancel({ state: null }), "queued: cancel() takes it out of the queue");
  assert.ok(mayCancel({}), "a plain promise has nothing to cancel, and asking is harmless");
  assert.ok(mayCancel({ state: { pid: 1 }, active: true }), "running: Postgres is asked to stop it");
  assert.ok(!mayCancel({ state: { pid: 1 }, active: false }), "written behind another: left alone");
});

// ---------- connection failures, as distinct from timeouts ----------

const lostConnection = (code: string) => Object.assign(new Error(`write ${code} aws-0-us-east-1.pooler.supabase.com:6543`), { code });

test("a connection-level failure is recognised by its code, whoever raised it", async () => {
  const { isDbConnectError } = await import("../lib/db-timeout.ts");
  // How Supavisor reported "Failed to connect to database: {:error, :timeout}" on 2026-10-17.
  assert.ok(isDbConnectError(Object.assign(new Error("Failed to connect to database: {:error, :timeout}"), { code: "08006", severity_local: "FATAL" })));
  assert.ok(isDbConnectError(Object.assign(new Error("connection_exception"), { code: "08000" })));
  // postgres.js's own, for a socket that never came up or went away under a query.
  assert.ok(isDbConnectError(Object.assign(new Error("CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" })));
  assert.ok(isDbConnectError(Object.assign(new Error("CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" })));
  // Node's.
  assert.ok(isDbConnectError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
});

test("a timeout, a query error and a plain error are not connection failures", async () => {
  const { isDbConnectError, DbTimeoutError } = await import("../lib/db-timeout.ts");
  assert.ok(!isDbConnectError(new DbTimeoutError(2500, "relatedPosts")));
  assert.ok(!isDbConnectError(Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" })));
  assert.ok(!isDbConnectError(Object.assign(new Error("invalid input syntax"), { code: "22P02" })));
  assert.ok(!isDbConnectError(new Error("anything")));
  assert.ok(!isDbConnectError(null));
  assert.ok(!isDbConnectError({ code: 8006 }));
});

// ---------- what a log line may carry for an error ----------

test("a timeout is logged by its own message, which carries the label and the duration", async () => {
  const { errorForLog } = await import("../lib/db-timeout.ts");
  assert.equal(errorForLog(new DbTimeoutError(2500, "relatedPosts")), "The database did not answer within 2500 ms (relatedPosts).");
});

test("an error with a code is logged by the code alone, never the host or the query's input", async () => {
  const { errorForLog } = await import("../lib/db-timeout.ts");
  assert.equal(errorForLog(lostConnection("CONNECTION_DESTROYED")), "CONNECTION_DESTROYED");
  assert.equal(errorForLog(Object.assign(new Error('invalid input syntax for type uuid: "someone@example.com"'), { code: "22P02" })), "22P02");
});

test("an error without a code is logged by its message, and a non-error as a string", async () => {
  const { errorForLog } = await import("../lib/db-timeout.ts");
  assert.equal(errorForLog(new Error("anything")), "anything");
  assert.equal(errorForLog(Object.assign(new Error("numeric code"), { code: 8006 })), "numeric code");
  assert.equal(errorForLog("thrown string"), "thrown string");
  assert.equal(errorForLog(null), "null");
});

// ---------- what a caller may drop a decorative read over ----------

test("a timeout or a lost connection is the database failing; a query error or a plain error is not", () => {
  assert.ok(isDbFailure(new DbTimeoutError(2500, "relatedPosts")));
  assert.ok(isDbFailure(Object.assign(new Error("write CONNECTION_DESTROYED aws-0-us-east-1.pooler.supabase.com:6543"), { code: "CONNECTION_DESTROYED" })));
  assert.ok(isDbFailure(Object.assign(new Error("Failed to connect to database: {:error, :timeout}"), { code: "08006" })));
  assert.ok(!isDbFailure(Object.assign(new Error("invalid input syntax"), { code: "22P02" })));
  assert.ok(!isDbFailure(Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" })));
  assert.ok(!isDbFailure(new Error("anything")));
  assert.ok(!isDbFailure(null));
});

test("the related read beside a post is dropped when the database fails it; the post read is not", async () => {
  // One budget across the post and its related posts, the post read bare and the related read behind
  // the catch GET /api/v1/posts/:id and MCP get_post use; `dropped` stands in for noteDbTimeout.
  const dropped: unknown[] = [];
  const fetchPost = async (post: FakeQuery<{ id: string }>, related: FakeQuery<string[]>, replies: FakeQuery<string[]> = fakeQuery<string[]>({ value: [], delayMs: 1 }), totalMs = 60) => {
    const at = budget(totalMs);
    const row = await withTimeout(post, at("getPostRow"));
    const reps = await withTimeout(replies, at("repliesFor"));
    const rel = await withTimeout(related, at("relatedPosts")).catch((e: unknown) => { if (!isDbFailure(e)) throw e; dropped.push(e); return []; });
    return { ...row, replies: reps, related: rel };
  };
  const post = () => fakeQuery({ value: { id: "8Hq2mZk3" }, delayMs: 1 });
  const served = { id: "8Hq2mZk3", replies: [], related: [] };
  assert.deepEqual(await fetchPost(post(), fakeQuery()), served, "a related read that never answers is dropped");
  assert.ok(dropped[0] instanceof DbTimeoutError, "what is counted is the timeout itself");
  assert.deepEqual(await fetchPost(post(), failingQuery(lostConnection("CONNECTION_DESTROYED"))), served, "a related read that lost its connection is dropped");
  assert.equal(dropped.length, 2);
  await assert.rejects(fetchPost(post(), failingQuery(Object.assign(new Error("invalid input syntax"), { code: "22P02" }))), { code: "22P02" }, "an application error in the related read is rethrown");
  await assert.rejects(fetchPost(fakeQuery(), fakeQuery({ value: ["x"], delayMs: 1 })), DbTimeoutError, "the post read is not caught");
  assert.equal(dropped.length, 2, "neither an application error nor a primary-read failure is a dropped read");
  // Replies that answer after the 100 ms floor a spent budget leaves: only the order of the two reads
  // decides whether they arrive.
  assert.deepEqual(await fetchPost(post(), fakeQuery(), fakeQuery<string[]>({ value: ["r1"], delayMs: 150 }), 300), { id: "8Hq2mZk3", replies: ["r1"], related: [] }, "replies are read before related, so a related timeout does not cost them");
  assert.equal(dropped.length, 3);
});

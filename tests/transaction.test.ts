import { test } from "node:test";
import assert from "node:assert/strict";
import { runTransaction, socketGone } from "../lib/transaction.ts";

const coded = (code: string) => Object.assign(new Error(code), { code });
const closedError = () => coded("CONNECTION_CLOSED");

/** A reserved client that records each call in order and fails the statements named in `fail`. */
function recorder(fail: Record<string, Error> = {}) {
  const calls: string[] = [];
  const client = {
    unsafe(statement: string) {
      calls.push(statement);
      return fail[statement] ? Promise.reject(fail[statement]) : Promise.resolve([]);
    },
    release() { calls.push("release"); },
  };
  return { calls, reserve: async () => client };
}

test("commits and returns the callback's value", async () => {
  const { calls, reserve } = recorder();
  const value = await runTransaction(reserve, async (tx) => { await tx.unsafe("select 1"); return 42; });
  assert.equal(value, 42);
  assert.deepEqual(calls, ["begin", "select 1", "commit", "release"]);
});

test("rolls back and rethrows the callback's error", async () => {
  const { calls, reserve } = recorder();
  const boom = new Error("boom");
  await assert.rejects(runTransaction(reserve, async () => { throw boom; }), (e) => e === boom);
  assert.deepEqual(calls, ["begin", "rollback", "release"]);
});

test("rethrows the callback's error when the rollback fails too", async () => {
  const { calls, reserve } = recorder({ rollback: new Error("rollback failed") });
  const boom = new Error("boom");
  await assert.rejects(runTransaction(reserve, async () => { throw boom; }), (e) => e === boom);
  assert.deepEqual(calls, ["begin", "rollback", "release"]);
});

test("rolls back and rethrows when the commit fails", async () => {
  const commitError = new Error("commit failed");
  const { calls, reserve } = recorder({ commit: commitError });
  await assert.rejects(runTransaction(reserve, async () => 1), (e) => e === commitError);
  assert.deepEqual(calls, ["begin", "commit", "rollback", "release"]);
});

test("does not call the callback when begin fails, and still releases", async () => {
  const beginError = new Error("begin failed");
  const { calls, reserve } = recorder({ begin: beginError });
  let called = false;
  await assert.rejects(runTransaction(reserve, async () => { called = true; }), (e) => e === beginError);
  assert.equal(called, false);
  assert.deepEqual(calls, ["begin", "rollback", "release"]);
});

test("sends nothing more and does not release once the socket is gone", async () => {
  const { calls, reserve } = recorder();
  const gone = closedError();
  await assert.rejects(runTransaction(reserve, async () => { throw gone; }), (e) => e === gone);
  assert.deepEqual(calls, ["begin"]);
});

test("does not release when the socket goes during the rollback", async () => {
  const { calls, reserve } = recorder({ rollback: closedError() });
  const boom = new Error("boom");
  await assert.rejects(runTransaction(reserve, async () => { throw boom; }), (e) => e === boom);
  assert.deepEqual(calls, ["begin", "rollback"]);
});

test("does not call the callback when no connection can be reserved", async () => {
  const refused = new Error("refused");
  let called = false;
  await assert.rejects(runTransaction(async () => { throw refused; }, async () => { called = true; }), (e) => e === refused);
  assert.equal(called, false);
});

test("rolls back and releases after a server error, class 08 included", async () => {
  for (const code of ["23505", "08006", "08P01", "57014"]) {
    const { calls, reserve } = recorder();
    const refusal = coded(code);
    await assert.rejects(runTransaction(reserve, async () => { throw refusal; }), (e) => e === refusal);
    assert.deepEqual(calls, ["begin", "rollback", "release"], code);
  }
});

test("socketGone is true for the driver's and Node's socket codes only", () => {
  for (const code of ["CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECTION_ENDED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH"]) assert.equal(socketGone(coded(code)), true, code);
  for (const code of ["08006", "57P01", "40001", "UNSAFE_TRANSACTION", "UNDEFINED_VALUE", "ERR_INVALID_ARG_TYPE", "publisher_exists", "rate_limited"]) assert.equal(socketGone(coded(code)), false, code);
  for (const notCoded of [new Error("plain"), null, undefined, "ECONNRESET", { code: 53300 }]) assert.equal(socketGone(notCoded), false);
});

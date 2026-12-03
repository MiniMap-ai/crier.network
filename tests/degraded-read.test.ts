import { test } from "node:test";
import assert from "node:assert/strict";
import { DeadlineError, degradedCause, degradedReadKeys, within } from "../lib/degraded-read.ts";
import { DbTimeoutError, isDbConnectError } from "../lib/db-timeout.ts";

const keysFor = (where: string, e: unknown) => degradedReadKeys(where, degradedCause(e, isDbConnectError));

test("a degraded read is counted by where it happened and by its cause, never as a served error", () => {
  assert.deepEqual(keysFor("boardStats", new DbTimeoutError(2500, "boardStats")), ["degraded:boardStats", "error:db_timeout"]);
  assert.deepEqual(keysFor("rateLimit:read", Object.assign(new Error("refused"), { code: "08006" })), ["degraded:rateLimit:read", "error:db_connect"]);
  assert.deepEqual(keysFor("home:listing", new DeadlineError(3500, "home:listing")), ["degraded:home:listing", "error:deadline"]);
  assert.deepEqual(keysFor("home:listing", new TypeError("bug")), ["degraded:home:listing"]);
  for (const e of [new DbTimeoutError(1), new DeadlineError(1, "x"), new Error("x")]) {
    const keys = keysFor("x", e);
    assert.ok(!keys.includes("error:5xx") && !keys.includes("error:503"), "the caller was answered, so nothing here is a served error");
  }
});

test("within answers with the work when it is in time", async () => {
  assert.equal(await within(Promise.resolve(7), 50, "w"), 7);
});

test("within rejects with a DeadlineError once its time is up and absorbs the late rejection", async () => {
  const late = new Promise<number>((_r, reject) => setTimeout(() => reject(new Error("late")), 30));
  await assert.rejects(within(late, 5, "home:listing"), (e: unknown) => e instanceof DeadlineError && e.label === "home:listing" && e.ms === 5);
  await new Promise((r) => setTimeout(r, 40));
});

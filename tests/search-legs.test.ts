import { test } from "node:test";
import assert from "node:assert/strict";
import { DbTimeoutError, ROUND_TRIP_FLOOR_MS, budget, isDbFailure, share, startable, withTimeout } from "../lib/db-timeout.ts";
import { HYDRATE_RESERVE_MS, completenessMeta, runHybrid } from "../lib/search-legs.ts";
import type { Leg, LegDeps, LegRunners } from "../lib/search-legs.ts";
import { isUnmet } from "../lib/search-log.ts";

type Row = { id: string };
type Wait = { ms: number; label: string };

const never = new Promise<never>(() => {});
const hangs = <T>(w: Wait) => withTimeout<T>(never, w);
const ids = (...xs: string[]) => xs.map((id) => ({ id }));
const lostConnection = () => Object.assign(new Error("write CONNECTION_DESTROYED"), { code: "CONNECTION_DESTROYED" });

/** Every leg answers at once; a test replaces the one it is about. */
function runners(over: Partial<LegRunners<Row>> = {}): LegRunners<Row> & { calls: string[] } {
  const calls: string[] = [];
  const note = <A extends unknown[], T>(name: string, f: (...a: A) => Promise<T>) => (...a: A) => { calls.push(name); return f(...a); };
  const base: LegRunners<Row> = {
    embed: async () => ({ vec: [0.1], failed: false }),
    fullText: async () => ids("a", "b", "c", "d", "e"),
    semantic: async () => ids("c", "f"),
    trigram: async () => [],
    hydrate: async (want) => want.map((id) => ({ id })),
    ...over,
  };
  return {
    calls,
    embed: note("embed", base.embed),
    fullText: note("fullText", base.fullText),
    semantic: note("semantic", base.semantic),
    trigram: note("trigram", base.trigram),
    hydrate: note("hydrate", base.hydrate),
  };
}

/**
 * `waits` fixes each leg's wait by label, so a case runs in milliseconds whatever the real caps are;
 * a label it leaves out gets 300 ms, just over the floor.
 */
function deps(over: Partial<LegDeps> & { waits?: Record<string, number> } = {}): LegDeps & { lostLegs: { leg: Leg; error?: unknown }[] } {
  const lostLegs: { leg: Leg; error?: unknown }[] = [];
  const { waits = {}, ...rest } = over;
  return {
    lostLegs,
    at: (label) => ({ ms: waits[label] ?? 300, label }),
    startable,
    isDbFailure,
    onLost: (leg, error) => lostLegs.push({ leg, error }),
    allowPartial: true,
    outOfTime: (label) => new DbTimeoutError(0, `${label}, not started`),
    pool: 100,
    ...rest,
  };
}

test("a semantic leg that times out costs the ranking, not the answer: the keyword results come back", async () => {
  const run = runners({ semantic: (_vec, w) => hangs(w) });
  const d = deps();
  const h = await runHybrid(run, d);
  assert.deepEqual(h.ids, ["a", "b", "c", "d", "e"]);
  assert.deepEqual(h.rows?.map((r) => r.id).sort(), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(h.lost, ["semantic"]);
  assert.ok(d.lostLegs[0].error instanceof DbTimeoutError, "the timeout is handed on to be counted as a cause");
  assert.deepEqual(completenessMeta({ degraded: h.lost, unfetched: [] }), { partial: false, degraded: ["semantic"] });
});

test("an embedding slower than the candidate window skips semantic instead of holding up the answer", async () => {
  const run = runners({ embed: () => new Promise((resolve) => setTimeout(() => resolve({ vec: [0.1], failed: false }), 2000)) });
  const d = deps({ waits: { "search:embed": 50 } });
  const started = Date.now();
  const h = await runHybrid(run, d);
  assert.ok(Date.now() - started < 1000, "the answer does not wait for the embedding");
  assert.deepEqual(h.lost, ["semantic"]);
  assert.equal(d.lostLegs[0].error, undefined, "a leg never started has no error to count");
  assert.ok(!run.calls.includes("semantic"));
  assert.deepEqual(h.ids, ["a", "b", "c", "d", "e"]);
});

test("a hydrate that times out is a partial answer with the ranked ids, not an error", async () => {
  const run = runners({ hydrate: (_ids, w) => hangs(w) });
  const d = deps();
  const h = await runHybrid(run, d);
  assert.equal(h.rows, null);
  assert.deepEqual(h.ids, ["c", "a", "b", "f", "d", "e"], "the fused ranking survives the lost read");
  assert.deepEqual(h.lost, ["hydrate"]);
  const unfetched = h.ids.slice(0, 2).map((id) => ({ id, url: `https://crier.example/p/${id}` }));
  const meta = completenessMeta({ degraded: h.lost, unfetched });
  assert.equal(meta.partial, true);
  assert.deepEqual(meta.degraded, ["hydrate"]);
  assert.deepEqual(meta.unfetched?.map((u) => u.id), ["c", "a"]);
  assert.ok(!isUnmet({ zero: true, incomplete: true }), "an empty partial answer is not evidence that nobody posted it");
});

test("a caller that cannot say an answer is partial gets the hydrate timeout as an error, for a 503", async () => {
  const run = runners({ hydrate: (_ids, w) => hangs(w) });
  await assert.rejects(runHybrid(run, deps({ allowPartial: false })), DbTimeoutError);
});

test("hydrate is skipped, not started, when its wait is under the round-trip floor", async () => {
  const run = runners();
  const h = await runHybrid(run, deps({ waits: { "search:hydrate": ROUND_TRIP_FLOOR_MS - 1 } }));
  assert.equal(h.rows, null);
  assert.ok(!run.calls.includes("hydrate"), "a read that cannot finish is never sent");
  await assert.rejects(runHybrid(runners(), deps({ allowPartial: false, waits: { "search:hydrate": ROUND_TRIP_FLOOR_MS - 1 } })), /search:hydrate, not started/);
});

test("losing full-text leaves semantic and trigram to answer, and trigram runs because full-text found nothing", async () => {
  const run = runners({ fullText: () => Promise.reject(lostConnection()), trigram: async () => ids("g") });
  const h = await runHybrid(run, deps());
  assert.deepEqual(h.lost, ["full_text"]);
  assert.ok(run.calls.includes("trigram"));
  assert.deepEqual(h.ids, ["c", "f", "g"]);
});

test("a failure that is not the database's is rethrown, not degraded around", async () => {
  const run = runners({ semantic: () => Promise.reject(Object.assign(new Error("syntax error"), { code: "42601" })) });
  await assert.rejects(runHybrid(run, deps()), { code: "42601" });
});

test("with every candidate leg lost there is nothing to rank, so the first database error is thrown", async () => {
  const run = runners({ fullText: (w) => hangs(w), semantic: (_v, w) => hangs(w), trigram: (w) => hangs(w) });
  await assert.rejects(runHybrid(run, deps()), DbTimeoutError);
});

test("a search with no budget left answers at once, without sending a read", async () => {
  const run = runners();
  const at = budget(0);
  const started = Date.now();
  await assert.rejects(runHybrid(run, deps({ at: (label, o) => share(at, o)(label) })), /not started/);
  assert.ok(Date.now() - started < 500, "a spent budget fails in the time it takes to notice");
  assert.deepEqual(run.calls.filter((c) => c !== "embed"), []);
});

test("the candidate legs leave hydrate its reserve however long they run", async () => {
  const at = budget(HYDRATE_RESERVE_MS + 400);
  const w = share(at, { capMs: 3000, reserveMs: HYDRATE_RESERVE_MS })("search:fts");
  assert.ok(w.ms <= 400, `a candidate leg may use only what is above the reserve, got ${w.ms} ms`);
  await assert.rejects(withTimeout(never, w), DbTimeoutError);
  assert.ok(at("search:hydrate").ms >= HYDRATE_RESERVE_MS - 50, "hydrate still has its reserve after a candidate leg timed out");
});

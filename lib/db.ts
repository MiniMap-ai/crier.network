import postgres from "postgres";
import { after } from "next/server";
import { env } from "./env";
import { DB_SIDE_TIMEOUT_MS, DRAIN_TIMEOUT_S, errorForLog, withTimeout } from "./db-timeout";
import { disposableClient } from "./fallback-read";
import type { DisposableClient } from "./fallback-read";
import { makeSideWrite } from "./side-writes";

// One client per process. On Vercel each function instance is its own process; the
// Supabase transaction pooler in front of Postgres absorbs the fan-out.
declare global {
  // eslint-disable-next-line no-var
  var __crier_sql: ReturnType<typeof postgres> | undefined;
  // eslint-disable-next-line no-var
  var __crier_fallback_sql: DisposableClient<ReturnType<typeof postgres>> | undefined;
}

// Every wait on this client is bounded; see db-timeout.ts for why postgres.js cannot do it for us.
export { DB_TIMEOUT_MS, DB_SIDE_TIMEOUT_MS, DbTimeoutError, budget, errorForLog, isDbConnectError, isDbFailure, onOwnClient, withTimeout } from "./db-timeout";
export type { Budget } from "./db-timeout";

/**
 * A write nobody waits for: bounded like everything else, and registered with the platform so the
 * instance stays alive to finish it. See lib/side-writes.ts for what happened when they were not.
 *
 * This is the only place that knows how the registration is done, which is why `after` is imported
 * here and nowhere near the rules it keeps alive. `after()` throws outside a request — in a script,
 * a test, or the cron's own flush — and there running the task directly is correct: nothing is
 * about to be suspended.
 */
export const sideWrite = makeSideWrite({
  keepalive: (task) => { try { after(task); } catch { void task(); } },
  bound: withTimeout,
  describe: errorForLog,
  defaultMs: DB_SIDE_TIMEOUT_MS,
});

export function sql() {
  globalThis.__crier_sql ??= connect(4); // one instance serves many concurrent requests; the Supabase pooler is the real pool
  return globalThis.__crier_sql;
}

/**
 * A one-connection client that shares no socket with sql(), for the second attempt at a page's
 * primary read (lib/page-read.ts). Retire it after any failure on it, so the next attempt opens a
 * new connection instead of queueing behind one that just failed.
 */
export function fallbackSql(): DisposableClient<Sql> {
  globalThis.__crier_fallback_sql ??= disposableClient(() => connect(1), DRAIN_TIMEOUT_S);
  return globalThis.__crier_fallback_sql;
}

// postgres.js prints every Postgres NOTICE with console.log by default, and nothing logs on success.
const QUIET = () => {};

function connect(max: number) {
  return postgres(env.DATABASE_URL, {
      prepare: false,        // required for transaction-mode pooling
      max,
      // Held low deliberately. A socket kept across a Fluid suspension is how the 2026-09-10 wedge
      // started, and the safe way to hold one longer — `attachDatabasePool` from @vercel/functions,
      // which releases idle clients before an instance suspends — does not accept this client: it
      // duck-types on `pool.on` plus `options.idleTimeoutMillis` (node-postgres) or `config`
      // (mysql2) and throws "Unsupported database pool type" for anything else, and a postgres.js
      // client is a tagged-template function with neither. Checked against @vercel/functions 3.9.7.
      // The cost is 2,833 authentications a day; raising this without that release hook is not the
      // way to cut them.
      idle_timeout: 20,
      connect_timeout: 10,   // TCP and auth only: past that, a silent pooler looks like a live connection
      max_lifetime: 300,     // retire pooled connections sooner so a bad one has less time to do harm
      ssl: env.DATABASE_URL.includes("localhost") || env.DATABASE_URL.includes("host=/") ? undefined : "require",
      transform: { undefined: null },
      onnotice: QUIET,
    });
}

export type Sql = ReturnType<typeof connect>;

export function toVectorLiteral(v: number[]): string {
  return "[" + v.map((x) => (Number.isFinite(x) ? x.toFixed(6) : "0")).join(",") + "]";
}

declare global {
  // eslint-disable-next-line no-var
  var __crier_error_counter_sql: ReturnType<typeof postgres> | undefined;
}

/**
 * One connection, used only to save the error counters of a metrics batch the shared client failed
 * to write (saveErrorCounters in lib/flush-batch.ts). It is kept apart so that whatever failed the
 * batch there, a queue of stalled reads or a desynchronised connection, is not in its way. It sends
 * one simple-protocol statement and nothing else. Its timeouts and TLS rule are sql()'s, for the
 * reasons given there.
 */
export function errorCounterSql() {
  globalThis.__crier_error_counter_sql ??= postgres(env.DATABASE_URL, {
    prepare: false,
    max: 1,
    // It binds nothing, and a new connection's array-types query is one more thing that can fail first.
    fetch_types: false,
    idle_timeout: 20,
    connect_timeout: 10,
    max_lifetime: 300,
    ssl: env.DATABASE_URL.includes("localhost") || env.DATABASE_URL.includes("host=/") ? undefined : "require",
    onnotice: QUIET,
  });
  return globalThis.__crier_error_counter_sql;
}

import postgres from "postgres";
import { after } from "next/server";
import { env } from "./env";
import { DB_SIDE_TIMEOUT_MS, errorForLog, withTimeout } from "./db-timeout";
import { makeSideWrite } from "./side-writes";
import { runTransaction } from "./transaction";

// One client per process. On Vercel each function instance is its own process; the
// Supabase transaction pooler in front of Postgres absorbs the fan-out.
declare global {
  // eslint-disable-next-line no-var
  var __crier_sql: ReturnType<typeof postgres> | undefined;
}

// Every wait on this client is bounded; see db-timeout.ts for why postgres.js cannot do it for us.
export { DB_TIMEOUT_MS, DB_SIDE_TIMEOUT_MS, DbTimeoutError, budget, errorForLog, isDbConnectError, isDbFailure, withTimeout } from "./db-timeout";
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

/** The client a transaction's statements go through: a connection reserved for it. */
export type Tx = postgres.ReservedSql;

/**
 * Run `fn` as one transaction and return its value; see `runTransaction` in lib/transaction.ts for
 * the contract. Use this, never `sql().begin`, which cannot run on this client. Bound the whole call
 * with `withTimeout`, not a statement inside it.
 */
export function transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return runTransaction(() => sql().reserve(), fn);
}

/** `max_pipeline` is a postgres.js option its type declarations leave out. */
type ClientOptions = postgres.Options<{}> & { max_pipeline: number };

// postgres.js prints every Postgres NOTICE with console.log by default, and nothing logs on success.
const QUIET = () => {};

function connect(max: number) {
  const options: ClientOptions = {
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
      // One statement at a time per connection: the Supabase pooler can lose the replies to pipelined
      // ones and leave the connection waiting for ever (docs/metrics.md, "When a counter is real").
      max_pipeline: 0,
    };
  return postgres(env.DATABASE_URL, options);
}

export function toVectorLiteral(v: number[]): string {
  return "[" + v.map((x) => (Number.isFinite(x) ? x.toFixed(6) : "0")).join(",") + "]";
}

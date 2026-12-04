/**
 * Bounded database waits.
 *
 * postgres.js has no timeout of its own for the wait that matters. `connect_timeout` covers TCP and
 * authentication only; once the pooler has authenticated a client, a query waiting for a pooler
 * backend looks from here like a live connection that has not replied yet. And when all `max`
 * connections are busy, later queries are parked in an unbounded queue with no timer on it at all.
 * So a stalled pooler does not produce errors, it produces requests that wait forever — which under
 * Fluid compute, where one instance serves many concurrent requests, takes down every render routed
 * to that instance until the platform kills it.
 *
 * Everything on the request path goes through withTimeout. It lives in its own module, free of
 * imports, so it can be unit-tested without a database or a bundler.
 *
 * A bound is not enough on its own for a write nobody awaits. `void withTimeout(...)` on the
 * request path leaves the promise and this module's timer unregistered, so Fluid compute may
 * suspend the instance under them and the timer fires, cancels and logs inside a later, unrelated
 * invocation — the `bumpViews` group of 2026-09-10. Use `sideWrite` from lib/db.ts for those: it
 * registers the work with the platform, applies the same bound, and counts the loss. Nothing on
 * the request path should go back to a bare `void withTimeout(...)`.
 */

function int(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Budget for a read on the request path, counted from the moment it is queued. */
export const DB_TIMEOUT_MS = int("CRIER_DB_TIMEOUT_MS", 8000);
/** Budget for a read the caller can do without: related posts, replies, board counts. */
export const DB_SIDE_TIMEOUT_MS = int("CRIER_DB_SIDE_TIMEOUT_MS", 2500);

/**
 * A read gave up before the database answered. Distinguishable on purpose: handlers turn it into a
 * 503 with Retry-After, pages degrade instead of hanging, and it is counted on its own
 * (`error:db_timeout`) rather than as an application error.
 */
export class DbTimeoutError extends Error {
  readonly code = "db_timeout";
  readonly ms: number;
  readonly label: string | undefined;
  constructor(ms: number, label?: string) {
    super(`The database did not answer within ${ms} ms${label ? ` (${label})` : ""}.`);
    this.name = "DbTimeoutError";
    this.ms = ms;
    this.label = label;
  }
}

/**
 * The codes a connection-level failure arrives with. SQLSTATE class 08 is how the Supabase pooler
 * reports a backend it could not open (`08006 Failed to connect to database: {:error, :timeout}`,
 * 2026-10-17); the rest are postgres.js's own and Node's, for a socket that never came up or went
 * away under a query. None of them is a timeout of ours: no query was ever waiting.
 */
const CONNECT_CODES = new Set(["CONNECT_TIMEOUT", "CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETIMEDOUT", "EPIPE", "EAI_AGAIN"]);

/**
 * Did the database connection fail, rather than a query run long? Handlers answer 503 for it as they
 * do for a timeout, pages count it, and both record `error:db_connect`, so a pooler that refused a
 * connection is told apart from one that was slow. Before this, a refused connection on /p/[id] was
 * an unhandled render error that no counter saw (CRI-58).
 */
export function isDbConnectError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code.startsWith("08") || CONNECT_CODES.has(code));
}

/**
 * Did the database fail this read — its budget ran out, or its connection was refused or went away —
 * rather than the read being wrong? A caller that can answer without the read drops it on these and
 * on nothing else, so an error in the read itself stays an error.
 */
export function isDbFailure(e: unknown): boolean {
  return e instanceof DbTimeoutError || isDbConnectError(e);
}

/**
 * What a log line may carry for an error: a DbTimeoutError's own message (the label and the
 * duration), else a string `.code` (a postgres.js or Node connection code, or a SQLSTATE), else the
 * message. Not the message when there is a code: a connection error's message names the database
 * host and port, and a query error's message can quote the query's input.
 */
export function errorForLog(e: unknown): string {
  if (e instanceof DbTimeoutError) return e.message;
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return e instanceof Error ? e.message : String(e);
}

/** What this module needs from a postgres.js pending query. Plain promises are accepted too. */
type Pending<T> = PromiseLike<T> & { execute?: () => unknown; cancel?: () => unknown; state?: unknown; active?: boolean };

/**
 * May a timed-out query be cancelled? Not once it is written (`state`) behind the one its connection
 * is answering (`active`): postgres.js 3.4.9 would hand its answer to the next query, desynchronising
 * the connection for good (porsager/postgres#1252; docs/metrics.md, "When a counter is real").
 */
export function mayCancel(query: { state?: unknown; active?: boolean }): boolean {
  return !query.state || query.active === true;
}

/**
 * Bound a database wait. Rejects with DbTimeoutError if the query has not answered in time, and
 * cancels it so its connection is not held for the rest of the request.
 *
 * The clock starts when the query is queued rather than when it gets a connection: a request that
 * never gets a connection has to fail on the same budget as one that does. `execute()` enqueues the
 * query here instead of leaving it until the first `await`.
 */
export function withTimeout<T>(query: Pending<T>, opts: WaitOpts = {}): Promise<T> {
  const ms = opts.ms ?? DB_TIMEOUT_MS;
  try { query.execute?.(); } catch { /* not a postgres.js query; race it as it is */ }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // For a query still in the queue, cancel() removes it and rejects it. For one already sent, it
      // opens a side connection and asks Postgres to cancel. Either way the slot comes back instead
      // of staying busy behind a wait nobody is reading any more.
      if (mayCancel(query)) try { void Promise.resolve(query.cancel?.()).catch(() => {}); } catch { /* best effort */ }
      reject(new DbTimeoutError(ms, opts.label));
    }, ms);
  });
  return Promise.race([query, expiry]).then(
    (value) => { clearTimeout(timer); return value as T; },
    (e: unknown) => { clearTimeout(timer); throw e; },
  );
}

/**
 * One shared deadline for every read a single request makes. Without it a page that issues four
 * reads has a four-times budget and can still outlive the route's maxDuration; with it, the whole
 * render is bounded by the same number the route is.
 */
export type Budget = (label: string) => { ms: number; label: string };

/** What withTimeout takes: a budget's answer, or a bare `ms` and `label`. */
type WaitOpts = { ms?: number; label?: string };

/**
 * A read started after the budget is spent is meant to fail immediately — the request has already
 * had its allowance, and this is what keeps a route's total database time under its maxDuration
 * however many statements it runs. The floor only exists so the timer is not degenerate; on a
 * healthy database nothing reaches it, because reaching it means seconds of reads have gone before.
 */
const MIN_BUDGET_MS = 100;

export function budget(totalMs: number = DB_TIMEOUT_MS): Budget {
  const until = Date.now() + totalMs;
  return (label: string) => ({ ms: Math.max(MIN_BUDGET_MS, until - Date.now()), label });
}

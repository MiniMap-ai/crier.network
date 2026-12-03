/**
 * A degraded read: one the response went out without, or with an older copy of. What it is counted
 * as is decided here; docs/metrics.md, "Degraded reads", is the definition of record.
 *
 * No imports, so tests can load it.
 */

/** A section was not ready within the time its page had left. Counted as `error:deadline`. */
export class DeadlineError extends Error {
  readonly code = "deadline";
  readonly ms: number;
  readonly label: string;
  constructor(ms: number, label: string) {
    super(`${label} was not ready within ${ms} ms.`);
    this.name = "DeadlineError";
    this.ms = ms;
    this.label = label;
  }
}

/**
 * `work`, or a DeadlineError once `ms` have passed. For a page section that waits on more than the
 * database, such as the homepage's filtered search, which also waits on Cohere. The work is not
 * cancelled: it must be bounded on its own, and its late answer or rejection is absorbed here.
 */
export function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DeadlineError(ms, label)), Math.max(0, ms));
  });
  work.catch(() => {});
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}

export type DegradedCause = "db_timeout" | "db_connect" | "deadline";

/**
 * Why a read failed, when it is a cause with a counter of its own. `isDbConnectError` is
 * lib/db-timeout.ts's, passed in to keep this module free of imports.
 */
export function degradedCause(e: unknown, isDbConnectError: (e: unknown) => boolean): DegradedCause | null {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "db_timeout") return "db_timeout";
  if (isDbConnectError(e)) return "db_connect";
  if (code === "deadline") return "deadline";
  return null;
}

/**
 * The counter keys for one degraded read at `where`: `degraded:<where>` always, and `error:<cause>`
 * beside it when the cause is named. Never a served-error key: the caller was answered.
 */
export function degradedReadKeys(where: string, cause: DegradedCause | null): string[] {
  return cause ? [`degraded:${where}`, `error:${cause}`] : [`degraded:${where}`];
}

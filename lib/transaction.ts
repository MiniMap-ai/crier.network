/**
 * Transactions on a connection reserved for them, for a client that never pipelines
 * (docs/metrics.md, "When a counter is real"). postgres.js's own `sql.begin` cannot run there.
 *
 * Like lib/db-timeout.ts, this module has no imports, so the ordering below is tested without a
 * database; lib/db.ts hands in how a connection is reserved.
 */

/** What this module needs from a postgres.js reserved client. */
export type ReservedClient = {
  unsafe(statement: string): PromiseLike<unknown>;
  release(): void;
};

// postgres.js's codes for a connection it has dropped, and Node's errno names for a socket that
// failed under it (ECONNRESET, EPIPE). Never an SQLSTATE: the server sent that on a live connection.
const SOCKET_GONE = /^(CONNECTION_(CLOSED|DESTROYED|ENDED)|E[A-Z]{3,})$/;

/** True when `error` says the connection's socket is gone, so nothing more can be sent on it. */
export function socketGone(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && SOCKET_GONE.test(code);
}

/**
 * Run `fn` between BEGIN and COMMIT on one reserved connection and return its value. On any error,
 * including a failed BEGIN or COMMIT, sends ROLLBACK, ignores its failure, and rethrows the original
 * error; `fn` is not called when BEGIN fails. `fn` must await each statement before it sends the
 * next, wait on nothing but its statements, and not keep `tx` after it settles.
 *
 * The connection goes back to the pool when this settles, unless an error says its socket is gone:
 * postgres.js 3.4.9 writes to a closed reserved connection's null socket, an uncaught TypeError, so
 * nothing more is sent on it, and a release would put the closed connection back among the open
 * ones. A socket that closes while `fn` waits on something else goes unseen, hence that rule.
 */
export async function runTransaction<C extends ReservedClient, T>(reserve: () => Promise<C>, fn: (tx: C) => Promise<T>): Promise<T> {
  const tx = await reserve();
  let gone = false;
  try {
    await tx.unsafe("begin");
    const result = await fn(tx);
    await tx.unsafe("commit");
    return result;
  } catch (error) {
    gone = socketGone(error);
    if (!gone) await Promise.resolve(tx.unsafe("rollback")).catch((rollbackError) => { gone = socketGone(rollbackError); });
    throw error;
  } finally {
    if (!gone) tx.release();
  }
}

/**
 * What `meta.board` is allowed to say. docs/scenarios.md (scenario 2) has the contract: the counts
 * carry `as_of`, a value older than BOARD_MAX_AGE_MS is never served, and with nothing young enough
 * the block is left out rather than filled with zeros.
 *
 * No imports, so tests can load it.
 */

export type BoardStats = {
  active_posts: number;
  publishers: number;
  launched: string;
  posts_today: number;
  /** ISO time the counts were taken. */
  as_of: string;
};

/** The oldest counts `meta.board` may carry. */
export const BOARD_MAX_AGE_MS = 15 * 60_000;
/** How long a process reuses counts it already holds before asking the cache again. */
export const BOARD_REUSE_MS = 30_000;

export type LastKnownOpts = {
  maxAgeMs: number;
  reuseMs: number;
  /** The read failed; the caller is handed the last-known counts if they are young enough. */
  onFailed?: (e: unknown) => void;
  now?: () => number;
};

const ageMs = (b: BoardStats, now: number) => {
  const t = Date.parse(b.as_of);
  return Number.isNaN(t) || t > now ? Infinity : now - t;
};

/**
 * Wrap `read` so it never rejects: it resolves to the youngest counts this process has seen, or
 * undefined when it has none within `maxAgeMs`. Concurrent callers share one read, and after a
 * read, failed or not, the next starts no sooner than `reuseMs` later, so a failing database costs
 * one wait per process per `reuseMs` rather than one per request.
 */
export function lastKnownBoard(read: () => Promise<BoardStats>, opts: LastKnownOpts): () => Promise<BoardStats | undefined> {
  const now = opts.now ?? Date.now;
  let last: BoardStats | undefined;
  let readAt = -Infinity;
  let pending: Promise<void> | undefined;
  const young = () => (last && ageMs(last, now()) <= opts.maxAgeMs ? last : undefined);
  const refresh = async () => {
    try {
      const b = await read();
      if (!last || ageMs(b, now()) <= ageMs(last, now())) last = b;
    } catch (e) {
      opts.onFailed?.(e);
    } finally {
      readAt = now();
      pending = undefined;
    }
  };
  return async () => {
    if (now() - readAt >= opts.reuseMs) await (pending ??= refresh());
    return young();
  };
}

/** The size of the board, as `meta.board` carries it. No imports, so tests can load it. */
export type BoardStats = {
  active_posts: number;
  publishers: number;
  launched: string;
  posts_today: number;
};

/**
 * `read`, with each answer kept for `ttlMs` in this process. A failed read resolves undefined, after
 * `onFail` sees the error: never zeros and never an older answer, because a caller that does not know
 * the size leaves it out rather than report a wrong one. Never rejects.
 */
export function boardReader(read: () => Promise<BoardStats>, onFail: (e: unknown) => void, ttlMs: number): () => Promise<BoardStats | undefined> {
  let kept: { at: number; stats: BoardStats } | undefined;
  return async () => {
    if (kept && Date.now() - kept.at < ttlMs) return kept.stats;
    try {
      kept = { at: Date.now(), stats: await read() };
      return kept.stats;
    } catch (e) {
      onFail(e);
      return undefined;
    }
  };
}

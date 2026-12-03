/**
 * A text search's database legs, and what it answers with when one is slow or fails: a lost
 * candidate leg costs ranking quality, a lost hydrate costs the post bodies, and neither costs the
 * answer (docs/scenarios.md, scenario 21). No imports, so tests can load it; lib/search.ts wires it
 * to the real statements and lib/db-timeout.ts's `share` and `startable`.
 */

/** A search's whole database allowance, from the route's first statement to its last. */
export const SEARCH_DB_MS = 8000;
/** Each read that gates a search (limiter, ceiling, key lookup). All three can fail open. */
export const GATE_CAP_MS = 1500;
/** Full-text and semantic candidates, each. Semantic's tail runs to seconds; this is what it may cost. */
export const CANDIDATE_CAP_MS = 3000;
export const TRIGRAM_CAP_MS = 1500;
/** Held back from every candidate leg for hydrate, the leg without which there are no posts. */
export const HYDRATE_RESERVE_MS = 2000;

/** Trigram matching runs only when full-text found fewer than this. */
const TRIGRAM_WHEN_FEWER_THAN = 5;
/** Reciprocal rank fusion's constant, and the trigram list's weight against the other two. */
const RRF_K = 60;
const TRIGRAM_WEIGHT = 0.5;

/** How a degraded or partial search reads to an agent: the MCP tool and the OpenAPI document say this. */
export const PARTIAL_SEARCH =
  "When Crier's database is slow a search still answers. meta.degraded, when present, names what it ran without (semantic, full_text, trigram, hydrate). " +
  "meta.partial is on every search response: true means the posts it matched could not be read in time, so the result list is empty and meta.unfetched holds their ids and urls in rank order. " +
  "A partial answer is not an empty one and has no next_cursor: retry shortly, or read each post from its url.";

/** The legs a search can answer without. Names are public: they are `meta.degraded`'s values. */
export type Leg = "semantic" | "full_text" | "trigram" | "hydrate";

type Wait = { ms: number; label: string; ownClient?: boolean };
type Ids = { id: string }[];

export type LegRunners<R> = {
  /** The query's vector, or null; `failed` when the embedding service failed. Must not reject. */
  embed: () => Promise<{ vec: number[] | null; failed: boolean }>;
  fullText: (w: Wait) => Promise<Ids>;
  semantic: (vec: number[], w: Wait) => Promise<Ids>;
  trigram: (w: Wait) => Promise<Ids>;
  hydrate: (ids: string[], w: Wait) => Promise<R[]>;
};

export type LegDeps = {
  /** A wait for one leg out of the search's budget: lib/db-timeout's `share` over it. */
  at: (label: string, opts: { capMs?: number; reserveMs?: number }) => Wait;
  /** Is the wait long enough to start a read with: lib/db-timeout's `startable`. */
  startable: (w: Wait) => boolean;
  isDbFailure: (e: unknown) => boolean;
  /** A leg was lost: with the database's error, or with none when it was never started. */
  onLost: (leg: Leg, error?: unknown) => void;
  /** The caller can tell its reader an answer is partial, so hydrate may be lost too. */
  allowPartial: boolean;
  /** The error thrown when a read the caller cannot do without has no time to start. */
  outOfTime: (label: string) => Error;
  /** The most candidates fused and hydrated. */
  pool: number;
};

/**
 * `ids` is the fused ranking. `rows` is null when hydrate was lost, which only an `allowPartial`
 * caller sees; otherwise it holds the rows found for `ids`, unordered. `lost` names the legs the
 * database lost; an embedding failure is `embedFailed` instead, counted on its own.
 */
export type Hybrid<R> = { ids: string[]; rows: R[] | null; lost: Leg[]; embedFailed: boolean };

/**
 * Run the candidate legs, fuse them and hydrate the result. A leg is skipped when its share of the
 * budget is too short to start, and dropped when the database fails it; a failure that is not the
 * database's (a bad statement) is rethrown. If every candidate leg is lost there is nothing to rank,
 * and the first database error, or `outOfTime`, is thrown.
 *
 * The embedding is awaited only until the candidate legs' window closes: past that, semantic is
 * skipped and the embed request is left to end on its own timer.
 */
export async function runHybrid<R>(run: LegRunners<R>, d: LegDeps): Promise<Hybrid<R>> {
  const lost: Leg[] = [];
  let firstError: unknown;
  const drop = (leg: Leg, e?: unknown) => {
    if (e !== undefined) firstError ??= e;
    lost.push(leg);
    d.onLost(leg, e);
  };
  const attempt = async <T>(leg: Leg, w: Wait, go: (w: Wait) => Promise<T>): Promise<T | null> => {
    if (!d.startable(w)) { drop(leg); return null; }
    try {
      return await go(w);
    } catch (e) {
      if (!d.isDbFailure(e)) throw e;
      drop(leg, e);
      return null;
    }
  };
  const candidate = (capMs: number) => ({ capMs, reserveMs: HYDRATE_RESERVE_MS });

  const embedding = run.embed();
  const fts = attempt("full_text", d.at("search:fts", candidate(CANDIDATE_CAP_MS)), run.fullText);
  const sem = (async (): Promise<{ rows: Ids | null; failed: boolean }> => {
    const e = await settledWithin(embedding, d.at("search:embed", { reserveMs: HYDRATE_RESERVE_MS }).ms);
    if (!e) { drop("semantic"); return { rows: null, failed: false }; }
    const vec = e.vec;
    if (!vec) return { rows: null, failed: e.failed };
    return { rows: await attempt("semantic", d.at("search:semantic", candidate(CANDIDATE_CAP_MS)), (w) => run.semantic(vec, w)), failed: false };
  })();
  const [ftsRows, semantic] = await Promise.all([fts, sem]);
  const trgRows = (ftsRows?.length ?? 0) < TRIGRAM_WHEN_FEWER_THAN
    ? await attempt("trigram", d.at("search:trigram", candidate(TRIGRAM_CAP_MS)), run.trigram)
    : [];

  if (ftsRows === null && semantic.rows === null && trgRows === null) throw firstError ?? d.outOfTime("search:candidates");
  const ids = fuse([ftsRows, semantic.rows, trgRows], d.pool);
  if (ids.length === 0) return { ids, rows: [], lost, embedFailed: semantic.failed };

  const w = d.at("search:hydrate", {});
  if (!d.allowPartial) {
    if (!d.startable(w)) throw d.outOfTime(w.label);
    return { ids, rows: await run.hydrate(ids, w), lost, embedFailed: semantic.failed };
  }
  return { ids, rows: await attempt("hydrate", w, (w2) => run.hydrate(ids, w2)), lost, embedFailed: semantic.failed };
}

/** A post a partial search matched but did not read. */
export type Unfetched = { id: string; url: string };
type Completeness = { degraded: Leg[]; unfetched: Unfetched[] };

/** Did the search lose the posts it matched? Then it is partial, whatever else it carries. */
export function isPartial(r: Completeness): boolean {
  return r.unfetched.length > 0;
}

/**
 * What a search response says about how complete it is, beside `ranking`: `partial` on every
 * response, `degraded` and `unfetched` only when they have something in them.
 */
export function completenessMeta(r: Completeness): { partial: boolean; degraded?: Leg[]; unfetched?: Unfetched[] } {
  return { partial: isPartial(r), ...(r.degraded.length ? { degraded: r.degraded } : {}), ...(isPartial(r) ? { unfetched: r.unfetched } : {}) };
}

/** Reciprocal rank fusion of full-text, semantic and trigram candidates; a lost list is null. */
export function fuse(lists: (Ids | null)[], pool: number): string[] {
  const score = new Map<string, number>();
  lists.forEach((list, li) => {
    const weight = li === 2 ? TRIGRAM_WEIGHT : 1;
    list?.forEach((r, i) => score.set(r.id, (score.get(r.id) ?? 0) + weight / (RRF_K + i + 1)));
  });
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, pool);
}

/** `p`'s value if it settles within `ms`, else undefined. `p` must not reject. */
function settledWithin<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

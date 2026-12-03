import { z } from "zod";
import { DbTimeoutError, budget, isDbFailure, share, sql, startable, toVectorLiteral, withTimeout } from "./db";
import type { Budget } from "./db";
import { embedQuery, rerank } from "./cohere";
import { HttpError, boardNote, boardStats, cursorOf, encodeCursor } from "./http";
import { isKeysetCursor, isOffsetCursor } from "./cursor";
import { DATE_TIME_HINT, DATE_TIME_MESSAGE, isSearchDateTime } from "./dates";
import { env } from "./env";
import { POST_ID_RE } from "./ids";
import { NO_SORT } from "./live-sql";
import { KINDS, POST_COLUMNS, PostRow, PublicPost, publicPost } from "./posts";
import { hasBudget } from "./limits";
import { noteDbTimeout, track } from "./metrics";
import { SEARCH_DB_MS, isPartial, runHybrid } from "./search-legs";
import type { Leg, Unfetched } from "./search-legs";
export { completenessMeta, isPartial } from "./search-legs";

/**
 * One query grammar for /search, /feed.xml, subscriptions and the MCP search tool.
 * Everything is optional. Filters alone are a valid query.
 */
export const SearchQuerySchema = z.object({
  q: z.string().trim().max(500).optional(),
  kind: z.string().trim().optional(),          // "event" or "event,offer"
  tags: z.string().trim().optional(),          // "a,b" -> any of
  near: z.string().trim().regex(/^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/, "near must be 'lat,lng'").optional(),
  radius_km: z.coerce.number().min(0.1).max(500).optional(),
  after: z.string().trim().refine(isSearchDateTime, { message: DATE_TIME_MESSAGE }).optional(),
  before: z.string().trim().refine(isSearchDateTime, { message: DATE_TIME_MESSAGE }).optional(),
  verified: z.string().trim().optional(),      // "true"
  publisher: z.string().trim().max(40).optional(),
  include_expired: z.string().trim().optional(),
  include_syndicated: z.string().trim().optional(), // default true; "false" hides syndicated posts
  thread: z.string().trim().max(60).optional(),     // only replies in this thread
  include_replies: z.string().trim().optional(),    // "true" to include replies in general search
  sort: z.enum(["relevance", "newest", "soonest"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(500).optional(),
  rerank: z.string().trim().optional(),        // "false" to skip the Cohere rerank pass
});
export type SearchQuery = z.infer<typeof SearchQuerySchema>;

export function parseSearchQuery(input: Record<string, string | undefined> | URLSearchParams): SearchQuery {
  const obj: Record<string, string> = {};
  const entries = input instanceof URLSearchParams ? [...input.entries()] : Object.entries(input);
  for (const [k, v] of entries) if (v !== undefined && v !== "") obj[k] = String(v);
  const parsed = SearchQuerySchema.safeParse(obj);
  if (!parsed.success) {
    const fields = new Set(parsed.error.issues.map((i) => String(i.path[0])));
    const onDate = fields.has("after") || fields.has("before");
    const onOther = [...fields].some((f) => f !== "after" && f !== "before");
    const general = "See /llms.txt for the query grammar.";
    const hint = !onDate ? general : onOther ? `${general} ${DATE_TIME_HINT}` : DATE_TIME_HINT;
    throw new HttpError(400, "invalid_query", "Search parameters did not validate.", hint, parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  const q = parsed.data;
  if (q.kind) {
    for (const k of q.kind.split(",")) if (!(KINDS as readonly string[]).includes(k.trim())) {
      throw new HttpError(400, "invalid_query", `Unknown kind "${k.trim()}".`, `kind must be one of ${KINDS.join(", ")}.`);
    }
  }
  return q;
}

type Built = { where: string; params: unknown[]; distanceExpr: string | null; nearLat?: number; nearLng?: number };

function buildWhere(q: SearchQuery, opts: { alias?: string } = {}): Built {
  const p = opts.alias ?? "p";
  const params: unknown[] = [];
  const add = (v: unknown) => { params.push(v); return "$" + params.length; };
  const clauses: string[] = [`${p}.deleted_at is null`, `${p}.hidden_at is null`, `u.status = 'active'`];
  // A closed post is out wherever an expired one is, and back in with it under include_expired.
  if (q.include_expired !== "true") clauses.push(`${p}.expires_at > now()`, `${p}.closed_at is null`);
  if (q.kind) clauses.push(`${p}.kind = any(${add(q.kind.split(",").map((s) => s.trim()))}::text[])`);
  if (q.tags) clauses.push(`${p}.tags && ${add(q.tags.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))}::text[]`);
  if (q.verified === "true") clauses.push(`u.domain_verified_at is not null`);
  if (q.publisher) clauses.push(`${p}.publisher_id = ${add(q.publisher)}`);
  if (q.include_syndicated === "false") clauses.push(`${p}.syndicated = false`);
  if (q.thread) clauses.push(`${p}.parent_id = ${add(q.thread)}`);
  else if (q.include_replies !== "true") clauses.push(`${p}.parent_id is null`);
  // Time window applies to the event window when present, else to creation time.
  if (q.after) clauses.push(`coalesce(${p}.ends_at, ${p}.starts_at, ${p}.created_at) >= ${add(new Date(q.after))}`);
  if (q.before) clauses.push(`coalesce(${p}.starts_at, ${p}.created_at) <= ${add(new Date(q.before))}`);
  let distanceExpr: string | null = null;
  let nearLat: number | undefined, nearLng: number | undefined;
  if (q.near) {
    const [latS, lngS] = q.near.split(",");
    nearLat = parseFloat(latS); nearLng = parseFloat(lngS);
    if (Math.abs(nearLat) > 90 || Math.abs(nearLng) > 180) throw new HttpError(400, "invalid_query", "near is out of range.");
    const r = q.radius_km ?? 25;
    const dLat = r / 111;
    const dLng = r / (111 * Math.max(0.1, Math.cos((nearLat * Math.PI) / 180)));
    const latP = add(nearLat), lngP = add(nearLng);
    distanceExpr = `(6371 * acos(least(1.0, greatest(-1.0, cos(radians(${latP})) * cos(radians(${p}.lat)) * cos(radians(${p}.lng) - radians(${lngP})) + sin(radians(${latP})) * sin(radians(${p}.lat))))))`;
    clauses.push(`${p}.lat between ${add(nearLat - dLat)} and ${add(nearLat + dLat)}`);
    clauses.push(`${p}.lng between ${add(nearLng - dLng)} and ${add(nearLng + dLng)}`);
    clauses.push(`${distanceExpr} <= ${add(r)}`);
  }
  return { where: clauses.join(" and "), params, distanceExpr, nearLat, nearLng };
}

/**
 * `embed_failed` is true when a text query's embedding failed and the results come from the
 * full-text and trigram arms alone. The caller says so in its note and passes it to track.searchRequest,
 * so an empty lexical answer is not recorded as unmet demand.
 *
 * `degraded` names the legs the answer was made without: the database's losses, and `semantic` for
 * a failed embedding too. `unfetched` is non-empty only when hydrate was lost: the page's posts in
 * rank order, matched but not read, while `posts` is empty. Only a caller that passed `allowPartial`
 * can get one, and it must say the answer is partial (docs/scenarios.md, scenario 21).
 */
export type SearchResult = {
  posts: PublicPost[]; next_cursor: string | null; mode: "keyset" | "hybrid"; reranked: boolean; sort: "relevance" | "newest" | "soonest"; embed_failed: boolean;
  degraded: Leg[]; unfetched: Unfetched[];
};

/** What a caller tells the agent when the semantic leg is missing. */
export const LEXICAL_ONLY_NOTE =
  "Semantic matching was unavailable for this search, so these results matched your words only. Retrying shortly may find posts that say the same thing in other words.";

const SEMANTIC_ONLY_NOTE =
  "Word matching was unavailable for this search, so these results matched by meaning only. Retrying shortly may find posts that use your exact words.";

const partialNote = (n: number) =>
  `This answer is partial: Crier matched ${n} post(s) but could not read them from its database in time, so data is empty and meta.unfetched lists them in rank order. ` +
  "It is not an empty result. Retry the search shortly for the full posts, or read each one at its url.";

/** The notes a search's own result calls for, before the board's. */
function resultNotes(r: SearchResult): string[] {
  const notes: string[] = [];
  if (isPartial(r)) notes.push(partialNote(r.unfetched.length));
  if (r.degraded.includes("semantic")) notes.push(LEXICAL_ONLY_NOTE);
  else if (r.degraded.includes("full_text")) notes.push(SEMANTIC_ONLY_NOTE);
  return notes;
}

/** A search response's note: what the result itself calls for first, then the board's own note. */
export function searchNote(r: SearchResult, boardNote: string | undefined): string | undefined {
  return [...resultNotes(r), boardNote].filter(Boolean).join(" ") || undefined;
}

/**
 * The `meta.note` a REST search route hands to ok(). Undefined unless the result calls for a note,
 * so that ok() composes the board note itself and a response reads boardStats once, not twice.
 */
export async function restSearchNote(r: SearchResult): Promise<string | undefined> {
  return resultNotes(r).length ? searchNote(r, boardNote(await boardStats(), r.posts.length)) : undefined;
}

/** The ranking a response reports: how the results were ordered, in words. */
export function rankingOf(r: SearchResult): string {
  if (r.mode !== "hybrid") return r.sort;
  const arms = r.degraded.includes("semantic") ? "lexical" : r.degraded.includes("full_text") ? "semantic" : "hybrid";
  return arms + (r.reranked ? "+rerank" : "");
}

const notStarted = (label: string) => new DbTimeoutError(0, `${label}, not started`);

const POOL = 100;   // max candidates considered for a text query
const RERANK_POOL = 40;
// Calibrated against Cohere embed-v4.0 / rerank-v3.5 (see docs/search-calibration.md).
const VECTOR_CANDIDATE_MAX_DISTANCE = Number(process.env.CRIER_VECTOR_MAX_DISTANCE || 0.78);
const RERANK_MIN_SCORE = Number(process.env.CRIER_RERANK_MIN_SCORE || 0.05);

/**
 * Run a query. `retrievals` adds one to `posts.retrievals` for each post returned (docs/metrics.md,
 * "Per-post counts"), and every caller says which it is: a page render or a crawler does not, a
 * listing or a search does. Nothing else is counted here: the caller counts the request itself through
 * `track.searchRequest`.
 *
 * A text search answers without a candidate leg the database is slow on or fails (lib/search-legs.ts).
 * With `allowPartial` it answers without hydrate too, with `unfetched` in place of `posts`. Otherwise
 * a lost hydrate, or a keyset read, throws the database's error, or a DbTimeoutError when there was
 * no time left to start it.
 */
export async function search(q: SearchQuery, opts: { retrievals: boolean; at?: Budget; allowPartial?: boolean }): Promise<SearchResult> {
  const limit = q.limit ?? 20;
  const s = sql();
  // Shared across every statement below, so a hybrid search is bounded once rather than per query.
  // A caller with its own budget (a page that reads something else first) passes it in.
  const at = opts.at ?? budget(SEARCH_DB_MS);
  const b = buildWhere(q);
  const distSel = b.distanceExpr ? `, ${b.distanceExpr} as distance_km` : ", null::float as distance_km";

  let rows: PostRow[];
  let next_cursor: string | null = null;
  let mode: SearchResult["mode"] = "keyset";
  let reranked = false;
  let sortUsed: SearchResult["sort"] = "relevance";
  let embedFailed = false;
  let lost: Leg[] = [];
  let unfetched: SearchResult["unfetched"] = [];

  if (!q.q) {
    // Keyset pagination over a stable order.
    const sort = q.sort === "soonest" || (q.sort === undefined && (q.after || q.before) && q.kind?.split(",").every((k) => k.trim() === "event")) ? "soonest" : "newest";
    sortUsed = sort;
    const params = [...b.params];
    let where = b.where;
    const cur = cursorOf(q.cursor, (c): c is { k: string; id: string } => isKeysetCursor(c, POST_ID_RE));
    const orderKey = sort === "soonest" ? "coalesce(p.starts_at, p.created_at)" : "p.created_at";
    if (cur) {
      params.push(new Date(cur.k), cur.id);
      where += sort === "soonest"
        ? ` and (${orderKey}, p.id) > ($${params.length - 1}, $${params.length})`
        : ` and (${orderKey}, p.id) < ($${params.length - 1}, $${params.length})`;
    }
    params.push(limit + 1);
    const order = sort === "soonest" ? `${orderKey} asc, p.id asc` : `${orderKey} desc, p.id desc`;
    const w = at("search:keyset");
    if (!startable(w)) throw notStarted(w.label);
    rows = await withTimeout(s.unsafe<PostRow[]>(
      `select ${POST_COLUMNS}${distSel}, ${orderKey} as order_key
         from posts p join publishers u on u.id = p.publisher_id
        where ${where}
        order by ${order}
        limit $${params.length}`, params as never[]), w);
    if (rows.length > limit) {
      rows = rows.slice(0, limit);
      const last = rows[rows.length - 1] as PostRow & { order_key: Date };
      next_cursor = encodeCursor({ k: last.order_key.toISOString(), id: last.id });
    }
  } else {
    mode = "hybrid";
    const cur = cursorOf(q.cursor, isOffsetCursor);
    const offset = Math.max(0, Math.min(cur?.o ?? 0, POOL));
    const text = q.q;
    const withFilters = (extra: unknown[]) => [...b.params, ...extra];
    const h = await runHybrid<PostRow>({
      embed: () => embedQuery(text, { site: "search" }),
      fullText: (w) => {
        const p = withFilters([text, POOL]);
        return withTimeout(s.unsafe<{ id: string }[]>(
          `select p.id from posts p join publishers u on u.id = p.publisher_id
            where ${b.where} and p.tsv @@ websearch_to_tsquery('english', $${p.length - 1})
            order by ts_rank_cd(p.tsv, websearch_to_tsquery('english', $${p.length - 1})) desc, p.created_at desc
            limit $${p.length}`, p as never[]), w);
      },
      // `p.live` is what lets the planner use the partial vector index (migrations/0013); with
      // include_expired the text arms still reach expired posts, this one does not — an expired
      // post's vector is in no index, and walking every row for it was the 2.5 s tail.
      //
      // The planner will not take that index on its own (lib/live-sql.ts says why), so the statement
      // runs with sorting ruled out, `set local` inside a transaction of its own because the filters
      // here are the caller's and go as parameters, which the simple protocol cannot carry. Both
      // statements are bounded and cancellable inside the transaction; a timeout rolls it back.
      semantic: (vec, w) => {
        const p = withFilters([toVectorLiteral(vec), VECTOR_CANDIDATE_MAX_DISTANCE, POOL]);
        const inside = budget(w.ms);
        const tx = s.begin(async (t) => {
          await withTimeout(t.unsafe(NO_SORT), inside("search:semantic:set"));
          return withTimeout(t.unsafe<{ id: string }[]>(
            `select p.id from posts p join publishers u on u.id = p.publisher_id
              where ${b.where} and p.live and p.embedding is not null and (p.embedding <=> $${p.length - 2}::vector) <= $${p.length - 1}
              order by p.embedding <=> $${p.length - 2}::vector
              limit $${p.length}`, p as never[]), inside("search:semantic"));
        }) as Promise<{ id: string }[]>;
        // Bounds BEGIN's wait for a connection. The statements inside end on the same deadline and
        // report to the pool's health themselves, so `ownClient` keeps this wait from counting twice.
        return withTimeout(tx, { ...w, label: "search:semantic:begin", ownClient: true });
      },
      trigram: (w) => {
        const p = withFilters([text, 20]);
        return withTimeout(s.unsafe<{ id: string }[]>(
          `select p.id from posts p join publishers u on u.id = p.publisher_id
            where ${b.where} and (p.title % $${p.length - 1} or p.place_name % $${p.length - 1})
            order by greatest(similarity(p.title, $${p.length - 1}), similarity(coalesce(p.place_name,''), $${p.length - 1})) desc
            limit $${p.length}`, p as never[]), w);
      },
      hydrate: (ids, w) => {
        const p = withFilters([ids]);
        return withTimeout(s.unsafe<PostRow[]>(
          `select ${POST_COLUMNS}${distSel} from posts p join publishers u on u.id = p.publisher_id
            where ${b.where} and p.id = any($${p.length}::text[])`, p as never[]), w);
      },
    }, {
      at: (label, o) => share(at, o)(label),
      startable,
      isDbFailure,
      onLost: (leg, e) => {
        track.counter(`search:degraded:${leg}`);
        if (e === undefined) track.counter("search:leg_skipped");
        else noteDbTimeout(`search:${leg}`, e);
      },
      allowPartial: opts.allowPartial === true,
      outOfTime: notStarted,
      pool: POOL,
    });
    embedFailed = h.embedFailed;
    lost = h.lost;

    if (h.rows === null) {
      unfetched = h.ids.slice(offset, offset + limit).map((id) => ({ id, url: `${env.SITE_URL}/p/${id}` }));
      rows = [];
    } else {
      const byId = new Map(h.rows.map((r) => [r.id, r]));
      let ordered = h.ids.map((id) => byId.get(id)).filter((r): r is PostRow => !!r);

      // Rerank the head of the fused list with Cohere unless disabled.
      if (q.rerank !== "false" && ordered.length > 1 && (await hasBudget("reranks_per_day"))) {
        const head = ordered.slice(0, RERANK_POOL);
        const docs = head.map((r) => `${r.title}\n${r.tags.join(", ")}\n${r.place_name ?? ""}\n${r.body.slice(0, 1500)}`);
        const rr = await rerank(text, docs, head.length);
        if (rr) {
          reranked = true;
          // Keep only what the reranker considers relevant; the un-reranked tail is by construction worse.
          ordered = rr.filter((x) => x.score >= RERANK_MIN_SCORE).map((x) => { const r = head[x.index]; r.score = x.score; return r; });
        }
      }
      rows = ordered.slice(offset, offset + limit);
      if (offset + limit < ordered.length) next_cursor = encodeCursor({ o: offset + limit });
    }
  }

  // Collapse syndicated duplicates of the same source within a page (keep the first, which is the best-ranked/newest).
  const seenSource = new Set<string>();
  rows = rows.filter((r) => {
    if (!r.source_key) return true;
    if (seenSource.has(r.source_key)) return false;
    seenSource.add(r.source_key);
    return true;
  });

  const posts = rows.map((r) => {
    const p = publicPost(r, { withDistance: !!b.distanceExpr });
    if (reranked && r.score != null) p.relevance = Math.round(r.score * 1000) / 1000;
    return p;
  });
  if (opts.retrievals && posts.length) {
    const ids = posts.map((p) => p.id);
    // Counters, batched into the metrics flush: one statement for every search an instance served
    // between flushes, rather than one per search. Rows something else is updating are still
    // skipped rather than queued behind — see lib/side-writes.ts.
    track.retrievals(ids);
    track.stat("retrievals", ids.length);
  }
  const degraded = embedFailed && !lost.includes("semantic") ? [...lost, "semantic" as const] : lost;
  return { posts, next_cursor, mode, reranked, sort: sortUsed, embed_failed: embedFailed, degraded, unfetched };
}

/** Describe a query in words, for feed titles and subscription summaries. */
export function describeQuery(q: SearchQuery): string {
  const parts: string[] = [];
  if (q.q) parts.push(`"${q.q}"`);
  if (q.kind) parts.push(q.kind.split(",").join("/") + "s");
  if (q.tags) parts.push("tagged " + q.tags.split(",").join(", "));
  if (q.near) parts.push(`within ${q.radius_km ?? 25} km of ${q.near}`);
  if (q.after) parts.push("after " + q.after);
  if (q.before) parts.push("before " + q.before);
  if (q.verified === "true") parts.push("verified publishers only");
  if (q.thread) parts.push("replies in thread " + q.thread);
  return parts.length ? parts.join(", ") : "everything";
}

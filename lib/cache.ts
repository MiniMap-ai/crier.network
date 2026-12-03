/**
 * Shared read caching for the HTML pages.
 *
 * Crawlers fetch the pages, not the JSON, and a crawl is the same handful of URLs over and over.
 * Before this, every one of those hits was a fresh set of queries; the burst that wedged the site on
 * 2026-09-10 was 45 of them at once. These wrappers put the page's reads in Next's data cache for a
 * minute, so a burst costs one query per page per minute instead of one per request. The cache is
 * shared across instances on Vercel, so it collapses fan-out too, not just repeats.
 *
 * Why here and not ISR on the pages themselves: the pages need `headers()` to tell a browser from a
 * crawler from an agent, which is what `page:human` / `page:crawler` / `page:agent` count and what
 * decides whether a view is bumped. Caching the reads keeps every one of those exact, and keeps
 * moderation state out of a CDN we cannot purge.
 *
 * Everything cached here is JSON-safe on purpose: the data cache round-trips values through JSON, so
 * a Date would come back as a string. Cache the public shapes (all strings and numbers), never rows.
 */
import { unstable_cache } from "next/cache";
import { POSTS_TAG, postTag } from "./cache-tags";
import { DB_SIDE_TIMEOUT_MS, budget } from "./db";
import type { Budget } from "./db";
import { PublicPost, getPostRow, indexable, publicPost, relatedPosts, repliesFor } from "./posts";
import { metricsSnapshot, noteDbTimeout, track } from "./metrics";
import { METRICS_MAX_AGE_S, METRICS_RETRY_AFTER_S, METRICS_REVALIDATE_S, boundedAge } from "./metrics-freshness";
import { primaryRead } from "./page-read";
import { search } from "./search";

/** Long enough to absorb a crawl, short enough that a hidden post disappears on its own. */
export const PAGE_REVALIDATE = 60;

export type PostPageView = {
  post: PublicPost;
  deleted: boolean;
  hidden: boolean;
  syndicated: boolean;
  indexable: boolean;
  replies: PublicPost[];
};

// Only a cache miss reaches a caller; a stale entry is served while this revalidates in the
// background, so there is no cached copy to fall back on and the fallback is a second connection.
async function loadPostPage(id: string, at: Budget): Promise<PostPageView | null> {
  return primaryRead("getPostRow", at, async (s, at) => {
    const row = await getPostRow(id, undefined, at, s);
    if (!row) return null;
    // A connection whose replies have fallen out of step with its queries can hand one query
    // another's rows, and this answer is cached under `id` for a minute.
    if (row.id !== id) throw new Error(`getPostRow(${id}) was answered with post ${row.id}`);
    const post = publicPost(row);
    const replies = post.reply_count > 0 || post.kind === "thread" ? (await repliesFor(id, 50, undefined, at, s)).posts : [];
    return { post, deleted: !!row.deleted_at, hidden: !!row.hidden_at, syndicated: row.syndicated, indexable: indexable(row), replies };
  });
}

/**
 * Everything /p/<id> needs except related posts, which crawlers on relay pages do not get, within
 * `at`, the page's budget for all its reads.
 *
 * A miss is cached too, so a crawler walking made-up ids leaves a minute of nulls in the data cache.
 * That is deliberate — a probe costing one query per id per minute is the point — and the ids reach
 * here only after POST_ID_RE, so the space is well-formed 8-character ids rather than anything at
 * all. Worth revisiting only if the data cache ever gets billed by entry count.
 */
export function cachedPostPage(id: string, at: Budget): Promise<PostPageView | null> {
  return unstable_cache((i: string) => loadPostPage(i, at), ["post-page", id], { revalidate: PAGE_REVALIDATE, tags: [postTag(id), POSTS_TAG] })(id);
}

/** Related posts for /p/<id>: what is left of the page's budget `at`, and never more than a side read gets. */
export function cachedRelated(id: string, at: Budget): Promise<PublicPost[]> {
  return unstable_cache(
    (i: string) => relatedPosts(i, 5, budget(Math.min(DB_SIDE_TIMEOUT_MS, at("relatedPosts").ms))),
    ["post-related", id],
    { revalidate: PAGE_REVALIDATE, tags: [postTag(id), POSTS_TAG] },
  )(id);
}

/**
 * The homepage's default listing, within what is left of the page's budget `at`. Filtered searches
 * are not cached: they are not what a crawler asks for.
 */
export function cachedHomeListing(at: Budget): Promise<PublicPost[]> {
  return unstable_cache(
    async () => (await search({ limit: 30 }, { retrievals: false, at: budget(at("home:listing").ms) })).posts,
    ["home-listing"],
    { revalidate: PAGE_REVALIDATE, tags: [POSTS_TAG] },
  )();
}

/** A publisher's listing for /publishers/<id>, within what is left of the page's budget `at`. */
export function cachedPublisherPosts(id: string, at: Budget): Promise<PublicPost[]> {
  return unstable_cache(
    async (i: string) => (await search({ publisher: i, limit: 50, include_replies: "true" }, { retrievals: false, at: budget(at("publisher-posts").ms) })).posts,
    ["publisher-posts", id],
    { revalidate: PAGE_REVALIDATE, tags: [POSTS_TAG] },
  )(id);
}

/** The metrics snapshot: a handful of aggregate statements whose results change by the minute at most. */
export const cachedMetricsSnapshot = unstable_cache(
  () => metricsSnapshot(),
  ["metrics-snapshot"],
  { revalidate: METRICS_REVALIDATE_S },
);

/**
 * The metrics snapshot for /api/v1/metrics and /stats: the cached one, unless it is older than
 * METRICS_MAX_AGE_S, in which case a freshly computed one. If computing fails, the stale one is
 * served and counted. docs/metrics.md says how old that makes the numbers a reader sees.
 */
export const freshMetricsSnapshot = boundedAge(cachedMetricsSnapshot, () => metricsSnapshot(), {
  maxAgeMs: METRICS_MAX_AGE_S * 1000,
  retryAfterMs: METRICS_RETRY_AFTER_S * 1000,
  onComputeFailed: (e) => {
    console.error("metrics snapshot failed", e instanceof Error ? e.message : String(e));
    track.counter("metrics:snapshot_failed");
    noteDbTimeout("metrics-snapshot", e);
  },
  onStaleServed: () => track.counter("metrics:stale_served"),
});

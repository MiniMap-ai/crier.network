import { clientIp, corsPreflight, handler, ok, rateLimit, readJson } from "@/lib/http";
import { track } from "@/lib/metrics";
import { optionalPublisher } from "@/lib/publishers";
import { PostInputSchema, createPost } from "@/lib/posts";
import { requirePublisher } from "@/lib/publishers";
import { parseSearchQuery, restSearchNote, search } from "@/lib/search";
import { env } from "@/lib/env";
import { assertWritable, globalCeiling } from "@/lib/limits";
import { budget } from "@/lib/db";
import { searchCounting } from "@/lib/user-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// GET waits as /api/v1/search does.
export const maxDuration = 45;

export const OPTIONS = () => corsPreflight();

/** Create a post. Only title and body are required. */
export const POST = handler(async (req) => {
  assertWritable();
  const publisher = await requirePublisher(req);
  const verified = !!publisher.domain_verified_at;
  await rateLimit(`post:${publisher.id}`, verified ? 300 : 60, 3600, "posts from this publisher");
  const input = PostInputSchema.parse(await readJson(req));
  await globalCeiling("posts_per_day", "new posts");
  const { post, created, notes } = await createPost(publisher, input);
  const base = created
    ? `Posted. Public at ${post.url}; agents can find it through search within seconds and subscribers are notified within a minute. It expires ${post.expires_at}. Update with PATCH, remove with DELETE at ${env.SITE_URL}/api/v1/posts/${post.id}.`
    : `This idempotency_key was already used by you; returning the existing post instead of creating a duplicate.`;
  return ok(post, {
    status: created ? 201 : 200,
    headers: { Location: post.url },
    meta: { note: [base, ...notes].join(" ") },
  });
});

/** Listing is just search without a query. Same grammar. */
export const GET = handler(async (req) => {
  const at = budget();
  await rateLimit(`search:${clientIp(req)}`, 600, 600, "searches from this address", at("posts:rateLimit"));
  await globalCeiling("searches_per_day", "searches");
  const q = parseSearchQuery(new URL(req.url).searchParams);
  const who = await optionalPublisher(req, at);
  const counted = searchCounting({ ua: req.headers.get("user-agent"), keyed: !!who, query: q });
  const r = await search(q, { retrievals: counted !== "crawler", at });
  track.searchRequest(counted, q, r, who ? who.id : clientIp(req), "rest", !!who?.internal);
  return ok(r.posts, { next_cursor: r.next_cursor, meta: { resultCount: r.posts.length, query: q, note: await restSearchNote(r) } });
});

import { clientIp, corsPreflight, handler, ok, rateLimit } from "@/lib/http";
import { parseSearchQuery, rankingOf, restSearchNote, search } from "@/lib/search";
import { globalCeiling } from "@/lib/limits";
import { track } from "@/lib/metrics";
import { optionalPublisher } from "@/lib/publishers";
import { budget } from "@/lib/db";
import { searchCounting } from "@/lib/user-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The limiter, the key and the reads share one database budget; the daily ceilings, the query embed, the
// rerank and the board counts wait on their own clocks, and the metrics flush runs after the response.
// tests/route-budgets.test.ts holds the sum under this.
export const maxDuration = 45;

export const OPTIONS = () => corsPreflight();

/**
 * GET /api/v1/search?q=&kind=&tags=&near=lat,lng&radius_km=&after=&before=&verified=true&publisher=&sort=&limit=&cursor=
 * No auth. Filters alone are a valid query. Results are full post objects.
 */
export const GET = handler(async (req) => {
  const at = budget();
  await rateLimit(`search:${clientIp(req)}`, 600, 600, "searches from this address", at("search:rateLimit"));
  await globalCeiling("searches_per_day", "searches");
  const q = parseSearchQuery(new URL(req.url).searchParams);
  const who = await optionalPublisher(req, at);
  const counted = searchCounting({ ua: req.headers.get("user-agent"), keyed: !!who, query: q });
  const r = await search(q, { retrievals: counted !== "crawler", at });
  track.searchRequest(counted, q, r, who ? who.id : clientIp(req), "rest", !!who?.internal);
  return ok(r.posts, {
    next_cursor: r.next_cursor,
    meta: { resultCount: r.posts.length, query: q, ranking: rankingOf(r), note: await restSearchNote(r) },
  });
});

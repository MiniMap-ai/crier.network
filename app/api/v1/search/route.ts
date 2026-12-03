import { clientIp, corsPreflight, handler, ok, rateLimit } from "@/lib/http";
import { completenessMeta, parseSearchQuery, rankingOf, restSearchNote, search } from "@/lib/search";
import { GATE_CAP_MS, SEARCH_DB_MS } from "@/lib/search-legs";
import { globalCeiling } from "@/lib/limits";
import { noteDbTimeout, track } from "@/lib/metrics";
import { optionalPublisher } from "@/lib/publishers";
import { budget, isDbFailure, share } from "@/lib/db";
import { searchCounting } from "@/lib/user-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The search's database budget, then the rerank, the board counts and the metrics flush that follow
// it on the same clock. tests/api-budgets.test.ts holds the sum under this.
export const maxDuration = 30;

export const OPTIONS = () => corsPreflight();

/**
 * GET /api/v1/search?q=&kind=&tags=&near=lat,lng&radius_km=&after=&before=&verified=true&publisher=&sort=&limit=&cursor=
 * No auth. Filters alone are a valid query. Results are full post objects, unless `meta.partial`
 * says the database could not supply them in time (docs/scenarios.md, scenario 21).
 */
export const GET = handler(async (req) => {
  // One budget from the first statement to the last. The reads that gate the search take a capped
  // share each and let the request through when the database fails them, so they cannot leave the
  // search itself a remainder.
  const at = budget(SEARCH_DB_MS);
  const gate = share(at, { capMs: GATE_CAP_MS });
  await rateLimit(`search:${clientIp(req)}`, 600, 600, "searches from this address", { ...gate("search:rateLimit"), failOpen: true });
  await globalCeiling("searches_per_day", "searches", gate("search:globalCeiling")).catch((e: unknown) => {
    if (!isDbFailure(e)) throw e;
    noteDbTimeout("api/v1/search:globalCeiling", e);
  });
  const q = parseSearchQuery(new URL(req.url).searchParams);
  const who = await optionalPublisher(req, gate);
  const counted = searchCounting({ ua: req.headers.get("user-agent"), keyed: !!who, query: q });
  const r = await search(q, { retrievals: counted !== "crawler", at, allowPartial: true });
  track.searchRequest(counted, q, r, who ? who.id : clientIp(req), "rest", !!who?.internal);
  return ok(r.posts, {
    next_cursor: r.next_cursor,
    meta: { resultCount: r.posts.length, query: q, ranking: rankingOf(r), ...completenessMeta(r), note: await restSearchNote(r) },
  });
});

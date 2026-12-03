import { test } from "node:test";
import assert from "node:assert/strict";
import { localist, rss } from "../lib/syndication/adapters.ts";
import { descriptionText } from "../lib/syndication/feeds.ts";
import { ticketmasterItem } from "../lib/syndication/ticketmaster.ts";
import { asFetched, plainText } from "../lib/syndication/types.ts";
import type { SourceRow } from "../lib/syndication/types.ts";

/** Each reference the board has seen or is likely to, named and numeric, and one name no table knows. */
const SAMPLE = "&ldquo;Friendly Fire&rdquo; &lsquo;n&rsquo; wait&hellip; A&mdash;B 1&ndash;2 &#8220;dec&#8221; &#x201C;hex&#x201d; &#128512; Tom &amp; Jerry &notanentity;";
const DECODED = "“Friendly Fire” ‘n’ wait… A—B 1–2 “dec” “hex” 😀 Tom & Jerry &notanentity;";

const NOW = new Date("2026-12-03T12:00:00Z");
const CTX = { now: NOW, horizonEnd: new Date("2027-01-02T12:00:00Z"), signal: AbortSignal.timeout(30_000) };

function source(adapter: string, config: Record<string, unknown>): SourceRow {
  return {
    id: "src_test", name: "Test source", adapter, config, homepage: null, license: "test", default_kind: "event", tags: [],
    enabled: true, run_every_minutes: 360, max_per_run: 100, horizon_days: 30, added_by: "test", notes: null,
    created_at: NOW, last_run_at: null, last_status: null, last_error: null, last_counts: null,
  };
}

/** Serve `body` to every fetch while `run` reads it, then put the real fetch back. */
async function serving<T>(body: string, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body)) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = real; }
}

test("plainText decodes each reference once into its character and leaves an unknown name as written", () => {
  assert.equal(plainText(SAMPLE), DECODED);
  assert.equal(plainText("&amp;rdquo;quoted&amp;ldquo; &amp;amp;"), "”quoted“ &", "an RSS description escapes its HTML once more");
  assert.equal(plainText("a&#1;b&#x7f;c"), "abc", "a reference to a control character decodes to nothing");
  assert.ok(!plainText(SAMPLE).includes(" -> "));
});

test("the ticketmaster adapter's description decodes every reference", () => {
  const item = ticketmasterItem({ id: "E1", name: "Friendly Fire at Scullers", url: "https://www.ticketweb.com/event/x/1", description: `<p>${SAMPLE}</p>` }, { tags: [] })!;
  assert.ok(item.body.split("\n").includes(DECODED), item.body);
});

test("the rss adapter's title and summary decode every reference", async () => {
  const xml = `<rss><channel><title>Notices</title><item><guid>n1</guid><title><![CDATA[${SAMPLE}]]></title><link>https://example.org/n1</link><description><![CDATA[<p>${SAMPLE}</p>]]></description></item></channel></rss>`;
  const [item] = await serving(xml, async () => asFetched(await rss(source("rss", { url: "https://example.org/feed.xml" }), CTX)).items);
  assert.equal(item.title, DECODED);
  assert.equal(item.body.split("\n")[0], DECODED);
});

test("the localist adapter's title and description decode every reference", async () => {
  const event = { id: 1, title: SAMPLE, description: `<p>${SAMPLE}</p>`, localist_url: "https://events.example.edu/event/1", geo: {}, event_instances: [{ event_instance: { start: "2026-12-05T18:00:00-05:00", end: null, all_day: false } }] };
  const json = JSON.stringify({ events: [{ event }] });
  const [item] = await serving(json, async () => asFetched(await localist(source("localist", { base: "https://events.example.edu" }), CTX)).items);
  assert.equal(item.title, DECODED);
  assert.equal(item.body.split("\n")[0], DECODED);
});

test("the ical description decodes every reference through the same table", () => {
  assert.equal(descriptionText(`<p>${SAMPLE}</p>`), DECODED);
});

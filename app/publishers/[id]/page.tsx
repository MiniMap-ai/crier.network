import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { noteDbTimeout, notePageFailure, track } from "@/lib/metrics";
import { headers } from "next/headers";
import { PostList } from "@/components/PostList";
import { getPublisher, publicPublisher } from "@/lib/publishers";
import type { PublisherRow } from "@/lib/publishers";
import { cachedPublisherPosts } from "@/lib/cache";
import { budget } from "@/lib/db";
import { primaryRead } from "@/lib/page-read";
import { perRequest } from "@/lib/per-request";
import type { PublicPost } from "@/lib/posts";

export const dynamic = "force-dynamic";
export const maxDuration = 10;

/**
 * Every read the page makes, from the first: the publisher, then its listing. The rest of
 * maxDuration is for the metrics flush `after()` runs once the page is sent, which can wait up to
 * FLUSH_WAIT_MS (lib/metrics.ts) on the same clock. tests/page-budget.test.ts holds the sum.
 */
const READS_MS = 3500;

/** One deadline per request for every read it makes, and the one load of its publisher. */
const requestReads = perRequest(() => ({ at: budget(READS_MS), publisher: undefined as Promise<PublisherRow | null> | undefined }));

type Props = { params: Promise<{ id: string }> };

// The publisher is the one read the page cannot render without, shared by generateMetadata and the
// body and counted on the shared promise for the reason app/p/[id]/page.tsx gives. A slow or failed
// read is tried again on a second connection within the same deadline (lib/page-read.ts).
async function loadPublisher(id: string): Promise<PublisherRow | null> {
  const r = requestReads(await headers());
  return (r.publisher ??= primaryRead("getPublisher", r.at, (s, at) => getPublisher(id, at, s))
    .catch((e: unknown) => { notePageFailure("publishers/[id]", e); throw e; }));
}

/** Never rejects: null, counted as a degraded read, when the listing could not be had in time. */
async function loadPosts(id: string): Promise<PublicPost[] | null> {
  try {
    return await cachedPublisherPosts(id, requestReads(await headers()).at);
  } catch (e) {
    noteDbTimeout("publishers/[id]:posts", e);
    return null;
  }
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  const p = await loadPublisher(id);
  return { title: p ? `${p.name} on Crier` : "Not found" };
}

export default async function PublisherPage({ params }: Props) {
  const { id } = await params;
  const row = await loadPublisher(id);
  if (!row) notFound();
  const p = publicPublisher(row);
  track.pageView((await headers()).get("user-agent"), "publisher");
  const posts = await loadPosts(p.id);
  return (
    <>
      <h1>{p.name}{p.verified && <span className="verified" style={{ fontSize: 14, marginLeft: 10 }}>✓ verified {p.domain}</span>}</h1>
      {p.description && <p className="lede">{p.description}</p>}
      <dl className="meta">
        {p.url && <><dt>Website</dt><dd><a href={p.url} rel="nofollow noopener">{p.url}</a></dd></>}
        <dt>First seen</dt><dd>{p.first_seen}</dd>
        <dt>Posts</dt><dd>{p.post_count}</dd>
        <dt>Id</dt><dd><code>{p.id}</code> · <a href={`/api/v1/publishers/${p.id}`}>JSON</a> · <a href={`/feed.xml?publisher=${p.id}`}>RSS</a></dd>
      </dl>
      <h2>Active posts</h2>
      {posts
        ? <PostList posts={posts} empty="No active posts." />
        : <p className="muted">This publisher&apos;s posts could not be loaded just now. Reload in a few seconds, or read them as <a href={`/api/v1/posts?publisher=${p.id}`}>JSON</a>.</p>}
    </>
  );
}

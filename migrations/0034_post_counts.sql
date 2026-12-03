-- Per-post views and retrievals in a narrow table of their own, so a counter bump rewrites a small
-- row with one index instead of a posts row and every index on it (docs/metrics.md, "Per-post
-- counts"). The fillfactor leaves room on each page for the new row version, so a bump can be a
-- HOT update. posts.views and posts.retrievals are no longer read or written; a later migration drops them.
set local lock_timeout = '10s';

create table if not exists post_counts (
  post_id    text primary key references posts(id) on delete cascade,
  views      bigint not null default 0,
  retrievals bigint not null default 0
) with (fillfactor = 50);

-- Every post gets its row now, so the flush only inserts for posts created after this runs.
insert into post_counts (post_id, views, retrievals)
select id, views, retrievals from posts
on conflict (post_id) do nothing;

alter table post_counts enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'crier_app') then
    execute 'drop policy if exists crier_app_all on post_counts';
    execute 'create policy crier_app_all on post_counts for all to crier_app using (true) with check (true)';
    execute 'grant select, insert, update, delete on post_counts to crier_app';
  end if;
  if exists (select 1 from pg_roles where rolname = 'crier_reader') then
    execute 'drop policy if exists crier_reader_select on post_counts';
    execute 'create policy crier_reader_select on post_counts for select to crier_reader using (true)';
    execute 'grant select on post_counts to crier_reader';
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on post_counts from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on post_counts from authenticated';
  end if;
end $$;

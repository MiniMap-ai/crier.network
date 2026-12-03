-- Row level security on the tables whose policies were made by hand in production: enabled, with
-- one policy letting crier_app do everything, as 0003 does for the rest. A table that already has
-- both is not touched, so on production this takes no lock. CRI-21. schema_migrations is made by
-- scripts/migrate.mjs, so a database migrated by anything else may not have it.

do $$
declare t text;
begin
  foreach t in array array['publishers', 'posts', 'subscriptions', 'deliveries', 'rate_limits', 'cron_state', 'stats_daily', 'schema_migrations'] loop
    continue when to_regclass(format('public.%I', t)) is null;
    if not (select relrowsecurity from pg_class where oid = to_regclass(format('public.%I', t))) then
      execute format('alter table public.%I enable row level security', t);
    end if;
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'crier_app_all') then
      execute format('create policy crier_app_all on public.%I for all to crier_app using (true) with check (true)', t);
    end if;
  end loop;
end $$;

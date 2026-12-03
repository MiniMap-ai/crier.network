-- Row level security on the tables whose policies were made by hand in production, in the form
-- 0003 uses for the rest: enabled, with one policy letting crier_app do everything. On production
-- this recreates the same policies. CRI-21. schema_migrations is made by scripts/migrate.mjs, so a
-- database migrated by anything else may not have it.

do $$
declare t text;
begin
  foreach t in array array['publishers', 'posts', 'subscriptions', 'deliveries', 'rate_limits', 'cron_state', 'stats_daily', 'schema_migrations'] loop
    continue when to_regclass(format('public.%I', t)) is null;
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists crier_app_all on public.%I', t);
    execute format('create policy crier_app_all on public.%I for all to crier_app using (true) with check (true)', t);
  end loop;
end $$;

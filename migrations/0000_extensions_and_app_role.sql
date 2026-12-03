-- What production was given by hand before 0001 ran: the extensions 0001 needs, the crier_app role,
-- and its rights on schema public. Sorted first so a new database (a preview branch) has them before
-- any table exists, and the later migrations' grants to crier_app take effect there. On production
-- every statement is a no-op. CRI-21.

create schema if not exists extensions;
create extension if not exists vector with schema extensions;
create extension if not exists pg_trgm with schema extensions;
create extension if not exists unaccent with schema extensions;
create extension if not exists pgcrypto with schema extensions;

-- Attributes are set only on creation: altering an existing role needs rights the migration role may
-- not have, and production's role is already as below, with LOGIN and a password set outside the repo.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'crier_app') then
    create role crier_app nologin nosuperuser nobypassrls nocreaterole nocreatedb inherit;
    alter role crier_app set search_path = public, extensions;
    alter role crier_app set statement_timeout = '20s';
    alter role crier_app set idle_in_transaction_session_timeout = '30s';
  end if;
end $$;

-- Usage, never create: crier_app must not be able to change the schema.
grant usage on schema public to crier_app;
alter default privileges in schema public grant all on tables to crier_app;
alter default privileges in schema public grant all on sequences to crier_app;
alter default privileges in schema public grant execute on functions to crier_app;

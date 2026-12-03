import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { carriesProductionRef } from "../lib/dev-snapshot.ts";
import { previewDatabase, productionRefusal } from "../lib/preview-db.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
// Stands in for the production ref, which the repository carries only as a hash.
const PROD = "abcdefghijklmnopqrst";
const BRANCH = "zyxwvutsrqponmlkjihg";
const isProd = (text: string) => carriesProductionRef(text, [sha256(PROD)], sha256);
const hmac = (key: string, message: string) => createHmac("sha256", key).update(message).digest("hex");
const tools = { carriesProductionRef: isProd, hmac };

const pooler = (ref: string, port = 6543, query = "?sslmode=require&supa=base-pooler.x", user = "postgres", password = "pw") =>
  `postgres://${user}.${ref}:${password}@aws-0-us-east-1.pooler.supabase.com:${port}/postgres${query}`;
const preview = (vars: Record<string, string>) => ({ VERCEL_ENV: "preview", ...vars });
const appPassword = hmac("pw", "crier_app preview password");

test("only a preview build with POSTGRES_URL gets a branch database", () => {
  for (const VERCEL_ENV of [undefined, "production", "development"]) {
    assert.equal(previewDatabase({ VERCEL_ENV, POSTGRES_URL: pooler(BRANCH) }, tools).kind, "skip", String(VERCEL_ENV));
  }
  assert.match((previewDatabase({ VERCEL_ENV: "preview" }, tools) as { reason: string }).reason, /POSTGRES_URL is not set/);
  assert.equal(previewDatabase(preview({ POSTGRES_URL: pooler(BRANCH) }), tools).kind, "branch");
});

test("a preview never reads the production variables", () => {
  const prod = pooler(PROD);
  assert.equal(previewDatabase(preview({ DATABASE_URL: prod, MIGRATION_DATABASE_URL: prod }), tools).kind, "skip");
  const target = previewDatabase(preview({ DATABASE_URL: prod, MIGRATION_DATABASE_URL: prod, POSTGRES_URL: pooler(BRANCH) }), tools);
  assert.equal(target.kind, "branch");
  if (target.kind === "branch") for (const url of [target.app, target.migration]) assert.ok(url.includes(BRANCH) && !url.includes(PROD), url);
});

test("a preview refuses connection strings that name the production project", () => {
  for (const url of [
    pooler(PROD),
    pooler(PROD, 5432),
    `postgres://postgres:pw@db.${PROD}.supabase.co:5432/postgres`,
    `postgres://postgres:pw@db.${PROD.toUpperCase()}.supabase.co:5432/postgres`,
    `postgres://postgres.%61${PROD.slice(1)}:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
  ]) {
    assert.equal(previewDatabase(preview({ POSTGRES_URL: url }), tools).kind, "refuse", url);
    assert.equal(previewDatabase(preview({ POSTGRES_URL: pooler(BRANCH), POSTGRES_URL_NON_POOLING: url }), tools).kind, "refuse", url);
  }
});

test("productionRefusal also refuses what is not a postgres URL with a host", () => {
  assert.match(productionRefusal("mysql://x@localhost/db", isProd) ?? "", /postgres/);
  assert.match(productionRefusal("not a url", isProd) ?? "", /postgres/);
  assert.match(productionRefusal("postgres:///crier", isProd) ?? "", /names no host/);
  assert.equal(productionRefusal(pooler(BRANCH), isProd), null);
});

test("the shared pooler host alone is not production", () => {
  assert.equal(productionRefusal("postgres://postgres.other:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres", isProd), null);
});

test("the app connects as crier_app on the transaction pooler and migrations as postgres in session mode", () => {
  const nonPooling = `postgres://postgres.${BRANCH}:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres?sslmode=require`;
  assert.deepEqual(previewDatabase(preview({ POSTGRES_URL: pooler(BRANCH), POSTGRES_URL_NON_POOLING: nonPooling }), tools), {
    kind: "branch",
    app: pooler(BRANCH, 6543, "?sslmode=require", "crier_app", appPassword),
    migration: nonPooling,
    appPassword,
  });
  for (const POSTGRES_URL_NON_POOLING of [undefined, `postgres://postgres:pw@db.${BRANCH}.supabase.co:5432/postgres`]) {
    const vars: Record<string, string> = { POSTGRES_URL: pooler(BRANCH) };
    if (POSTGRES_URL_NON_POOLING) vars.POSTGRES_URL_NON_POOLING = POSTGRES_URL_NON_POOLING;
    const target = previewDatabase(preview(vars), tools);
    assert.equal(target.kind === "branch" && target.migration, pooler(BRANCH, 5432, "?sslmode=require"), String(POSTGRES_URL_NON_POOLING));
  }
  assert.equal(previewDatabase(preview({ POSTGRES_URL: "postgres://postgres:pw@db.example.net:6543/x" }), tools).kind, "refuse");
});

test("the crier_app password follows the branch's postgres password and nothing else", () => {
  const a = previewDatabase(preview({ POSTGRES_URL: pooler(BRANCH) }), tools);
  const b = previewDatabase(preview({ POSTGRES_URL: pooler(BRANCH, 6543, "", "postgres", "other") }), tools);
  assert.ok(a.kind === "branch" && b.kind === "branch");
  assert.equal(a.appPassword, appPassword);
  assert.notEqual(a.appPassword, b.appPassword);
  assert.equal(previewDatabase(preview({ POSTGRES_URL: `postgres://postgres.${BRANCH}@aws-0-us-east-1.pooler.supabase.com:6543/postgres` }), tools).kind, "refuse");
  assert.equal(previewDatabase(preview({ POSTGRES_URL: pooler(BRANCH, 6543, "", "someone") }), tools).kind, "refuse");
});

test("URLs keep only sslmode, and require TLS off localhost", () => {
  const remote = previewDatabase(preview({ POSTGRES_URL: "postgres://postgres:pw@pg.example.net:5432/x?workaround=supabase-pooler.vercel", POSTGRES_URL_NON_POOLING: "postgres://postgres:pw@pg.example.net:5432/x" }), tools);
  assert.equal(remote.kind === "branch" && remote.app, `postgres://crier_app:${appPassword}@pg.example.net:5432/x?sslmode=require`);
  const local = previewDatabase(preview({ POSTGRES_URL: "postgres://postgres:pw@localhost:5432/x", POSTGRES_URL_NON_POOLING: "postgres://postgres:pw@localhost:5432/x" }), tools);
  assert.deepEqual(local, { kind: "branch", app: `postgres://crier_app:${appPassword}@localhost:5432/x`, migration: "postgres://postgres:pw@localhost:5432/x", appPassword });
});

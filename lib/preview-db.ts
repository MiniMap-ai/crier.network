/**
 * Which database a Vercel preview deployment uses: its pull request's Supabase preview branch, as
 * the Supabase integration for Vercel hands it over in POSTGRES_URL and POSTGRES_URL_NON_POOLING.
 * DATABASE_URL and MIGRATION_DATABASE_URL are never read here; they belong to production.
 *
 * The app connects as crier_app, as in production. Its password on a branch is derived from the
 * branch's own postgres password, which the build and every function both see, so no further
 * secret is stored anywhere.
 *
 * No imports, so it can be tested without a database; the production check and HMAC are injected.
 */

export type PreviewDatabase =
  /** Not a preview build, or a preview with no branch database (yet). */
  | { kind: "skip"; reason: string }
  /** A preview whose connection strings must not be used. */
  | { kind: "refuse"; reason: string }
  /**
   * `app` is crier_app on the transaction pooler, as the app connects in production; `migration` is
   * the branch's postgres user in session mode; `appPassword` is what migrate.mjs gives crier_app.
   */
  | { kind: "branch"; app: string; migration: string; appPassword: string };

export type PreviewTools = {
  carriesProductionRef: (text: string) => boolean;
  /** Hex HMAC-SHA256 of `message` under `key`. */
  hmac: (key: string, message: string) => string;
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Why a preview must not connect to `url`, or null. `carriesProductionRef` gets the decoded URL
 * and says whether it names the production project anywhere: the direct host, the API host and
 * the pooler user all carry the ref, while the pooler host is shared with every branch.
 */
export function productionRefusal(url: string, carriesProductionRef: (text: string) => boolean): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return "it is not a postgres:// URL"; }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) return "it is not a postgres:// URL";
  if (!parsed.hostname) return "it names no host, so the client would take PGHOST";
  let decoded: string;
  try { decoded = decodeURIComponent(url); } catch { return "it does not decode as a URL"; }
  if (carriesProductionRef(decoded)) return "it names the production project";
  return null;
}

/**
 * The preview database for this environment. Skips anything but VERCEL_ENV=preview, and a preview
 * without POSTGRES_URL: a branch pushed with no pull request, or one the integration has not synced
 * yet (Supabase redeploys the pull request's latest deployment once it has). Refuses when either
 * connection string names production.
 */
export function previewDatabase(env: Record<string, string | undefined>, tools: PreviewTools): PreviewDatabase {
  const { carriesProductionRef } = tools;
  if (env.VERCEL_ENV !== "preview") return { kind: "skip", reason: `VERCEL_ENV is ${env.VERCEL_ENV ?? "unset"}, not preview` };
  const pooled = env.POSTGRES_URL;
  if (!pooled) return { kind: "skip", reason: "POSTGRES_URL is not set, so this deployment has no Supabase preview branch (no open pull request, or the integration has not synced it yet)" };
  for (const [name, url] of [["POSTGRES_URL", pooled], ["POSTGRES_URL_NON_POOLING", env.POSTGRES_URL_NON_POOLING]] as const) {
    if (url === undefined) continue;
    const why = productionRefusal(url, carriesProductionRef);
    if (why) return { kind: "refuse", reason: `${name}: ${why}` };
  }
  const session = sessionUrl(pooled, env.POSTGRES_URL_NON_POOLING);
  if (!session) return { kind: "refuse", reason: "neither POSTGRES_URL_NON_POOLING nor POSTGRES_URL gives a session-mode connection reachable from a Vercel build" };
  const app = new URL(clean(pooled));
  const owner = decodeURIComponent(app.username);
  if (!/^postgres(\.|$)/.test(owner) || !app.password) return { kind: "refuse", reason: "POSTGRES_URL is not the branch's postgres user with a password" };
  const appPassword = tools.hmac(decodeURIComponent(app.password), "crier_app preview password");
  app.username = encodeURIComponent(owner.replace(/^postgres/, "crier_app"));
  app.password = appPassword;
  return { kind: "branch", app: app.toString(), migration: clean(session), appPassword };
}

/**
 * A session-mode URL for migrations. The non-pooling URL, unless it is Supabase's direct host,
 * which has only an AAAA record and so cannot be reached from a Vercel build; then the pooled URL
 * moved from the transaction port to the session port of the same pooler.
 */
function sessionUrl(pooled: string, nonPooling: string | undefined): string | null {
  if (nonPooling && !/^db\..*\.supabase\.co$/i.test(new URL(nonPooling).hostname)) return nonPooling;
  const u = new URL(pooled);
  if (!/\.pooler\.supabase\.com$/i.test(u.hostname) || u.port !== "6543") return null;
  u.port = "5432";
  return u.toString();
}

/**
 * Keep only sslmode, and require TLS off localhost. postgres.js sends any other query parameter to
 * the server as a startup parameter, and the integration's URLs carry parameters meant for other
 * clients.
 */
function clean(url: string): string {
  const u = new URL(url);
  const sslmode = u.searchParams.get("sslmode") ?? (LOCAL_HOSTS.has(u.hostname) ? null : "require");
  u.search = "";
  if (sslmode) u.searchParams.set("sslmode", sslmode);
  return u.toString();
}

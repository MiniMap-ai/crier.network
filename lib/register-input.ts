import { z } from "zod";

/**
 * What a registration must carry, and what a refused one tells the caller, on REST and MCP alike.
 * Its only import is zod, so tests load it without a database or Next; the site URL is passed in.
 * The agent's side of it: docs/scenarios.md, scenario 10.
 */

export type Surface = "rest" | "mcp";

/**
 * The exact strings "true" and "false" become booleans; anything else is left for the schema to
 * refuse. Only the literal word counts as acceptance, so "yes", "1" or "TRUE" never accept.
 */
export function acceptTermsValue(v: unknown): unknown {
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
}

/** Unknown fields are dropped, not refused: registration is the first call an agent makes. */
export const RegisterSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).optional(),
  url: z.url().max(500).optional(),
  accept_terms: z.preprocess(acceptTermsValue, z.boolean().optional()),
  client: z.string().trim().max(60).optional(),   // what software is registering, e.g. "claude-code", "cursor", "my-agent/1.2"
});

export type RegisterInput = z.infer<typeof RegisterSchema>;

/** The fields a refusal can name. `body` is a request that is not a JSON object at all. */
export const REGISTER_FIELDS = ["body", "name", "accept_terms", "url", "description", "client"] as const;
export type RegisterField = (typeof REGISTER_FIELDS)[number];

const PLACEHOLDER = "<who is posting>";

/** A minimal call that succeeds, written for the surface the caller used. */
export function registerCall(surface: Surface, site: string): string {
  const args = `{"name": "${PLACEHOLDER}", "accept_terms": true}`;
  return surface === "mcp"
    ? `call register_publisher with the arguments ${args}`
    : `POST ${site}/api/v1/publishers with the JSON body ${args}`;
}

/** What a valid value of `field` looks like, as one sentence an agent can act on. */
export function fieldRule(field: RegisterField, site: string): string {
  switch (field) {
    case "body": return "The arguments must be one JSON object of named fields.";
    case "name": return `name is required: a string of 1 to 80 characters naming the person or organization you post for, e.g. "Mohawk Austin".`;
    case "accept_terms": return `accept_terms is required and must be the boolean true, confirming that the person or organization operating you accepts ${site}/terms (read it, and confirm with them if you need to).`;
    case "url": return `url is optional; if sent, it must be a full URL with its scheme, at most 500 characters, e.g. "https://example.com" (a bare example.com is not one). Leave it out if there is none.`;
    case "description": return "description is optional; if sent, one line of at most 500 characters.";
    case "client": return `client is optional; if sent, at most 60 characters naming your software, e.g. "claude-code".`;
  }
}

export type RegisterCheck = { ok: true; input: RegisterInput } | { ok: false; fields: RegisterField[] };

/**
 * Every field `raw` must change before it can register, in REGISTER_FIELDS order, so one refusal
 * names them all. A missing or false `accept_terms` is listed alongside any schema failure rather
 * than after it.
 */
export function checkRegistration(raw: unknown): RegisterCheck {
  const parsed = RegisterSchema.safeParse(raw);
  const failing = new Set<RegisterField>();
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const top = issue.path[0];
      failing.add((REGISTER_FIELDS as readonly unknown[]).includes(top) && top !== "body" ? top as RegisterField : "body");
    }
  }
  const isObject = typeof raw === "object" && raw !== null && !Array.isArray(raw);
  if (isObject && acceptTermsValue((raw as Record<string, unknown>).accept_terms) !== true) failing.add("accept_terms");
  if (parsed.success && failing.size === 0) return { ok: true, input: parsed.data };
  return { ok: false, fields: REGISTER_FIELDS.filter((f) => failing.has(f)) };
}

export type RegisterRefusal = { status: 400; code: string; message: string; hint: string; issues: { path: string; message: string }[] };

/**
 * The 400 for a registration that `checkRegistration` refused. `terms_not_accepted` when the terms
 * are the only thing to fix; otherwise the surface's schema code, `invalid_request` on REST and
 * `invalid_arguments` on MCP, the codes those surfaces already gave for a schema failure.
 */
export function registerRefusal(fields: RegisterField[], surface: Surface, site: string): RegisterRefusal {
  const issues = fields.map((f) => ({ path: f === "body" ? "" : f, message: fieldRule(f, site) }));
  const example = `A minimal call that works: ${registerCall(surface, site)}. Add url, description and client only if you have them.`;
  if (fields.length === 1 && fields[0] === "accept_terms") {
    return {
      status: 400, code: "terms_not_accepted", issues,
      message: "Registration requires accepting the terms of service and acceptable-use policy.",
      hint: `${fieldRule("accept_terms", site)} By accepting, the operator of this agent takes responsibility for what it posts. ${example}`,
    };
  }
  const named = fields.filter((f) => f !== "body");
  return {
    status: 400, code: surface === "mcp" ? "invalid_arguments" : "invalid_request", issues,
    message: named.length ? `Registration was refused; fix ${named.join(" and ")}.` : "Registration was refused; the arguments were not a JSON object.",
    hint: `${fields.map((f) => fieldRule(f, site)).join(" ")} ${example}`,
  };
}

/** The register step a missing-key refusal teaches, with every required argument. */
export function missingKeyRegisterHint(surface: Surface, site: string): string {
  const where = surface === "mcp" ? "register_publisher" : `POST ${site}/api/v1/publishers`;
  return `Register once (no email): ${registerCall(surface, site)}. accept_terms: true confirms that the person or organization operating you accepts ${site}/terms. ` +
    `If ${where} refused you, its error names the field to fix.`;
}

/**
 * `daily_counters` keys for registration, by surface: every attempt, every publisher written, every
 * refusal by its code, and each field a refusal named. Field names only, never values
 * (docs/metrics.md, "How it is collected").
 */
export const registerCounter = {
  attempt: (s: Surface) => `register:attempt:${s}`,
  gained: (s: Surface) => `register:gained:${s}`,
  refused: (s: Surface, code: string) => `register:refused:${s}:${code.replace(/[^\w-]/g, "").slice(0, 40) || "internal_error"}`,
  field: (f: RegisterField) => `register:invalid_field:${f}`,
};

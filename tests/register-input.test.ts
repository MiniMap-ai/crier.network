import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REGISTER_FIELDS, acceptTermsValue, checkRegistration, fieldRule, missingKeyRegisterHint, registerCall, registerCounter, registerRefusal,
} from "../lib/register-input.ts";
import type { RegisterField, Surface } from "../lib/register-input.ts";

const SITE = "https://crier.network";
const SURFACES: Surface[] = ["rest", "mcp"];

const refusalFor = (raw: unknown, surface: Surface) => {
  const c = checkRegistration(raw);
  assert.equal(c.ok, false, `expected ${JSON.stringify(raw)} to be refused`);
  return registerRefusal((c as { fields: RegisterField[] }).fields, surface, SITE);
};

/** The JSON object a hint shows as its working call. */
const exampleArgs = (text: string) => JSON.parse(/\{"name"[^}]*\}/.exec(text)![0]);

const assertTeachesTheCall = (text: string) => {
  const args = exampleArgs(text);
  assert.equal(args.accept_terms, true);
  assert.equal(typeof args.name, "string");
  assert.equal(checkRegistration(args).ok, true, "the example call in a hint must itself register");
};

test("the minimal call each surface shows registers as written", () => {
  for (const s of SURFACES) assertTeachesTheCall(registerCall(s, SITE));
  assert.match(registerCall("rest", SITE), /^POST https:\/\/crier\.network\/api\/v1\/publishers /);
  assert.match(registerCall("mcp", SITE), /register_publisher/);
});

test("an empty call is refused once, naming both name and accept_terms", () => {
  const c = checkRegistration({});
  assert.deepEqual(c, { ok: false, fields: ["name", "accept_terms"] });
  for (const s of SURFACES) {
    const r = refusalFor({}, s);
    assert.equal(r.code, s === "mcp" ? "invalid_arguments" : "invalid_request");
    assert.match(r.message, /name and accept_terms/);
    assert.match(r.hint, /name is required/);
    assert.match(r.hint, /accept_terms is required and must be the boolean true/);
    assert.deepEqual(r.issues.map((i) => i.path), ["name", "accept_terms"]);
    assertTeachesTheCall(r.hint);
  }
});

test("a call whose only fault is the terms gets terms_not_accepted with the terms url and a working call", () => {
  for (const accept of [undefined, false, "false", "yes", "1", "TRUE", " true", 1, null]) {
    const raw = accept === undefined ? { name: "Mohawk Austin" } : { name: "Mohawk Austin", accept_terms: accept };
    assert.deepEqual(checkRegistration(raw), { ok: false, fields: ["accept_terms"] }, `accept_terms ${JSON.stringify(accept)}`);
    for (const s of SURFACES) {
      const r = refusalFor(raw, s);
      assert.equal(r.code, "terms_not_accepted");
      assert.match(r.hint, /https:\/\/crier\.network\/terms/);
      assert.match(r.hint, /accept_terms/);
      assertTeachesTheCall(r.hint);
    }
  }
});

test("accept_terms is accepted as the boolean true or the exact string \"true\", and nothing else", () => {
  for (const accept of [true, "true"]) {
    const c = checkRegistration({ name: "Mohawk Austin", accept_terms: accept });
    assert.equal(c.ok, true);
    assert.equal((c as { input: { accept_terms?: boolean } }).input.accept_terms, true);
  }
  assert.equal(acceptTermsValue("True"), "True");
  assert.equal(acceptTermsValue("on"), "on");
  assert.equal(acceptTermsValue(undefined), undefined);
});

test("a bare domain in url is refused naming url and showing a URL with its scheme", () => {
  for (const s of SURFACES) {
    const r = refusalFor({ name: "Mohawk Austin", url: "mohawkaustin.com", accept_terms: true }, s);
    assert.equal(r.code, s === "mcp" ? "invalid_arguments" : "invalid_request");
    assert.deepEqual(r.issues.map((i) => i.path), ["url"]);
    assert.match(r.hint, /"https:\/\/example\.com"/);
    assertTeachesTheCall(r.hint);
  }
});

test("a refusal names the field but never repeats the value that was sent", () => {
  const sent = { name: "x".repeat(81) + "SENT-NAME", url: "not a url SENT-URL", client: "c".repeat(61) + "SENT-CLIENT", accept_terms: "SENT-TERMS" };
  for (const s of SURFACES) {
    const r = refusalFor(sent, s);
    assert.deepEqual(r.issues.map((i) => i.path), ["name", "accept_terms", "url", "client"]);
    assert.doesNotMatch(JSON.stringify(r), /SENT-/);
  }
});

test("fields the schema does not know are dropped, not refused", () => {
  const c = checkRegistration({ name: "Mohawk Austin", accept_terms: true, website: "https://mohawkaustin.com", email: "a@b.c" });
  assert.equal(c.ok, true);
  assert.equal("website" in (c as { input: object }).input, false);
});

test("arguments that are not an object are refused as the body, with a working call", () => {
  for (const raw of [null, "name=Mohawk", [], 7]) {
    assert.deepEqual(checkRegistration(raw), { ok: false, fields: ["body"] }, JSON.stringify(raw));
    for (const s of SURFACES) {
      const r = refusalFor(raw, s);
      assert.match(r.message, /not a JSON object/);
      assertTeachesTheCall(r.hint);
    }
  }
});

test("a field named body in the arguments is not mistaken for a non-object request", () => {
  assert.equal(checkRegistration({ name: "Mohawk Austin", accept_terms: true, body: 5 }).ok, true);
});

test("every field rule names its field", () => {
  for (const f of REGISTER_FIELDS) {
    if (f !== "body") assert.match(fieldRule(f, SITE), new RegExp(`^${f} is `));
  }
});

test("the missing-key refusal teaches every required argument, on both surfaces", () => {
  for (const s of SURFACES) {
    const hint = missingKeyRegisterHint(s, SITE);
    assertTeachesTheCall(hint);
    assert.match(hint, /https:\/\/crier\.network\/terms/);
    assert.match(hint, /refused you, its error names the field to fix/);
  }
});

test("register counter keys are bounded to our own vocabulary", () => {
  assert.equal(registerCounter.attempt("mcp"), "register:attempt:mcp");
  assert.equal(registerCounter.gained("rest"), "register:gained:rest");
  assert.equal(registerCounter.refused("rest", "terms_not_accepted"), "register:refused:rest:terms_not_accepted");
  assert.equal(registerCounter.refused("mcp", "a b:c" + "x".repeat(60)), "register:refused:mcp:abc" + "x".repeat(37));
  assert.equal(registerCounter.refused("mcp", "::"), "register:refused:mcp:internal_error");
  assert.equal(registerCounter.field("accept_terms"), "register:invalid_field:accept_terms");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyThrown, failureCounter } from "../lib/embed-outcome.ts";
import type { EmbedFailure } from "../lib/embed-outcome.ts";

const abort: EmbedFailure = { cause: "abort", ms: 8000 };

test("an attempt our timer cut off is an abort, whatever the error says", () => {
  const thrown = new DOMException("This operation was aborted", "AbortError");
  assert.deepEqual(classifyThrown(true, 5000, thrown), { cause: "abort", ms: 5000 });
  assert.deepEqual(classifyThrown(false, 5000, new TypeError("fetch failed")), { cause: "network", message: "fetch failed" });
});

test("aborts and every other failure are counted under separate keys", () => {
  assert.equal(failureCounter(abort), "error:embed_abort");
  assert.equal(failureCounter({ cause: "status", status: 502 }), "error:embed_error");
  assert.equal(failureCounter({ cause: "network", message: "ECONNRESET" }), "error:embed_error");
});


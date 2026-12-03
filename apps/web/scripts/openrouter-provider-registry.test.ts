import assert from "node:assert/strict";
import test from "node:test";
import { applyTextPolicy, resolveTextPolicy } from "../src/lib/server/openrouter-provider-registry";

test("wildcard blocks win and blocked tips do not alter either request format", () => {
  const policy = resolveTextPolicy([
    { provider_slug: "family/*", status: "block", request_tips: { max_tokens_cap: 1 } },
    { provider_slug: "family/fast", status: "prefer", request_tips: null },
    { provider_slug: "preferred", status: "prefer", request_tips: { max_tokens_cap: 50, no_strict_schema: true } },
  ], ["family/fast", "family/slow", "family/fast/us", "other"]);
  const provider = { ignore: ["family/fast", "family/slow", "family/fast/us"], order: ["preferred"] };

  assert.deepEqual(applyTextPolicy({ model: "model", max_tokens: 500 }, policy, "chat"), {
    model: "model", max_tokens: 50, provider,
  });
  const request = { model: "model", text: { format: { strict: true, name: "test" } } };
  assert.deepEqual(applyTextPolicy(request, policy, "responses"), {
    model: "model", max_output_tokens: 50, text: { format: { strict: false, name: "test" } }, provider,
  });
  assert.equal(request.text.format.strict, true);
});

test("an empty registry preserves normal routing", () => {
  const request = { model: "model", max_tokens: 100 };
  assert.deepEqual(applyTextPolicy(request, resolveTextPolicy([], []), "chat"), request);
});

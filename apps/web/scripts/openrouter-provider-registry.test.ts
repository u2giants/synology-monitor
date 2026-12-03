import assert from "node:assert/strict";
import test from "node:test";
import { POST as receiveObservation } from "../src/app/api/internal/openrouter-observations/route";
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

test("reviewer observation intake authenticates and bounds requests before accessing the database", async () => {
  const tokenName = "OPENROUTER_REVIEWER_REPORTER_TOKEN";
  const previousToken = process.env[tokenName];
  const request = (token: string, body: string) => new Request("https://example.test", {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body,
  });
  try {
    process.env[tokenName] = "test-observation-token";
    assert.equal((await receiveObservation(request("wrong-observation-token", "{}"))).status, 401);
    assert.equal((await receiveObservation(request("test-observation-token", "{}"))).status, 400);
    assert.equal((await receiveObservation(request("test-observation-token", "x".repeat(1025)))).status, 413);
  } finally {
    if (previousToken === undefined) delete process.env[tokenName];
    else process.env[tokenName] = previousToken;
  }
});

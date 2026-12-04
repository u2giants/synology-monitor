import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { POST as receiveObservation } from "../src/app/api/internal/openrouter-observations/route";
import { callModel } from "../src/lib/server/ai/call-model";
import { block } from "../src/lib/server/ai/context-compiler";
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

test("the configured stage-model path sends company policy and records OpenRouter outcomes", async (t) => {
  const model = "example/stage-model";
  const configuration = {
    OPENROUTER_STAGE_MODEL: model,
    OPENROUTER_API_KEY: "fixture",
    OPENROUTER_REGISTRY_DATABASE_URL: "postgres://localhost/never-connect",
    OPENROUTER_REGISTRY_CA_CERT: "fixture",
  };
  const previous = new Map(Object.keys(configuration).map(key => [key, process.env[key]]));
  Object.assign(process.env, configuration);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const observations: unknown[][] = [];
  t.mock.method(Pool.prototype, "query", async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM core.ai_provider_registry")) {
      assert.deepEqual(params, [model]);
      return { rows: [
        { provider_slug: "sail/*", status: "block", request_tips: null },
        { provider_slug: "fireworks", status: "prefer", request_tips: { max_tokens_cap: 50 } },
      ] };
    }
    assert.match(sql, /report_monitor_ai_provider_observation/);
    observations.push(params);
    return { rows: [] };
  });

  let fail = false;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.host, "openrouter.ai");
    if (url.pathname === "/api/v1/models/user") {
      return Response.json({ data: [{
        id: model, supported_parameters: ["response_format", "tools"], architecture: { output_modalities: ["text"] },
      }] });
    }
    if (url.pathname.endsWith("/endpoints")) {
      return Response.json({ data: { endpoints: [{ tag: "sail/fp4/us" }, { tag: "fireworks" }] } });
    }
    assert.equal(url.pathname, "/api/v1/chat/completions");
    calls += 1;
    const body = JSON.parse(typeof init?.body === "string" ? init.body : await (input as Request).text());
    assert.equal(body.model, model);
    assert.deepEqual(body.provider, { ignore: ["sail/fp4/us"], order: ["fireworks"], require_parameters: true });
    assert.equal(body.max_tokens, 50);
    if (fail) return Response.json({ error: { message: "private synthetic prompt", metadata: { provider_name: "Fireworks" } } }, { status: 400 });
    return Response.json({
      id: "gen-fixture",
      provider: "Fireworks",
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
    });
  });

  const request = {
    model: `openrouter/${model}`,
    effort: "minimal" as const,
    blocks: [block.stable("system", "A synthetic fixture"), block.dynamic("user", "Reply OK")],
  };
  const served = await callModel(request);
  assert.equal(served.servingProvider, "fireworks");
  assert.equal(served.responseId, "gen-fixture");
  fail = true;
  await assert.rejects(callModel(request), { status: 400 });
  assert.equal(calls, 2);
  assert.deepEqual(observations, [
    [model, "fireworks", "ok", null],
    [model, "fireworks", "http_error", "http=400"],
  ]);
});

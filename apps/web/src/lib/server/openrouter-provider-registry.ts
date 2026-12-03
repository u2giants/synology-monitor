import { Pool } from "pg";

export const OPENROUTER = "https://openrouter.ai/api/v1";
const RULE_LIFETIME = 60 * 60 * 1000;
const RETRY_DELAY = 30_000;
const SLUG = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/;

type Tips = { max_tokens_cap?: number; no_strict_schema?: boolean };
type Rule = { provider_slug: string; status: "allow" | "prefer" | "block"; request_tips: Tips | null };
type Policy = { ignore: string[]; order: string[]; tips: Tips };

function cached<T>(load: (model: string) => Promise<T>) {
  const entries = new Map<string, { value: T; expires: number }>();
  const pending = new Map<string, Promise<T>>();
  return (model: string): Promise<T> => {
    const prior = entries.get(model);
    if (prior && Date.now() < prior.expires) return Promise.resolve(prior.value);
    const active = pending.get(model);
    if (active) return active;
    const request = load(model).then(value => {
      entries.set(model, { value, expires: Date.now() + RULE_LIFETIME });
      return value;
    }).catch(() => {
      if (!prior) throw new Error("OpenRouter provider rules are temporarily unavailable");
      console.warn("OpenRouter provider registry refresh failed; using the last successful policy");
      entries.set(model, { value: prior.value, expires: Date.now() + RETRY_DELAY });
      return prior.value;
    }).finally(() => pending.delete(model));
    pending.set(model, request);
    return request;
  };
}

let pool: Pool | undefined;
let reporterPool: Pool | undefined;
function openRegistryPool(url: string | undefined) {
  const ca = process.env.OPENROUTER_REGISTRY_CA_CERT;
  if (!url || !ca) throw new Error("OpenRouter provider registry is not configured");
  // Keep TLS settings separate from the URL so pg cannot override certificate verification.
  const connection = new URL(url);
  if (connection.search) throw new Error("OpenRouter registry connection URL must omit query parameters");
  return new Pool({
    connectionString: url,
    ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 3_000,
    query_timeout: 4_000,
    max: 2,
  }).on("error", () => console.warn("OpenRouter provider registry lost an idle connection"));
}

function registryDb() {
  return pool ??= openRegistryPool(process.env.OPENROUTER_REGISTRY_DATABASE_URL);
}

export async function reportReviewerOpenRouter(model: string, provider: string, outcome: string, status: number | null) {
  reporterPool ??= openRegistryPool(process.env.OPENROUTER_REVIEWER_REPORTER_DATABASE_URL);
  await reporterPool.query(
    "SELECT core.report_ai_devops_provider_observation($1, $2, $3, $4)",
    [model, provider, outcome, status === null ? null : `http=${status}`],
  );
}

const rulesFor = cached(async model => {
  const result = await registryDb().query<Rule>(
    `SELECT provider_slug, status, request_tips
     FROM core.ai_provider_registry
     WHERE model_id = $1 AND task_scope IN ('text', '*')
     ORDER BY task_scope, provider_slug`,
    [model],
  );
  return result.rows;
});

const endpointsFor = cached(async model => {
  const path = model.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(`${OPENROUTER}/models/${path}/endpoints`, {
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error("OpenRouter endpoint catalog unavailable");
  const { data } = await response.json();
  return (data.endpoints as Array<{ tag?: string }>).flatMap(({ tag }) =>
    typeof tag === "string" && SLUG.test(tag.toLowerCase()) ? [tag.toLowerCase()] : [],
  );
});

export function resolveTextPolicy(rules: Rule[], endpoints: string[]): Policy {
  const matches = new Map<string, Rule[]>();
  for (const rule of rules) {
    const slug = rule.provider_slug.toLowerCase();
    const tags = slug.endsWith("/*")
      ? endpoints.filter(tag => tag.startsWith(slug.slice(0, -1)))
      : [slug];
    for (const tag of tags) {
      const previous = matches.get(tag) ?? [];
      matches.set(tag, [...previous, rule]);
    }
  }
  const policy: Policy = { ignore: [], order: [], tips: {} };
  for (const [tag, applicable] of matches) {
    if (applicable.some(rule => rule.status === "block")) {
      policy.ignore.push(tag);
      continue;
    }
    if (applicable.some(rule => rule.status === "prefer")) policy.order.push(tag);
    for (const { request_tips: tips } of applicable) {
      if (tips?.no_strict_schema) policy.tips.no_strict_schema = true;
      const cap = tips?.max_tokens_cap;
      if (typeof cap === "number" && Number.isInteger(cap) && cap > 0) {
        policy.tips.max_tokens_cap = Math.min(policy.tips.max_tokens_cap ?? cap, cap);
      }
    }
  }
  return policy;
}

export type OpenRouterPayload = {
  model: string;
  provider?: Record<string, unknown>;
  max_tokens?: number;
  max_output_tokens?: number;
  text?: { format?: { strict?: boolean } };
};

export function applyTextPolicy<T extends OpenRouterPayload>(request: T, policy: Policy, mode: "chat" | "responses") {
  const { ignore, order, tips } = policy;
  const tokenField = mode === "chat" ? "max_tokens" : "max_output_tokens";
  const provider = {
    ...request.provider,
    ...(ignore.length ? { ignore } : {}),
    ...(order.length ? { order } : {}),
  };
  return {
    ...request,
    ...(Object.keys(provider).length ? { provider } : {}),
    ...(tips.max_tokens_cap ? {
      [tokenField]: Math.min(request[tokenField] ?? tips.max_tokens_cap, tips.max_tokens_cap),
    } : {}),
    ...(tips.no_strict_schema && request.text?.format ? {
      text: { ...request.text, format: { ...request.text.format, strict: false } },
    } : {}),
  };
}

type Outcome = "ok" | "http_error" | "timeout" | "schema_invalid" | "other";

type Endpoint = { tag?: unknown; slug?: unknown; provider?: unknown; selected?: boolean; status?: number };
type ProviderResponse = {
  openrouter_metadata?: { endpoints?: { available?: Endpoint[] }; attempts?: Endpoint[] };
  error?: unknown;
  provider?: unknown;
};
export function observedOpenRouterProvider(body: ProviderResponse) {
  const metadata = body.openrouter_metadata;
  const selected = metadata?.endpoints?.available?.find(endpoint => endpoint.selected);
  const lastAttempt = metadata?.attempts?.at(-1);
  const served = selected ?? metadata?.attempts?.find(
    ({ status }) => typeof status === "number" && status >= 200 && status < 300,
  ) ?? lastAttempt;
  const error = body.error as { metadata?: { provider_name?: unknown } } | undefined;
  const candidate = served?.tag ?? served?.slug ?? served?.provider ?? error?.metadata?.provider_name ?? body.provider;
  if (typeof candidate !== "string") return "unknown";
  const slug = candidate.trim().toLowerCase().replace(/\s+/g, "-");
  return SLUG.test(slug) ? slug : "unknown";
}

export async function reportOpenRouter(model: string, outcome: Outcome, body: ProviderResponse = {}, status?: number) {
  try {
    await registryDb().query(
      "SELECT core.report_monitor_ai_provider_observation($1, $2, $3, $4)",
      [model.split(":")[0].toLowerCase(), observedOpenRouterProvider(body), outcome, status ? `http=${status}` : null],
    );
  } catch {
    console.warn("OpenRouter provider observation could not be recorded");
  }
}

export async function prepareOpenRouter<T extends OpenRouterPayload>(request: T, mode: "chat" | "responses") {
  const model = request.model.split(":")[0].trim().toLowerCase();
  const rules = await rulesFor(model);
  const endpoints = rules.some(rule => rule.provider_slug.endsWith("/*")) ? await endpointsFor(model) : [];
  return applyTextPolicy(request, resolveTextPolicy(rules, endpoints), mode);
}

export const OPENROUTER_METADATA = { "X-OpenRouter-Metadata": "enabled" };

export function configuredOpenRouterStageModel() {
  const model = process.env.OPENROUTER_STAGE_MODEL?.trim();
  if (!model) return null;
  if (!/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i.test(model)) {
    throw new Error("OPENROUTER_STAGE_MODEL must be an OpenRouter model ID in author/model format");
  }
  return { model, stageId: `openrouter/${model}` };
}

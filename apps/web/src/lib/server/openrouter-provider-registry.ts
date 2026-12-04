import { Pool } from "pg";

export const OPENROUTER = "https://openrouter.ai/api/v1";
const RULE_LIFETIME = 60 * 60 * 1000;
const RETRY_DELAY = 30_000;
const SLUG = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/;

type Tips = { max_tokens_cap?: number; no_strict_schema?: boolean; image_as_base64?: boolean };
type Price = number | string | null | undefined;
export type Rule = {
  model_id?: string;
  provider_slug: string;
  task_scope?: string;
  status: string;
  request_tips: (Tips & Record<string, unknown>) | null;
  price_prompt?: Price;
  price_completion?: Price;
  price_checked_at?: string | Date | null;
};
type Policy = {
  ignore: string[];
  order: string[];
  tips: Tips;
  /** "price" when the registry wants OpenRouter's cheapest-first routing over the unblocked list. */
  sort?: "price";
};

export const TEXT_SCOPES = ["text"];
// Owner rule (popcre/shared-db#7499): validated order is trusted only if prices were checked within 8 hours.
export const PRICE_SNAPSHOT_FRESHNESS_MS = 8 * 60 * 60 * 1000;
const VALIDATED = new Set(["validated", "prefer"]);
const KNOWN_STATUS = new Set(["allow", "block", "validated", "prefer"]);
const RULE_SLUG = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;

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

// All rows of the model are read (any scope) because the price snapshot time is per model.
const RULE_COLUMNS = "model_id, provider_slug, task_scope, status, request_tips";
const PRICE_COLUMNS = "price_prompt, price_completion, price_checked_at";
const ruleQuery = (columns: string) =>
  `SELECT ${columns} FROM core.ai_provider_registry WHERE model_id = $1 ORDER BY task_scope, provider_slug`;

export async function loadProviderRules(db: Pick<Pool, "query">, model: string): Promise<Rule[]> {
  try {
    return (await db.query<Rule>(ruleQuery(`${RULE_COLUMNS}, ${PRICE_COLUMNS}`), [model])).rows;
  } catch (error) {
    // Before the shared-db price migration is promoted (or before its column grants reach this role)
    // the price columns are missing or unreadable; keep routing on the five original columns.
    const code = (error as { code?: unknown }).code;
    if (code !== "42703" && code !== "42501") throw error;
    return (await db.query<Rule>(ruleQuery(RULE_COLUMNS), [model])).rows;
  }
}

const rulesFor = cached(model => loadProviderRules(registryDb(), model));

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

function parsePrice(value: Price) {
  if (value === null || value === undefined || value === "") return null;
  const price = typeof value === "number" ? value : Number(value);
  return Number.isFinite(price) && price >= 0 ? price : null;
}

function rulePrice(rule: Rule) {
  const prompt = parsePrice(rule.price_prompt);
  const completion = parsePrice(rule.price_completion);
  return prompt === null || completion === null ? null : prompt + completion;
}

function snapshotIsFresh(rules: Rule[], now: number) {
  let latest = -Infinity;
  for (const { price_checked_at: checked } of rules) {
    if (!checked) continue;
    const time = checked instanceof Date ? checked.getTime() : Date.parse(checked);
    if (Number.isFinite(time)) latest = Math.max(latest, time);
  }
  return Number.isFinite(latest) && now - latest <= PRICE_SNAPSHOT_FRESHNESS_MS;
}

/**
 * The company provider rule (popcre/shared-db#7499, docs/ai-provider-registry.md in shared-db):
 * blocks always go to `ignore`; validated (or legacy `prefer`) providers are ordered cheapest first
 * only while the model's price snapshot is under 8 hours old, otherwise OpenRouter sorts the full
 * unblocked list by price. `rules` are every registry row of the model; `scopes` picks the matching ones.
 */
export function resolveTextPolicy(
  rules: Rule[], endpoints: string[], scopes: string[] = TEXT_SCOPES, now = Date.now(),
): Policy {
  const fresh = snapshotIsFresh(rules, now);
  const matches = new Map<string, Rule[]>();
  for (const rule of rules) {
    if (!KNOWN_STATUS.has(rule.status)) continue;
    if (rule.task_scope !== undefined && rule.task_scope !== "*" && !scopes.includes(rule.task_scope)) continue;
    const slug = rule.provider_slug.trim().toLowerCase();
    const family = slug.endsWith("/*") ? slug.slice(0, -2) : null;
    if (!RULE_SLUG.test(family ?? slug)) continue;
    const tags = family !== null ? endpoints.filter(tag => tag.startsWith(`${family}/`)) : [slug];
    for (const tag of tags) {
      const previous = matches.get(tag) ?? [];
      matches.set(tag, [...previous, rule]);
    }
  }
  const policy: Policy = { ignore: [], order: [], tips: {} };
  const validated: Array<{ tag: string; price: number | null }> = [];
  for (const [tag, applicable] of matches) {
    if (applicable.some(rule => rule.status === "block")) {
      policy.ignore.push(tag);
      continue;
    }
    const chosen = applicable.filter(rule => VALIDATED.has(rule.status));
    if (chosen.length) {
      const prices = chosen.map(rulePrice).filter((price): price is number => price !== null);
      validated.push({ tag, price: prices.length ? Math.min(...prices) : null });
    }
    for (const { request_tips: tips } of applicable) {
      if (tips?.no_strict_schema === true) policy.tips.no_strict_schema = true;
      if (tips?.image_as_base64 === true) policy.tips.image_as_base64 = true;
      const cap = tips?.max_tokens_cap;
      if (typeof cap === "number" && Number.isInteger(cap) && cap > 0) {
        policy.tips.max_tokens_cap = Math.min(policy.tips.max_tokens_cap ?? cap, cap);
      }
    }
  }
  if (fresh && validated.length) {
    validated.sort((a, b) =>
      a.price === b.price ? a.tag.localeCompare(b.tag)
        : a.price === null ? 1 : b.price === null ? -1 : a.price - b.price || a.tag.localeCompare(b.tag));
    policy.order = validated.map(({ tag }) => tag);
  } else {
    policy.sort = "price";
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

function stringList(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// A caller hard pin (allow_fallbacks false with order/only) keeps its routing; the registry only adds blocks.
function routeProvider(caller: Record<string, unknown> | undefined, policy: Policy) {
  const provider: Record<string, unknown> = { ...caller };
  const ignore = [...new Set([...stringList(caller?.ignore), ...policy.ignore])];
  if (ignore.length) provider.ignore = ignore;
  const callerOrder = stringList(caller?.order);
  const hardPin = caller?.allow_fallbacks === false && (callerOrder.length > 0 || stringList(caller?.only).length > 0);
  if (hardPin) return provider;
  if (policy.order.length) {
    provider.order = [...new Set([...policy.order, ...callerOrder])];
    if (caller?.allow_fallbacks === undefined) provider.allow_fallbacks = true;
  } else if (policy.sort && caller?.sort === undefined && callerOrder.length === 0) {
    provider.sort = policy.sort;
  }
  return provider;
}

export function applyTextPolicy<T extends OpenRouterPayload>(request: T, policy: Policy, mode: "chat" | "responses") {
  const { tips } = policy;
  const tokenField = mode === "chat" ? "max_tokens" : "max_output_tokens";
  const provider = routeProvider(request.provider, policy);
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

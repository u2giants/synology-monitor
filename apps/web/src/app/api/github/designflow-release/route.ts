import { createHmac, sign, timingSafeEqual } from "node:crypto";

export const runtime = "nodejs";

const github = "https://api.github.com";
const centralRepo = "popcre/shared-db";
const consumers = new Set(
  ["backend", "bff", "data-syncing", "frontend", "item-master", "tracking"]
    .map((name) => "popcre/designflow-" + name)
);
const pullRequestActions = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);
const maxBodyBytes = 1024 * 1024;

type Event = {
  ref?: string;
  deleted?: boolean;
  action?: string;
  repository?: { full_name?: string };
  pull_request?: {
    base?: { ref?: string; repo?: { full_name?: string } };
    head?: { repo?: { full_name?: string } };
  };
};

function matchesEvent(kind: string | null, event: Event) {
  const repository = event?.repository?.full_name;
  if (!repository || !consumers.has(repository)) return false;
  if (kind === "push") {
    return !event.deleted && (event.ref === "refs/heads/main" || event.ref === "refs/heads/develop");
  }
  return kind === "pull_request" && pullRequestActions.has(event.action ?? "")
    && event.pull_request?.base?.ref === "main"
    && event.pull_request.base.repo?.full_name === repository
    && event.pull_request.head?.repo?.full_name === repository;
}

async function dispatch(appId: string, privateKey: string) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: now - 30, exp: now + 300, iss: appId });
  const jwt = claims + "." + sign("RSA-SHA256", Buffer.from(claims), privateKey).toString("base64url");
  async function api(path: string, authorization: string, body?: object) {
    return fetch(github + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + authorization,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  }
  const installation = await api("/repos/" + centralRepo + "/installation", jwt);
  if (!installation.ok) throw new Error("installation lookup failed");
  const { id } = await installation.json();
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("invalid installation");
  const credentials = await api("/app/installations/" + id + "/access_tokens", jwt, {
    repositories: ["shared-db"],
    permissions: { actions: "write" },
  });
  if (!credentials.ok) throw new Error("installation token request failed");
  const { token } = await credentials.json();
  if (typeof token !== "string" || !token) throw new Error("invalid installation token");
  try {
    const result = await api("/repos/" + centralRepo + "/actions/workflows/designflow-db-release.yml/dispatches", token, {
      ref: "main",
    });
    if (!result.ok) throw new Error("release observer request failed");
  } finally {
    await fetch(github + "/installation/token", {
      method: "DELETE",
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined);
  }
}

export async function POST(request: Request) {
  const secret = process.env.DESIGNFLOW_RELEASE_WEBHOOK_SECRET;
  const appId = process.env.DESIGNFLOW_RELEASE_APP_ID;
  const privateKey = process.env.DESIGNFLOW_RELEASE_APP_KEY;
  if (!secret || !appId || !privateKey) return new Response(null, { status: 503 });
  const signature = request.headers.get("x-hub-signature-256");
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return new Response(null, { status: 401 });
  if (!request.body) return new Response(null, { status: 400 });

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBodyBytes) {
      await reader.cancel();
      return new Response(null, { status: 413 });
    }
    chunks.push(value);
  }
  const raw = Buffer.concat(chunks, size);
  const expected = createHmac("sha256", secret).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) return new Response(null, { status: 401 });

  let event: Event;
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!matchesEvent(request.headers.get("x-github-event"), event)) return new Response(null, { status: 204 });

  try {
    await dispatch(appId, privateKey);
    return new Response(null, { status: 202 });
  } catch {
    console.error("DesignFlow release observer dispatch failed");
    return new Response(null, { status: 502 });
  }
}

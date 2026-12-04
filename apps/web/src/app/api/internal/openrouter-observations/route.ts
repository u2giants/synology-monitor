import { timingSafeEqual } from "node:crypto";
import { reportReviewerOpenRouter } from "@/lib/server/openrouter-provider-registry";

const modelId = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)+$/;
const providerSlug = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/;
const outcomes = new Set(["ok", "http_error", "timeout", "other"]);
const maxBodyBytes = 1024;

export async function POST(request: Request) {
  const token = process.env.OPENROUTER_REVIEWER_REPORTER_TOKEN;
  if (!token) return new Response(null, { status: 503 });
  const expected = Buffer.from(`Bearer ${token}`);
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return new Response(null, { status: 401 });
  }
  if (!request.body) return new Response(null, { status: 400 });

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let payload: unknown;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBodyBytes) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      chunks.push(value);
    }
    payload = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!payload || typeof payload !== "object") return new Response(null, { status: 400 });
  const { model, provider, outcome, status } = payload as Record<string, unknown>;
  if (typeof model !== "string" || model.length > 200 || !modelId.test(model)
    || typeof provider !== "string" || provider.length > 200 || !providerSlug.test(provider)
    || typeof outcome !== "string" || !outcomes.has(outcome)
    || (status !== null
      && (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599))) {
    return new Response(null, { status: 400 });
  }

  try {
    await reportReviewerOpenRouter(model, provider, outcome, status);
    return new Response(null, { status: 204 });
  } catch {
    console.warn("Reviewer provider observation could not be recorded");
    return new Response(null, { status: 503 });
  }
}

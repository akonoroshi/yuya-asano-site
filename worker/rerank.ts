// Voyage rerank (https://docs.voyageai.com/reference/reranker-api): re-orders the Vectorize
// candidates by relevance to the question. Multilingual, so Japanese questions rank English
// paper chunks without translations (tools/rag-eval: S@4 0.74 -> 0.89 EN, 0.70 -> 0.91 JA).
//
// Optional by design: with no VOYAGE_API_KEY, an API error, or no answer within
// RERANK_TIMEOUT_MS, the caller keeps the Vectorize order, so a slow or failed call
// costs at most the timeout and never breaks the chat.
import type { ChatEnv } from "./env.ts";

const ENDPOINT = "https://api.voyageai.com/v1/rerank";
const DEFAULT_MODEL = "rerank-2.5";
const DEFAULT_TIMEOUT_MS = 800;

export type RerankResult =
  | { ok: true; order: number[]; ms: number; tokens: number }
  | { ok: false; reason: string; ms: number };

/** Indices of `documents`, most relevant first, or why the Vectorize order should be kept. */
export async function rerank(env: ChatEnv, query: string, documents: string[]): Promise<RerankResult> {
  const t0 = Date.now();
  if (!env.VOYAGE_API_KEY) return { ok: false, reason: "no_key", ms: 0 };
  if (documents.length < 2) return { ok: false, reason: "nothing_to_rerank", ms: 0 };
  const timeout = Number(env.RERANK_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.VOYAGE_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, documents, model: env.RERANK_MODEL || DEFAULT_MODEL, truncation: true }),
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) return { ok: false, reason: `http_${res.status}`, ms: Date.now() - t0 };
    const body = (await res.json()) as { data?: { index?: unknown; relevance_score?: unknown }[]; usage?: { total_tokens?: unknown } };
    const scored = (body.data ?? []).filter(
      (d): d is { index: number; relevance_score: number } =>
        Number.isInteger(d.index) && (d.index as number) >= 0 && (d.index as number) < documents.length && typeof d.relevance_score === "number",
    );
    const order = scored.sort((a, b) => b.relevance_score - a.relevance_score).map((d) => d.index);
    // Every document exactly once, or the response isn't trustworthy.
    if (order.length !== documents.length || new Set(order).size !== documents.length) {
      return { ok: false, reason: "bad_response", ms: Date.now() - t0 };
    }
    return { ok: true, order, ms: Date.now() - t0, tokens: Number(body.usage?.total_tokens) || 0 };
  } catch (e) {
    const name = (e as { name?: string })?.name;
    return { ok: false, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "error", ms: Date.now() - t0 };
  }
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { gemini } from "../../worker/llm.ts";
import type { ChatEnv } from "../../worker/env.ts";

const env = {
  GEMINI_API_KEY: "test-key",
  GEMINI_MODEL: "primary",
  GEMINI_THINKING_LEVEL: "minimal",
  GEMINI_FIRST_TEXT_TIMEOUT_MS: "50",
  AI_GATEWAY_ID: "",
} as ChatEnv;

const encoder = new TextEncoder();
function event(parts: { text: string; thought?: boolean }[]) {
  return encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts } }] })}\n\n`);
}

async function collect(stream: AsyncIterable<string>) {
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

test("alternate Gemini model uses its own thinking level", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    assert.match(String(url), /models\/alternate:streamGenerateContent/);
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: "high" });
    return new Response(event([{ text: "answer" }]));
  });
  assert.deepEqual(await collect(gemini(env, "system", [], { id: "alternate", thinkingLevel: "high" })), ["answer"]);
});

test("thoughts and partial SSE do not satisfy the first visible text deadline", async (t) => {
  let signal: AbortSignal | null | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    signal = init?.signal;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(event([{ text: "private", thought: true }]));
        controller.enqueue(encoder.encode('data: {"candidates":'));
        signal?.addEventListener("abort", () => controller.error(signal?.reason), { once: true });
      },
    }));
  });
  await assert.rejects(collect(gemini(env, "system", [])));
  assert.equal(signal?.aborted, true);
});

test("visible text clears the first text deadline while the stream continues", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(event([{ text: "private", thought: true }, { text: "first" }]));
        const timer = setTimeout(() => {
          controller.enqueue(event([{ text: " second" }]));
          controller.close();
        }, 120);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          controller.error(signal.reason);
        }, { once: true });
      },
    }));
  });
  assert.deepEqual(await collect(gemini(env, "system", [])), ["first", " second"]);
});

test("a completed stream without visible text fails", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(event([{ text: "private", thought: true }])));
  await assert.rejects(collect(gemini(env, "system", [])), /text|empty|response/i);
});

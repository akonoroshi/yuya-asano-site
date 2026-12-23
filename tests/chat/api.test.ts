import assert from "node:assert/strict";
import { test } from "node:test";
import { streamChat } from "../../src/lib/chat/api.ts";
import type { ChatMessage, ServerEvent } from "../../src/lib/chat/types.ts";

const messages: ChatMessage[] = [{ role: "user", content: "What did Yuya study?" }];
const meta = { type: "meta", mode: "llm", voice: true } satisfies ServerEvent;
const delta = { type: "delta", text: "Yuya studied" } satisfies ServerEvent;
const unavailable = { type: "error", code: "unavailable" } satisfies ServerEvent;
const done = { type: "done" } satisfies ServerEvent;

for (const [name, sent, expected] of [
  ["before an answer", [meta], [meta, unavailable]],
  ["after partial text", [meta, delta], [meta, delta, { type: "error", code: "interrupted" }]],
  ["after a reported error", [meta, unavailable], [meta, unavailable]],
  ["with an empty completed reply", [meta, done], [meta, unavailable, done]],
  ["with only split behavior tags", [meta, { type: "delta", text: "[emo:" }, { type: "delta", text: "happy]" }, done],
    [meta, { type: "delta", text: "[emo:" }, { type: "delta", text: "happy]" }, unavailable, done]],
  ["after a complete reply", [meta, delta, done], [meta, delta, done]],
] as const) {
  test(`chat stream closes ${name}`, async (t) => {
    const body = sent.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    t.mock.method(globalThis, "fetch", async () => new Response(body));
    assert.deepEqual(await Array.fromAsync(streamChat({ lang: "en", messages })), expected);
  });
}

test("a connection that stalls after metadata still yields the fallback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let upstreamCancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(meta)}\n\n`));
    },
    cancel() { upstreamCancelled = true; },
  })));
  const stream = streamChat({ lang: "en", messages });
  assert.deepEqual(await stream.next(), { value: meta, done: false });
  const waiting = stream.next();
  t.mock.timers.tick(30_000);
  assert.deepEqual(await waiting, { value: unavailable, done: false });
  assert.equal((await stream.next()).done, true);
  assert.equal(upstreamCancelled, true);
});

test("a visitor cancellation stays quiet", async (t) => {
  const abort = new AbortController();
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(meta)}\n\n`));
    },
  })));
  const stream = streamChat({ lang: "en", messages }, abort.signal);
  assert.deepEqual(await stream.next(), { value: meta, done: false });
  const waiting = stream.next();
  abort.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});

test("a fetch that stalls before headers yields the fallback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  }));
  const result = Array.fromAsync(streamChat({ lang: "en", messages }));
  t.mock.timers.tick(30_000);
  assert.deepEqual(await result, [unavailable]);
});

test("a stream that stalls after partial text yields the interrupted fallback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const frame = (event: ServerEvent) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(frame(delta));
    },
  })));
  const stream = streamChat({ lang: "en", messages });
  assert.deepEqual(await stream.next(), { value: delta, done: false });
  const waiting = stream.next();
  t.mock.timers.tick(10_000);
  assert.deepEqual(await waiting, { value: { type: "error", code: "interrupted" }, done: false });
  assert.equal((await stream.next()).done, true);
});

test("continuing answer text refreshes the idle deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let send!: (event: ServerEvent) => void;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      send = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      send(delta);
    },
  })));
  const stream = streamChat({ lang: "en", messages });
  assert.deepEqual((await stream.next()).value, delta);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(9000);
    send(delta);
    assert.deepEqual((await stream.next()).value, delta);
  }
  send(done);
  assert.deepEqual((await stream.next()).value, done);
  assert.equal((await stream.next()).done, true);
});

import { gemini } from "./llm.ts";
import { systemPrompt, type Passage } from "./prompt.ts";
import type { ChatEnv } from "./env.ts";
import type { Lang, ServerEvent } from "../src/lib/chat/types.ts";
import rawFixtures from "./flash-lite-benchmark-fixtures.json";

const models = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"];
const fixtures = rawFixtures as { lang: Lang; question: string; passages: Passage[] }[];

export async function flashLiteBenchmark(env: ChatEnv, trigger: string, ctx: ExecutionContext) {
  const target = env.FLASH_LITE_BENCHMARK_HASH;
  if (!target || !trigger.startsWith("Run paired model benchmark ")) return;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(trigger));
  if (Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("") !== target) return;

  const budget = env.BUDGET.get(env.BUDGET.idFromName("global"));
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const encoder = new TextEncoder();
  const send = (entry: ServerEvent) => writer.write(encoder.encode(`data: ${JSON.stringify(entry)}\n\n`));

  async function measure(model: string, fixture: typeof fixtures[number], index: number) {
    if (!(await budget.take("llm", Number(env.DAILY_LLM_LIMIT)))) return "Daily budget exhausted.";
    const system = systemPrompt(fixture.lang, fixture.passages, env.TTS_SENTENCE_SPEECH === "true");
    const startedAt = performance.now();
    let firstTextMs: number | undefined;
    let answer = "";
    let error: string | undefined;
    try {
      for await (const part of gemini(env, system, [{role: "user", content: fixture.question}], {id: model})) {
        if (firstTextMs === undefined) firstTextMs = Math.round(performance.now() - startedAt);
        answer += part;
      }
    } catch (cause) {
      error = String(cause);
    }
    console.log(JSON.stringify({ event: "flash_lite_benchmark", model, case: index + 1, lang: fixture.lang, firstTextMs, answer, error }));
    return `Case ${index + 1}, ${model}, ${firstTextMs ?? "no"} ms: ${error ?? answer}\n\n`;
  }

  ctx.waitUntil((async () => {
    try {
      await send({type: "meta", mode: "llm", sources: []});
      for (let i = 0; i < fixtures.length; i += 2) {
        const pair = fixtures.slice(i, i + 2);
        await Promise.all(pair.map(async (fixture, offset) => {
          const index = i + offset;
          const order = index % 2 === 0 ? models : [...models].reverse();
          for (const model of order) await send({type: "delta", text: await measure(model, fixture, index)});
        }));
      }
      await send({type: "done"});
    } finally {
      await writer.close();
    }
  })());
  return new Response(stream.readable, {headers: {"Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store"}});
}

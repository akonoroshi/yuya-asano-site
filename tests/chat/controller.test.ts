import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { chatStrings } from "../../src/data/chat/strings.ts";
import { ChatController, type Chip } from "../../src/lib/chat/controller.ts";
import { normalizeText } from "../../src/lib/chat/normalize.ts";
import type { ChatContext } from "../../src/lib/chat/types.ts";

const storage = new Map<string, string>();
Object.assign(globalThis, {
  window: new EventTarget(),
  matchMedia: () => ({ matches: true }),
  Worker: class {
    constructor() { assert.fail("these turns should not use phonetic matching"); }
  },
});
Object.defineProperty(globalThis, "sessionStorage", {
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  },
});

const scenarios = {
  en: { command: "Can we talk about something else?", question: "What is Yuya's research about?" },
  ja: { command: "話題を変えて。", question: "浅野さんの研究内容は何ですか？" },
} as const;

for (const lang of ["en", "ja"] as const) {
  test(`${lang}: an empty, dropped, or failed reply shows and cues the same prerecorded fallback`, async (t) => {
    const ctx: ChatContext = {
      lang, version: "test", start: [], pages: {}, entries: [], answers: {}, phrases: [], termReadings: {},
    };
    const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
    const meta = frame({ type: "meta", mode: "llm", voice: true });
    const done = frame({ type: "done" });
    const unavailable = { type: "error", code: "unavailable" };
    const responses = [
      new Response(meta + frame(unavailable) + done),
      new Response(meta + done),
      new Response(meta),
      Response.json({ error: "unavailable" }, { status: 503 }),
    ];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      if (input === `/chat/context.${lang}.json`) return Response.json(ctx);
      assert.equal(input, "/api/chat");
      const response = responses.shift();
      assert.ok(response);
      return response;
    });
    const captions: string[] = [];
    const voiceCues: string[] = [];
    const onError = (event: Event) => voiceCues.push((event as CustomEvent<{ text: string }>).detail.text);
    window.addEventListener("chat:reply-error", onError);
    t.after(() => window.removeEventListener("chat:reply-error", onError));
    storage.clear();
    const controller = new ChatController(lang, {
      showQuestion() {},
      startReply() {
        return { append() {}, finish() {}, fail: (text) => captions.push(text) };
      },
      setChips() {},
      setBusy() {},
    }, chatStrings[lang]);
    await controller.load();
    for (let i = 0; i < 4; i++) await controller.ask(`${scenarios[lang].question} ${i + 1}`, { source: "typed" });
    assert.deepEqual(captions, Array(4).fill(chatStrings[lang].errors.unavailable));
    assert.deepEqual(voiceCues, captions);
    assert.equal(responses.length, 0);
  });
}

for (const lang of ["en", "ja"] as const) {
  test(`${lang}: asking as entered after a correction plays the waiting line and sends the original question`, async (t) => {
    const { question } = scenarios[lang];
    const strings = chatStrings[lang];
    const original = lang === "en"
      ? `I'd like some context about the lab. ${question} Which projects involve robots?`
      : `ロボットの研究プロジェクトについて調べています。${question} 特に、説明の引き継ぎをどのように調べましたか？`;
    const ctx: ChatContext = {
      lang, version: "test", start: [], pages: {},
      entries: [{ id: "research", text: question, norm: normalizeText(question, lang), ph: "" }],
      answers: {
        research: { canonical: question, text: "FAQ reply", parents: [], children: [], alternatives: [], links: [] },
      },
      phrases: [], termReadings: {},
    };
    const sent: string[] = [];
    const waitingLines: string[] = [];
    const onFiller = (event: Event) => {
      waitingLines.push((event as CustomEvent<{ text: string }>).detail.text);
    };
    window.addEventListener("chat:filler", onFiller);
    t.after(() => window.removeEventListener("chat:filler", onFiller));
    storage.clear();
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === `/chat/context.${lang}.json`) return Response.json(ctx);
      assert.equal(input, "/api/chat");
      sent.push(JSON.parse(String(init?.body)).messages.at(-1).content);
      return new Response('data: {"type":"delta","text":"An LLM answer."}\n\ndata: {"type":"done"}\n\n');
    });
    let chips: Chip[] = [];
    const controller = new ChatController(lang, {
      showQuestion() {},
      startReply() {
        return { append() {}, finish() {}, fail: assert.fail };
      },
      setChips(list) { chips = list; },
      setBusy() {},
    }, strings);

    await controller.load();
    controller.setVoiceCaptions(true);
    for (const mode of ["chip", "typed", "voice"] as const) {
      await controller.ask(original, { source: "typed" });
      const choice = chips.find((chip) => chip.role === "as-said");
      assert.ok(choice);
      if (mode === "chip") await choice.onPick();
      else if (mode === "typed") await controller.ask(choice.label, { source: "typed" });
      else await controller.ask(choice.label, { source: "voice", alternatives: [choice.label] });
      assert.ok(!controller.isAwaitingConfirmation());
    }
    assert.deepEqual(sent, [original, original, original]);
    assert.equal(waitingLines.length, sent.length);
    assert.ok(waitingLines.every((line) => strings.fillers.includes(line)));
  });
}

for (const played of [false, true]) {
  test(`a hands-free retry ${played ? "skips a waiting line that started" : "keeps the waiting line if playback never started"}`, async (t) => {
    const ctx: ChatContext = {
      lang: "en", version: "test", start: [], pages: {},
      entries: [], answers: {}, phrases: [], termReadings: {},
    };
    const firstQuestion = "Tell me about his SIGDIAL 20 22/5";
    const waitingLine = "Let me see…";
    const requested: string[] = [];
    const waitingLines: string[] = [];
    const onFiller = (event: Event) => {
      waitingLines.push((event as CustomEvent<{ text: string }>).detail.text);
    };
    window.addEventListener("chat:filler", onFiller);
    t.after(() => window.removeEventListener("chat:filler", onFiller));
    storage.clear();
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => { requestStarted = resolve; });
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === "/chat/context.en.json") return Response.json(ctx);
      assert.equal(input, "/api/chat");
      requested.push(JSON.parse(String(init?.body)).messages.at(-1).content);
      if (requested.length === 1) {
        requestStarted();
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
        });
      }
      return new Response('data: {"type":"delta","text":"An LLM answer."}\n\ndata: {"type":"done"}\n\n');
    });
    const controller = new ChatController("en", {
      showQuestion() {},
      startReply() { return { append() {}, finish() {}, fail: assert.fail }; },
      setChips() {},
      setBusy() {},
    }, { ...chatStrings.en, fillers: [waitingLine] });
    t.mock.method(controller, "warmPhonemes", async () => false);
    await controller.load();
    controller.setVoiceCaptions(true);
    const ask = (question: string, waitingLineStarted = false) => controller.ask(question, {
      source: "voice", alternatives: [question], handsFree: true, waitingLineStarted,
    });

    const first = ask(firstQuestion);
    await started;

    if (played) window.dispatchEvent(new CustomEvent("voice:filler-started", { detail: { text: waitingLine } }));
    const takenBack = controller.retractPending();
    assert.deepEqual(takenBack, { question: firstQuestion, waitingLineStarted: played });
    await first;

    // Recognition can drop the continuation, in which case the site resends the same text.
    await ask(takenBack!.question, takenBack!.waitingLineStarted);
    assert.deepEqual(requested, [firstQuestion, firstQuestion]);
    assert.equal(waitingLines.length, played ? 1 : 2);

    await ask("How could those trade-offs be measured?");
    assert.equal(waitingLines.length, played ? 2 : 3, "a separate turn still gets a waiting line");
  });
}

test("typed LLM turns get an immediate waiting message with Voice off or on", async (t) => {
  const ctx: ChatContext = {
    lang: "en", version: "test", start: [], pages: {},
    entries: [], answers: {}, phrases: [], termReadings: {},
  };
  const filler = "Let me see…";
  const secondFiller = "Hmm, let me think.";
  const fillerEvents: string[] = [];
  const replies: string[] = [];
  const onFiller = (event: Event) => {
    fillerEvents.push((event as CustomEvent<{ text: string }>).detail.text);
  };
  window.addEventListener("chat:filler", onFiller);
  t.after(() => window.removeEventListener("chat:filler", onFiller));
  storage.clear();
  t.mock.method(Math, "random", () => 0.99);
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    if (input === "/chat/context.en.json") return Response.json(ctx);
    assert.equal(input, "/api/chat");
    return new Response('data: {"type":"delta","text":"An LLM answer."}\n\ndata: {"type":"done"}\n\n');
  });
  const controller = new ChatController("en", {
    showQuestion() {},
    startReply() {
      return { append(text) { replies.push(text); }, finish() {}, fail: assert.fail };
    },
    setChips() {},
    setBusy() {},
  }, { ...chatStrings.en, fillers: [secondFiller, filler] });

  await controller.load();
  await controller.ask("An unfamiliar question", { source: "typed" });
  assert.deepEqual(fillerEvents, [filler]);

  controller.setVoiceCaptions(true);
  const voicedTurn = controller.ask("Another unfamiliar question", { source: "typed" });
  assert.deepEqual(fillerEvents, [filler, secondFiller]);
  assert.equal(replies.length, 1, "the waiting line is emitted before the new reply");
  await voicedTurn;
  await controller.ask("One more unfamiliar question", { source: "typed" });
  assert.deepEqual(fillerEvents, [filler, secondFiller, filler]);
  assert.deepEqual(replies, ["An LLM answer.", "An LLM answer.", "An LLM answer."]);
});

for (const lang of ["en", "ja"] as const) {
  test(`${lang}: a spoken topic change picks the same reply and starting chips as the chip`, async (t) => {
    const { command, question } = scenarios[lang];
    const strings = chatStrings[lang];
    const answer = {
      canonical: question, chip: "Research", parents: [], children: [],
      text: "Research FAQ answer", alternatives: [], links: [],
    };
    const ctx: ChatContext = {
      lang, version: "test", start: ["research"], pages: { work: ["experience"] },
      entries: [{ id: "research", text: question, norm: normalizeText(question, lang), ph: "" }],
      answers: { research: answer, experience: { ...answer, chip: "Experience" } },
      phrases: [], termReadings: {},
    };
    const fetch = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      assert.equal(input, `/chat/context.${lang}.json`, "only the initial context should be fetched");
      return Response.json(ctx);
    });
    t.mock.method(Math, "random", () => 0);
    async function openChat() {
      storage.clear();
      let chips: Chip[] = [];
      let asked = "";
      let reply = "";
      const controller = new ChatController(lang, {
        showQuestion(text) { asked = text; },
        startReply() {
          reply = "";
          return { append(text) { reply += text; }, finish() {}, fail: assert.fail };
        },
        setChips(list) { chips = list; },
        setBusy() {},
      }, strings, "work");
      await controller.load();
      return {
        controller,
        get chips() { return chips; },
        snapshot() {
          const { log } = JSON.parse(storage.get(`chat:${lang}`)!);
          return { asked, reply, chips: chips.map((chip) => chip.label), log };
        },
      };
    }

    const clicked = await openChat();
    const chip = clicked.chips.find((candidate) => candidate.label === strings.somethingElse);
    assert.ok(chip);
    chip.onPick();
    await setImmediate();
    const expected = clicked.snapshot();
    assert.equal(expected.reply, strings.somethingElseReply[0]);
    assert.deepEqual(expected.chips, [answer.chip]);
    assert.deepEqual(expected.log, [
      { role: "user", text: strings.somethingElse },
      { role: "assistant", text: strings.somethingElseReply[0] },
    ]);

    const spoken = await openChat();
    await spoken.controller.ask(command, { source: "voice", alternatives: [command], handsFree: true });
    assert.deepEqual(spoken.snapshot(), expected);

    await spoken.controller.ask(question, { source: "voice", alternatives: [question], handsFree: true });
    assert.equal(spoken.snapshot().reply, answer.text);
    assert.equal(fetch.mock.callCount(), 2);
  });
}

for (const recordings of ["off", "matched", "fallback", "missing"]) {
  test(`ASR confirmation uses the matching phrasing or a recorded fallback (voice ${recordings})`, async (t) => {
    const transcript = "Tell me about your peach wreck ignition work";
    const canonical = "What was your Alexa Prize project?";
    const paraphrase = "Tell me about your speech recognition work";
    const answer = "Speech recognition FAQ answer";
    const ctx: ChatContext = {
      lang: "en", version: "test", start: [], pages: {},
      entries: [canonical, paraphrase].map((text) => ({
        id: "asr", text, norm: normalizeText(text, "en"), ph: "",
      })),
      answers: {
        asr: { canonical, text: answer, parents: [], children: [], alternatives: [], links: [] },
      },
      phrases: [], termReadings: {},
    };
    storage.clear();
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      assert.equal(input, "/chat/context.en.json");
      return Response.json(ctx);
    });
    t.mock.method(Math, "random", () => 0);
    let reply = "";
    let chips: Chip[] = [];
    const spoken: string[] = [];
    const onReply = (event: Event) => spoken.push((event as CustomEvent<{ text: string }>).detail.text);
    window.addEventListener("chat:reply-start", onReply);
    t.after(() => window.removeEventListener("chat:reply-start", onReply));
    const controller = new ChatController("en", {
      showQuestion() {},
      async hasRecordedReply(text) { return recordings === "matched" || (recordings === "fallback" && text.includes("Alexa Prize")); },
      startReply() {
        reply = "";
        return { append(text) { reply += text; }, finish() {}, fail: assert.fail };
      },
      setChips(list) { chips = list; },
      setBusy() {},
    }, chatStrings.en);
    await controller.load();
    controller.setVoiceCaptions(recordings !== "off");
    const prompt = controller.ask(transcript, { source: "voice", alternatives: [transcript, "Tell me about your speech recognation work"], handsFree: true });
    assert.ok(controller.isBusy());
    assert.ok(controller.isAwaitingConfirmation(), "a spoken choice can arrive during the prompt");
    await prompt;
    const expected = recordings === "fallback" ? canonical.slice(0, -1) : paraphrase;
    assert.equal(reply, `Wait, did you mean “${expected}”?`);
    assert.equal(spoken[0], reply);

    const yes = chips.find((chip) => chip.role === "yes");
    assert.ok(yes);
    await controller.ask("Yeah.", { source: "voice", alternatives: ["Yeah."], handsFree: true });
    await setImmediate();
    assert.equal(reply, answer);
    assert.ok(!controller.isAwaitingConfirmation());
    assert.deepEqual(JSON.parse(storage.get("chat:en")!).history, [
      { role: "user", content: paraphrase },
      { role: "assistant", content: answer },
    ]);
  });
}

for (const scripted of [false, true]) {
  test(`an interrupted ${scripted ? "scripted" : "generated"} reply releases the next turn without revealing queued text`, async (t) => {
    const question = "Tell me about the first project";
    const spoken = "Here is the first sentence.";
    const queued = "This sentence has not played.";
    const nextQuestion = "Can you explain a different project?";
    const ctx: ChatContext = {
      lang: "en", version: "test", start: [], pages: {},
      entries: [],
      answers: {
        first: { canonical: question, text: `${spoken} ${queued}`, parents: [], children: [], alternatives: [], links: [] },
      },
      phrases: [], termReadings: {},
    };
    storage.clear();
    t.mock.method(globalThis, "matchMedia", () => ({ matches: false }));
    let requestSignal: AbortSignal | null | undefined;
    let streamCancelled = false;
    let nextMessages: { role: string; content: string }[] = [];
    const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === "/chat/context.en.json") return Response.json(ctx);
      assert.equal(input, "/api/chat");
      const messages = JSON.parse(String(init?.body)).messages;
      if (messages.at(-1).content === nextQuestion) {
        nextMessages = messages;
        return new Response(frame({ type: "meta", voice: false }) + frame({ type: "delta", text: "The follow-up reply." }) + frame({ type: "done" }));
      }
      requestSignal = init?.signal;
      return new Response(new ReadableStream({
        start(stream) {
          const events = [
            { type: "meta", voice: true },
            { type: "delta", text: `${spoken} ${queued}` },
            { type: "say", text: spoken, exp: 1, sig: "test" },
          ];
          stream.enqueue(new TextEncoder().encode(events.map(frame).join("")));
        },
        cancel() { streamCancelled = true; },
      }));
    });

    const replies: string[] = [];
    let captionStarted!: () => void;
    const started = new Promise<void>((resolve) => { captionStarted = resolve; });
    const controller = new ChatController("en", {
      showQuestion() {},
      startReply() {
        const i = replies.push("") - 1;
        return { append(text) { replies[i] += text; captionStarted(); }, finish() {}, fail: assert.fail };
      },
      setChips() {},
      setBusy() {},
    }, chatStrings.en);
    await controller.load();
    controller.setVoiceCaptions(true);
    const startAudio = () => window.dispatchEvent(new CustomEvent("voice:unit", {
      detail: { text: spoken, ms: 1000, kind: scripted ? undefined : "live", elapsed: () => 500 },
    }));
    const onSay = () => startAudio();
    window.addEventListener("chat:say", onSay, { once: true });
    t.after(() => window.removeEventListener("chat:say", onSay));

    const first = controller.ask(question, scripted ? { source: "chip", faqId: "first" } : { source: "typed" });
    if (scripted) startAudio();
    await started;
    controller.interruptReply();
    window.dispatchEvent(new Event("voice:stopped"));
    await first;
    assert.ok(!controller.isBusy());
    assert.ok(replies[0].length > 0 && spoken.startsWith(replies[0]));
    if (!scripted) {
      assert.ok(requestSignal?.aborted);
      assert.ok(streamCancelled);
    }

    await controller.ask(nextQuestion, { source: "typed" });
    assert.deepEqual(nextMessages.map(({ content }) => content), [question, replies[0].trim(), nextQuestion]);
    assert.equal(replies[1], "The follow-up reply.");
  });
}

test("only completed citations are shown and restored", async (t) => {
  const ctx: ChatContext = {
    lang: "en", version: "test", start: [], pages: {}, entries: [], answers: {}, phrases: [], termReadings: {},
  };
  const source = { label: "Supporting paper", href: "/support" };
  const unrelated = { label: "Unrelated paper", href: "/unrelated" };
  const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    if (input === "/chat/context.en.json") return Response.json(ctx);
    assert.equal(input, "/api/chat");
    return new Response(
      frame({ type: "meta", mode: "llm", voice: false, sources: [unrelated] }) +
      frame({ type: "delta", text: "A supported answer." }) +
      frame({ type: "done", sources: [source] }),
    );
  });
  storage.clear();
  let shown: { sources?: { label: string; href: string }[] } | undefined;
  const view = {
    showQuestion() {},
    startReply() {
      return { append() {}, finish(extra?: typeof shown) { shown = extra; }, fail: assert.fail };
    },
    setChips() {},
    setBusy() {},
  };
  const controller = new ChatController("en", view, chatStrings.en);
  await controller.load();
  await controller.ask("Explain the first result", { source: "typed" });
  assert.deepEqual(shown?.sources, [source]);
  const saved = JSON.parse(storage.get("chat:en")!);
  assert.deepEqual(saved.log.at(-1).citations, [source]);
  shown = undefined;
  const restored = new ChatController("en", view, chatStrings.en);
  await restored.load();
  assert.deepEqual(shown?.sources, [source]);

  // Older transcripts stored every retrieved link in sources. Do not restore them.
  delete saved.log.at(-1).citations;
  saved.log.at(-1).sources = [unrelated];
  storage.set("chat:en", JSON.stringify(saved));
  shown = undefined;
  await new ChatController("en", view, chatStrings.en).load();
  assert.equal(shown?.sources, undefined);
});

test("uncited and interrupted replies never show retrieved citations", async (t) => {
  const ctx: ChatContext = {
    lang: "en", version: "test", start: [], pages: {}, entries: [], answers: {}, phrases: [], termReadings: {},
  };
  const retrieved = { label: "Retrieved paper", href: "/retrieved" };
  const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
  const responses = [
    [{ type: "meta", mode: "llm", voice: false, sources: [retrieved] }, { type: "delta", text: "An uncited answer." }, { type: "done" }],
    [{ type: "meta", mode: "llm", voice: false }, { type: "delta", text: "A partial answer" }, { type: "error", code: "interrupted" }, { type: "done", sources: [retrieved] }],
  ];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    if (input === "/chat/context.en.json") return Response.json(ctx);
    assert.equal(input, "/api/chat");
    const events = responses.shift();
    assert.ok(events);
    return new Response(events.map(frame).join(""));
  });
  storage.clear();
  const finished: unknown[] = [];
  const failures: string[] = [];
  const view = {
    showQuestion() {},
    startReply() {
      return { append() {}, finish(extra?: { sources?: unknown }) { finished.push(extra?.sources); }, fail(message: string) { failures.push(message); } };
    },
    setChips() {},
    setBusy() {},
  };
  const controller = new ChatController("en", view, chatStrings.en);
  await controller.load();
  await controller.ask("First question", { source: "typed" });
  await controller.ask("Second question", { source: "typed" });
  assert.deepEqual(finished, [[]]);
  assert.deepEqual(failures, [chatStrings.en.errors.interrupted]);
  const saved = JSON.parse(storage.get("chat:en")!);
  assert.deepEqual(saved.log[1].citations, []);
  assert.equal(saved.log[3].citations, undefined);
  finished.length = 0;
  await new ChatController("en", view, chatStrings.en).load();
  assert.deepEqual(finished, [[]]);
  assert.equal(failures.length, 2);
});

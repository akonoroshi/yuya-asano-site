// The voice player against a simulated browser: window events, sessionStorage, fetch, and a
// fake Web Audio API that "plays" each buffer for a few milliseconds and records what it played.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { speechKey, speechUnits } from "../../src/lib/chat/speech.ts";
import { chatStrings } from "../../src/data/chat/strings.ts";

const FP = "0123456789abcdef";
let played: string[] = [];
let events: string[] = [];
let fetches: string[] = [];
let ttsBodies: { text: string; fp: string }[] = [];
let streamTts: ((text: string) => Promise<Response>) | undefined;
let scheduled: { start: number; duration: number }[] = [];
let clipUnits: string[] = []; // units with a pre-recorded clip
let clipOverride: ((unit: string) => Promise<Response> | undefined) | undefined;
let ttsStatus = 200;
let firstTts: Promise<void> | undefined;
let contextState: "running" | "suspended" = "running";

const g = globalThis as Record<string, unknown>;
const win = new EventTarget();
g.window = win;
g.document = Object.assign(new EventTarget(), { hidden: false });
const store = new Map<string, string>();
g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
for (const name of ["character:speech-start", "character:speech-end", "character:voice-state", "voice:backchannel-played"]) {
  win.addEventListener(name, () => events.push(name));
}

const label = (b: ArrayBuffer) => new TextDecoder().decode(b);
class FakeAudioContext {
  get currentTime() {
    return performance.now() / 1000;
  }
  get state() {
    return contextState;
  }
  destination = {};
  async resume() {}
  createAnalyser() {
    return { fftSize: 0, connect() {} };
  }
  createGain() {
    const node = { gain: { value: 1 }, connect: () => node };
    return node;
  }
  async decodeAudioData(b: ArrayBuffer) {
    return { label: label(b) };
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    const pcm = new Float32Array(length);
    return { label: "pcm", duration: length / sampleRate, getChannelData: () => pcm };
  }
  createBufferSource() {
    const src = {
      buffer: null as { label: string; duration?: number } | null,
      onended: null as null | (() => void),
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
      connect() {},
      disconnect() {},
      start: (when?: number) => {
        const buffer = src.buffer!;
        played.push(buffer.label);
        const duration = buffer.duration ?? 0;
        if (when !== undefined) scheduled.push({ start: when, duration });
        src.timer = setTimeout(() => src.onended?.(),
          when === undefined ? 5 : (when + duration - this.currentTime) * 1000);
      },
      stop() {
        clearTimeout(src.timer);
        src.onended?.();
      },
    };
    return src;
  }
}
g.AudioContext = FakeAudioContext;

g.fetch = async (url: string, init?: RequestInit) => {
  fetches.push(url);
  if (url === "/voice/manifest.json") {
    const manifest = Object.fromEntries(await Promise.all((["en", "ja"] as const).map(async (lang) => [
      lang, { fingerprint: FP, keys: await Promise.all(clipUnits.map((u) => speechKey(FP, lang, u))) },
    ])));
    return Response.json(manifest);
  }
  const clip = /^\/voice\/(en|ja)\/([^/]+)\.mp3$/.exec(url);
  if (clip) {
    const lang = clip[1] === "ja" ? "ja" : "en";
    for (const u of clipUnits) {
      if ((await speechKey(FP, lang, u)) === clip[2]) return clipOverride?.(u) ?? new Response(`clip:${u}`);
    }
    return new Response("", { status: 404 });
  }
  if (url === "/api/tts") {
    const body = JSON.parse(String(init!.body));
    ttsBodies.push(body);
    if (body.stream && streamTts) return streamTts(body.text);
    if (ttsBodies.length === 1) await firstTts;
    return new Response(`live:${body.text}`, { status: ttsStatus });
  }
  return new Response("", { status: 404 });
};

const { VoicePlayer } = await import("../../src/lib/chat/voice.ts");
const emit = (name: string, detail?: unknown) => win.dispatchEvent(new CustomEvent(name, { detail }));
const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

let player: InstanceType<typeof VoicePlayer>;
beforeEach(() => {
  played = [];
  events = [];
  fetches = [];
  ttsBodies = [];
  ttsStatus = 200;
  clipOverride = undefined;
  firstTts = undefined;
  streamTts = undefined;
  scheduled = [];
  contextState = "running";
  // A fresh player per test (each one listens on window, so earlier ones are turned off).
  player?.setEnabled(false);
  store.clear();
  events = [];
  player = new VoicePlayer("en");
});

const ANSWER = "Yuya Asano is a PhD candidate. He builds LLM systems.";

for (const [lang, enableBeforeReply] of [["en", true], ["en", false], ["ja", true], ["ja", false]] as const) {
  test(`${lang}: prerecorded unavailable cue plays when Voice is enabled ${enableBeforeReply ? "before" : "during"} the reply`, async () => {
    if (lang === "ja") player = new VoicePlayer(lang);
    const text = chatStrings[lang].errors.unavailable;
    clipUnits = speechUnits(lang, text);
    if (enableBeforeReply) player.setEnabled(true);
    emit("chat:reply-start", {});
    if (!enableBeforeReply) player.setEnabled(true);
    emit("chat:reply-error", { text });
    emit("chat:reply-end");
    await until(() => events.includes("character:speech-end"));
    assert.deepEqual(played, clipUnits.map((unit) => `clip:${unit}`));
    assert.equal(ttsBodies.length, 0);
  });
}

test("a confirmation needs a recording for every spoken unit", async () => {
  const complete = "Wait, did you mean the speech recognition project?";
  const partial = `${complete} Here is another question.`;
  clipUnits = speechUnits("en", complete);
  assert.equal(await player.hasRecordedLine(complete), true);
  assert.equal(await player.hasRecordedLine(partial), false);
});

test("voice is off until turned on, and then a curated reply plays its clips in order", async () => {
  clipUnits = speechUnits("en", ANSWER);
  emit("chat:reply-start", { text: ANSWER });
  emit("chat:reply-end");
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(played, [], "off by default");

  player.setEnabled(true);
  emit("chat:reply-start", { text: ANSWER });
  emit("chat:reply-end");
  await until(() => events.includes("character:speech-end"));
  assert.deepEqual(played, clipUnits.map((u) => `clip:${u}`));
  assert.deepEqual(events, ["character:voice-state", "character:speech-start", "character:speech-end"]);
  assert.equal(ttsBodies.length, 0, "curated lines never call the TTS server");
});

test("queued voice stays pending through the last clip after the caption ends", async () => {
  const pending: boolean[] = [];
  const record = (event: Event) => pending.push((event as CustomEvent<boolean>).detail);
  win.addEventListener("character:voice-pending", record);
  try {
    clipUnits = speechUnits("en", ANSWER);
    player.setEnabled(true);
    emit("chat:reply-start", { text: ANSWER });
    emit("chat:reply-end");
    assert.deepEqual(played, []);
    assert.deepEqual(pending, [true]);
    await until(() => pending.length === 2);
    assert.deepEqual(pending, [true, false]);
    assert.deepEqual(played, clipUnits.map((unit) => `clip:${unit}`));
    assert.equal(events.at(-1), "character:speech-end");
  } finally {
    win.removeEventListener("character:voice-pending", record);
  }
});

test("live sentences give the first synthesis request priority and play in reply order", async () => {
  clipUnits = [];
  let finishFirst!: () => void;
  firstTts = new Promise<void>((resolve) => { finishFirst = resolve; });
  const reply = ["The first spoken clause", "and the rest of the answer."];
  player.setEnabled(true);
  emit("chat:reply-start", {});
  for (const text of reply) emit("chat:say", { text, exp: 9e9, sig: "sig", sentenceSpeech: true });
  emit("chat:reply-end");
  try {
    await until(() => ttsBodies.length > 0);
    assert.deepEqual(ttsBodies.map(({ text }) => text), reply.slice(0, 1));
    assert.deepEqual(played, []);
  } finally {
    finishFirst();
  }
  await until(() => events.includes("character:speech-end"));
  assert.deepEqual(played, reply.map((text) => `live:${text}`));
});

test("a queued streaming sentence can use the opening lead for a short boundary", async () => {
  clipUnits = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reply = ["First sentence.", "Second sentence."];
  streamTts = async (text) => {
    if (text === reply[1]) await gate;
    const payloadBytes = 4800;
    const frame = new Uint8Array(4 + payloadBytes + 4);
    new DataView(frame.buffer).setUint32(0, payloadBytes, true);
    return new Response(frame, { headers: { "X-Audio-Format": "s16le-framed" } });
  };
  player.setEnabled(true);
  emit("chat:reply-start", {});
  for (const text of reply) emit("chat:say", { text, exp: 9e9, sig: "sig", sentenceSpeech: true, audioStream: true });
  emit("chat:reply-end");
  try {
    await until(() => ttsBodies.length === 2);
    assert.deepEqual(scheduled, []);
  } finally {
    release();
  }
  await until(() => events.includes("character:speech-end"));
  assert.equal(scheduled.length, 2);
  const gap = scheduled[1].start - scheduled[0].start - scheduled[0].duration;
  assert.ok(gap >= 0.069 && gap < 0.12, `scheduled gap was ${gap}s`);
});

test("an LLM reply: the filler first, then each signed sentence (a clip if there is one, else live)", async () => {
  clipUnits = ["Let me see…", "He builds LLM systems."];
  player.setEnabled(true);
  emit("chat:reply-start", {});
  emit("chat:filler", { text: "Let me see…" });
  emit("chat:say", { text: "Yuya Asano is a PhD candidate.", exp: 9e9, sig: "s1" });
  emit("chat:say", { text: "He builds LLM systems.", exp: 9e9, sig: "s2" });
  emit("chat:reply-end");
  await until(() => events.includes("character:speech-end"));
  assert.deepEqual(played, ["clip:Let me see…", "live:Yuya Asano is a PhD candidate.", "clip:He builds LLM systems."]);
  assert.deepEqual(ttsBodies.map((b) => [b.text, b.fp]), [["Yuya Asano is a PhD candidate.", FP]]);
});

for (const lang of ["en", "ja"] as const) {
  test(`${lang}: a slow waiting clip gives way to a ready clip and the prerecorded fallback`, async () => {
    if (lang !== "en") player = new VoicePlayer(lang);
    const [preferred, alternate] = chatStrings[lang].fillers;
    const fallback = chatStrings[lang].errors.unavailable;
    const preferredUnits = speechUnits(lang, preferred);
    const alternateUnits = speechUnits(lang, alternate);
    const fallbackUnits = speechUnits(lang, fallback);
    clipUnits = [...preferredUnits, ...alternateUnits, ...fallbackUnits];
    const delayed = Promise.withResolvers<Response>();
    clipOverride = (unit) => preferredUnits.includes(unit) ? delayed.promise : undefined;
    player.setEnabled(true);
    emit("chat:reply-start");
    emit("chat:filler", { text: preferred });
    emit("chat:reply-error", { text: fallback });
    emit("chat:reply-end");
    try {
      await until(() => events.includes("character:speech-end"));
      assert.deepEqual(played, [...alternateUnits, ...fallbackUnits].map((unit) => `clip:${unit}`));
      assert.deepEqual(ttsBodies, []);
    } finally {
      delayed.resolve(new Response(`clip:${preferredUnits[0]}`));
    }
  });
}

test("an unavailable waiting line cannot block a playable error fallback", async () => {
  const waiting = chatStrings.en.fillers.flatMap((line) => speechUnits("en", line));
  const fallback = speechUnits("en", chatStrings.en.errors.unavailable);
  clipUnits = [...waiting, ...fallback];
  const delayed = Promise.withResolvers<Response>();
  clipOverride = (unit) => waiting.includes(unit) ? delayed.promise : undefined;
  player.setEnabled(true);
  emit("chat:reply-start");
  emit("chat:filler", { text: chatStrings.en.fillers[0] });
  emit("chat:reply-error", { text: chatStrings.en.errors.unavailable });
  emit("chat:reply-end");
  try {
    await until(() => events.includes("character:speech-end"), 2500);
    assert.deepEqual(played, fallback.map((unit) => `clip:${unit}`));
  } finally {
    delayed.resolve(new Response(null, { status: 503 }));
  }
});

test("the interrupted-reply fallback bypasses a stalled TTS request and a failed preload", async () => {
  const fallback = chatStrings.en.errors.interrupted;
  clipUnits = speechUnits("en", fallback);
  const attempts = new Map<string, number>();
  clipOverride = (unit) => {
    const count = (attempts.get(unit) ?? 0) + 1;
    attempts.set(unit, count);
    if (count === 1) return Promise.resolve(new Response(null, { status: 503 }));
  };
  player.setEnabled(true);
  await until(() => attempts.size === clipUnits.length);
  emit("chat:reply-start");
  const stalled = Promise.withResolvers<void>();
  firstTts = stalled.promise;
  emit("chat:say", { text: "An unfinished answer.", exp: 9e9, sig: "pending" });
  await until(() => ttsBodies.length === 1);
  try {
    emit("chat:reply-error", { text: fallback });
    emit("chat:reply-end");
    await until(() => events.includes("character:speech-end"));
    assert.deepEqual(played, clipUnits.map((unit) => `clip:${unit}`));
    assert.ok([...attempts.values()].every((count) => count === 2));
  } finally {
    stalled.resolve();
  }
});

test("talking over Shino stops her and drops the rest", async () => {
  clipUnits = speechUnits("en", ANSWER);
  player.setEnabled(true);
  emit("chat:reply-start", { text: ANSWER });
  emit("chat:reply-end");
  await until(() => played.length === 1);
  emit("voice:barge-in");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(played.length, 1);
  assert.equal(events.filter((e) => e === "character:speech-end").length, 1);
});

test("a new reply replaces the one still playing", async () => {
  clipUnits = [...speechUnits("en", ANSWER), "Hi!"];
  player.setEnabled(true);
  emit("chat:reply-start", { text: ANSWER });
  await until(() => played.length === 1);
  emit("chat:reply-start", { text: "Hi!" });
  emit("chat:reply-end");
  await until(() => played.includes("clip:Hi!"));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(played, [`clip:${clipUnits[0]}`, "clip:Hi!"]);
});

test("if the server's voice changed (409), live sentences stay silent instead of mixing voices", async () => {
  clipUnits = [];
  ttsStatus = 409;
  player.setEnabled(true);
  emit("chat:reply-start", {});
  emit("chat:say", { text: "One.", exp: 9e9, sig: "a" });
  emit("chat:say", { text: "Two.", exp: 9e9, sig: "b" });
  emit("chat:reply-end");
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(played, []);
  assert.equal(ttsBodies.length, 1, "no more requests after the first 409");
});

test("without a gesture (audio still locked), nothing plays and nothing hangs", async () => {
  clipUnits = speechUnits("en", ANSWER);
  player.setEnabled(true);
  contextState = "suspended";
  emit("chat:reply-start", { text: ANSWER });
  emit("chat:reply-end");
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(played, []);
  contextState = "running";
  emit("chat:reply-start", { text: ANSWER });
  emit("chat:reply-end");
  await until(() => events.includes("character:speech-end"));
  assert.equal(played.length, clipUnits.length);
});

test("a voice conversation turns voice on, unless the visitor turned it off in this tab", () => {
  player.autoEnable();
  assert.equal(player.enabled, true);
  player.setEnabled(false);
  player.autoEnable();
  assert.equal(player.enabled, false);
  assert.equal(store.get("chat:voice"), "off");
});

const BACKCHANNELS = ["Mm-hmm.", "Uh-huh.", "I see.", "Right."];

test("backchannel: plays softly when idle, as its own event, never as a turn", async () => {
  clipUnits = BACKCHANNELS.flatMap((l) => speechUnits("en", l));
  player.setEnabled(true);
  events = [];
  let units = 0;
  win.addEventListener("voice:unit", () => units++);
  emit("voice:backchannel");
  await until(() => events.includes("voice:backchannel-played"));
  assert.equal(played.length, 1);
  assert.equal(units, 0, "no voice:unit");
  assert.ok(clipUnits.map((u) => `clip:${u}`).includes(played[0]));
  assert.ok(!events.includes("character:speech-start"), "no lip sync, not a turn");
});

test("backchannel: skipped while a reply plays, and when Voice is off", async () => {
  clipUnits = [...BACKCHANNELS.flatMap((l) => speechUnits("en", l)), ...speechUnits("en", ANSWER)];
  emit("voice:backchannel");
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(played, [], "Voice is off");
  player.setEnabled(true);
  emit("chat:reply-start", { text: ANSWER });
  emit("voice:backchannel"); // while the reply is open
  emit("chat:reply-end");
  await until(() => events.includes("character:speech-end"));
  assert.deepEqual(played, speechUnits("en", ANSWER).map((u) => `clip:${u}`), "only the reply played");
});

test("backchannel: never the same line twice in a row, and none without a clip", async () => {
  clipUnits = BACKCHANNELS.flatMap((l) => speechUnits("en", l));
  player.setEnabled(true);
  for (let k = 0; k < 8; k++) {
    emit("voice:backchannel");
    await until(() => played.length === k + 1);
    await new Promise((r) => setTimeout(r, 10)); // let it end
  }
  for (let k = 1; k < played.length; k++) assert.notEqual(played[k], played[k - 1]);
  clipUnits = [];
  const before = played.length;
  const fresh = new VoicePlayer("en"); // a new manifest with no clips
  player.setEnabled(false);
  player = fresh;
  player.setEnabled(true);
  emit("voice:backchannel");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(played.length, before, "no clip: silent");
});

// Shino's voice in the browser. Off until the visitor turns it on (the Voice button in the top
// bar), or starts a voice conversation. The choice is kept for the tab.
//
// What she says comes from the controller's events (controller.ts), cut into units by speech.ts:
//   - curated lines (answers, "Did you mean …?", fillers, errors): pre-recorded clips in
//     public/voice/<lang>/<key>.mp3, listed in public/voice/manifest.json. No network beyond
//     the file itself, and no TTS server needed.
//   - LLM replies: each sentence arrives as a signed chat:say event and is voiced by POST
//     /api/tts, unless a clip exists (the off-topic redirects, for example).
// Both are made by the same TTS server, so they sound the same. A sentence with no clip and no
// live voice is skipped silently; the caption still shows everything.
//
// Events out (window CustomEvents):
//   character:speech-start  { analyser }  her voice starts; read the AnalyserNode for lip sync
//   character:speech-end                  it ended, or was stopped (barge-in, a new reply, closing)
//   character:voice-pending  boolean      queued, fetching, or playing reply audio
//   character:voice-state   { enabled }   the Voice setting changed
//   voice:unit              { text, ms }  a unit's audio starts and lasts ms; ms is 0 and
//                                         skipped true when it has no audio (the caption pacer)
//   voice:stopped                         stopped before the end (barge-in, Voice off, closing)
//   voice:backchannel-played { text, ms } a spoken backchannel started (conversation.ts keeps its
//                                         words out of the visitor's transcript)
//
// Events in, besides the controller's: voice:backchannel (conversation.ts, at a low-pitch cue)
// says one of `backchannels` (strings.ts) softly, only if nothing else is playing or queued.
// It's not a turn: no speech-start/end, no voice:unit, no caption.
import { chatStrings } from "../../data/chat/strings.ts";
import { PCM_SAMPLE_RATE, PcmSpeech } from "./pcm-stream.ts";
import { speechKey, speechUnits } from "./speech.ts";
import type { Lang } from "./types.ts";

const STORAGE_KEY = "chat:voice"; // "on" | "off", per tab
const GAP_MS = 120; // between recorded or complete MP3 units
const STREAM_BOUNDARY_SECONDS = 0.07;
const SCHEDULING_LEAD_SECONDS = 0.04;
const STREAM_LOOKAHEAD_MS = 1350;
const JA_LOOKAHEAD_MS = 850;
const JA_LOOKAHEAD_MIN_SENTENCE_SECONDS = 4;
const MAX_LIVE_FAILURES = 2; // then stop asking the server for the rest of the page view
const CLIP_CACHE = 64;
const CLIP_TIMEOUT_MS = 5000;
const PREFERRED_WAITING_LINE_MS = 250;
const WAITING_LINE_TIMEOUT_MS = 1200;
const LIVE_TIMEOUT_MS = 25_000;
const STREAM_TIMEOUT_MS = 65_000;
const BACKCHANNEL_VOLUME = 0.6; // softer than her replies: she's listening, not taking the turn

interface VoiceManifest {
  fingerprint: string;
  keys: Set<string>;
}

type LiveAudio = AudioBuffer | PcmSpeech;

interface Segment {
  text: string;
  buffer: Promise<LiveAudio | null>;
  kind?: "live" | "aside";
  waitingLine?: string;
}

type QueuedSegment = Segment | { waiting: Promise<Segment[]> };

const emit = (name: string, detail?: unknown) => window.dispatchEvent(new CustomEvent(name, { detail }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class VoicePlayer {
  readonly lang: Lang;
  private on = false;
  private chosen = false; // the visitor has turned voice on or off in this tab
  private audio: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private manifest: Promise<VoiceManifest | null> | null = null;
  private clips = new Map<string, Promise<AudioBuffer | null>>();
  private gen = 0; // bumped on every stop: running loops and pending fetches for older replies give up
  private queue: QueuedSegment[] = [];
  private open = false; // the current reply may still add units
  private playing = false;
  private speaking = false;
  private source: AudioBufferSourceNode | null = null;
  private streamSources = new Set<AudioBufferSourceNode>();
  private liveAbort = new AbortController();
  private wake: (() => void) | null = null;
  private pendingSynthesis = Promise.resolve();
  private liveFailures = 0;
  private liveOff = false;
  private spoke = false; // anything said on this page yet
  private backchannelSource: AudioBufferSourceNode | null = null;
  private lastBackchannel = -1;

  constructor(lang: Lang) {
    this.lang = lang;
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY);
      this.chosen = saved === "on" || saved === "off";
      this.on = saved === "on";
    } catch {
      /* storage disabled: voice starts off on every page */
    }
    if (this.on) this.preloadStatusClips();

    const on = (name: string, fn: (detail: Record<string, unknown>) => void) =>
      window.addEventListener(name, (e) => fn(((e as CustomEvent).detail ?? {}) as Record<string, unknown>));
    on("chat:reply-start", (d) => {
      if (!this.on) return;
      this.begin();
      if (typeof d.text === "string") this.addText(d.text);
    });
    on("chat:filler", (d) => {
      if (this.on && this.open && typeof d.text === "string") this.enqueue({ waiting: this.waitingSegments(d.text) });
    });
    on("chat:say", (d) => {
      if (this.on && this.open && typeof d.text === "string" && typeof d.exp === "number" && typeof d.sig === "string") {
        this.addLive(d.text, d.exp, d.sig, d.sentenceSpeech === true, d.audioStream === true);
      }
    });
    // An error is a complete local cue. Voice may have been enabled while the request was pending.
    on("chat:reply-error", (d) => {
      if (!this.on || document.hidden || typeof d.text !== "string") return;
      // A failed answer must not leave the local fallback behind pending TTS requests.
      this.liveAbort.abort();
      this.queue = this.queue.filter((segment) => !("kind" in segment && segment.kind === "live"));
      this.addText(d.text, "aside");
    });
    on("chat:reply-end", () => this.close());
    on("chat:filler-cancel", () => this.stop());
    on("voice:barge-in", () => this.stop());
    on("voice:backchannel", () => void this.backchannel());
    on("chat:close", () => this.stop());
    document.addEventListener("visibilitychange", () => document.hidden && this.stop());
    window.addEventListener("pagehide", () => this.stop());
  }

  /** Whether the manifest contains every unit of a local line. */
  async hasRecordedLine(text: string): Promise<boolean> {
    const manifest = await this.loadManifest();
    if (!manifest) return false;
    const units = speechUnits(this.lang, text);
    const keys = await Promise.all(units.map((unit) => speechKey(manifest.fingerprint, this.lang, unit)));
    return keys.length > 0 && keys.every((key) => manifest.keys.has(key));
  }

  get enabled() {
    return this.on;
  }

  /** True once she has said anything on this page (so the opening line won't be said again). */
  get hasSpoken() {
    return this.spoke;
  }

  /** The Voice button. Call from a click handler: browsers only allow audio after a gesture. */
  setEnabled(on: boolean) {
    this.chosen = true;
    this.apply(on);
  }

  /** Starting a voice conversation turns voice on, unless the visitor turned it off in this tab. */
  autoEnable() {
    if (!this.chosen && !this.on) this.apply(true);
  }

  /** Lets audio play: call on any click or key press in the chat (mobile browsers require it). */
  unlock() {
    if (!this.on) return;
    const ctx = this.context();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
  }

  /** Says a line now (the opening line, when voice is turned on before anything else was said). */
  sayOnce(text: string) {
    if (!this.on || this.spoke) return;
    this.begin();
    this.addText(text);
    this.close();
  }

  private apply(on: boolean) {
    this.on = on;
    try {
      sessionStorage.setItem(STORAGE_KEY, on ? "on" : "off");
    } catch {
      /* fine: it just won't carry over */
    }
    if (on) {
      this.unlock();
      this.preloadStatusClips();
    } else this.stop();
    emit("character:voice-state", { enabled: on });
  }

  private context(): AudioContext {
    if (!this.audio) {
      this.audio = new AudioContext();
      this.analyser = this.audio.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.connect(this.audio.destination);
    }
    return this.audio;
  }

  private loadManifest(): Promise<VoiceManifest | null> {
    this.manifest ??= fetch("/voice/manifest.json", { signal: AbortSignal.timeout(CLIP_TIMEOUT_MS) })
      .then((r) => (r.ok ? r.json() : null))
      .then((m: Record<string, { fingerprint?: string; keys?: string[] }> | null) => {
        const v = m?.[this.lang];
        return v?.fingerprint ? { fingerprint: v.fingerprint, keys: new Set(v.keys ?? []) } : null;
      })
      .catch(() => null)
      .then((manifest) => {
        if (!manifest) this.manifest = null;
        return manifest;
      });
    return this.manifest;
  }

  /* ---------- Building the queue ---------- */

  /** A new reply: whatever was playing stops (quietly: this isn't the visitor stopping her). */
  private begin() {
    this.halt();
    this.open = true;
    this.spoke = true;
  }

  private close() {
    this.open = false;
    this.notify();
  }

  /** Wakes the play loop if it's waiting for the next unit. */
  private notify() {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private push(text: string, buffer: Promise<LiveAudio | null>, kind?: Segment["kind"]) {
    this.enqueue({ text, buffer, kind });
  }

  private enqueue(segment: QueuedSegment) {
    this.queue.push(segment);
    this.notify();
    if (!this.playing) {
      this.playing = true;
      emit("character:voice-pending", true);
      void this.loop(this.gen);
    }
  }

  private addText(text: string, kind?: "aside") {
    for (const unit of speechUnits(this.lang, text)) this.push(unit, this.clip(unit), kind);
  }

  private preloadStatusClips() {
    const { fillers, errors } = chatStrings[this.lang];
    for (const line of [...fillers, errors.unavailable, errors.interrupted]) {
      for (const unit of speechUnits(this.lang, line)) void this.clip(unit);
    }
  }

  private async waitingSegments(preferred: string): Promise<Segment[]> {
    const load = async (line: string): Promise<Segment[]> => {
      const units = speechUnits(this.lang, line);
      const buffers = await Promise.all(units.map((unit) => this.clip(unit)));
      if (!units.length || buffers.some((buffer) => !buffer)) return [];
      return units.map((text, index) => ({
        text, buffer: Promise.resolve(buffers[index]), kind: "aside",
        waitingLine: index === 0 ? line : undefined,
      }));
    };
    const selected = load(preferred);
    const alternatives = chatStrings[this.lang].fillers.filter((line) => line !== preferred).map(load);
    const available = Promise.any([selected, ...alternatives].map(async (candidate) => {
      const segments = await candidate;
      if (!segments.length) throw new Error("Waiting clip unavailable");
      return segments;
    })).catch(() => []);
    return Promise.race([
      Promise.race([selected, sleep(PREFERRED_WAITING_LINE_MS).then(() => [])])
        .then((segments) => segments.length ? segments : available),
      sleep(WAITING_LINE_TIMEOUT_MS).then(() => []),
    ]);
  }

  private addLive(unit: string, exp: number, sig: string, sentenceSpeech: boolean, audioStream: boolean) {
    const gen = this.gen;
    const signal = this.liveAbort.signal;
    const load = async () => {
      if (gen !== this.gen) return null;
      const clip = await this.clip(unit);
      if (clip || this.liveOff || gen !== this.gen) return clip;
      return this.live(unit, exp, sig, signal, audioStream);
    };
    // Keep one successor in flight near the end of the current stream. The
    // gateway lock keeps the synthesizer focused on the current sentence.
    const buffer = sentenceSpeech ? this.pendingSynthesis.then(load) : load();
    if (sentenceSpeech) this.pendingSynthesis = buffer.then(async (audio) => {
      if (audio instanceof PcmSpeech) await audio.waitForSuccessor();
    }, () => {});
    this.push(unit, new Promise((resolve) => {
      const aborted = () => resolve(null);
      if (signal.aborted) return aborted();
      signal.addEventListener("abort", aborted, { once: true });
      void buffer.then(resolve, aborted).finally(() => signal.removeEventListener("abort", aborted));
    }), "live");
  }

  /** The pre-recorded clip for a unit, or null if there is none. */
  private async clip(unit: string): Promise<AudioBuffer | null> {
    const m = await this.loadManifest();
    if (!m) return null;
    const key = await speechKey(m.fingerprint, this.lang, unit);
    if (!m.keys.has(key)) {
      console.debug("[voice] no clip for:", unit);
      return null;
    }
    let clip = this.clips.get(key);
    if (!clip) {
      clip = fetch(`/voice/${this.lang}/${key}.mp3`, { signal: AbortSignal.timeout(CLIP_TIMEOUT_MS) })
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
        .then((b) => this.context().decodeAudioData(b))
        .catch(() => {
          this.clips.delete(key);
          return null;
        });
      this.clips.set(key, clip);
      if (this.clips.size > CLIP_CACHE) this.clips.delete(this.clips.keys().next().value!);
    }
    return clip;
  }

  /** One sentence of an LLM reply, voiced by the TTS server through /api/tts. */
  private async live(text: string, exp: number, sig: string, signal: AbortSignal, stream = false): Promise<LiveAudio | null> {
    const m = await this.loadManifest();
    if (!m || signal.aborted) return null; // no clips recorded yet, so no fingerprint to match
    try {
      const res = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lang: this.lang, text, exp, sig, fp: m.fingerprint, ...(stream && { stream, sampleCount: true }) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(stream ? STREAM_TIMEOUT_MS : LIVE_TIMEOUT_MS)]),
      });
      if (res.status === 409 && stream) throw new Error("streaming voice unavailable");
      if (res.status === 409) {
        // The server's voice no longer matches the clips: stay silent rather than mix voices.
        this.liveOff = true;
        console.warn("[voice] the live voice doesn't match the recorded clips; rerun npm run chat:voice");
        return null;
      }
      if (!res.ok) throw new Error(String(res.status));
      if (stream) {
        if (!res.body || res.headers.get("X-Audio-Format") !== "s16le-framed") {
          await res.body?.cancel().catch(() => {});
          throw new Error("unexpected streaming audio format");
        }
        const pcm = new PcmSpeech(res.body);
        if (!await pcm.ready()) throw new Error("stream ended before playback");
        return pcm;
      }
      return await this.context().decodeAudioData(await res.arrayBuffer());
    } catch {
      if (signal.aborted) return null;
      if (stream) return this.live(text, exp, sig, signal);
      if (++this.liveFailures >= MAX_LIVE_FAILURES) this.liveOff = true;
      return null;
    }
  }

  /* ---------- Playing ---------- */

  private async loop(gen: number) {
    let lastEndedAt: number | null = null;
    let lastStreamEnd: number | null = null;
    let firstStream = true;
    while (gen === this.gen) {
      const seg = this.queue.shift();
      if (!seg) {
        if (!this.open) break;
        await new Promise<void>((r) => (this.wake = r));
        continue;
      }
      if ("waiting" in seg) {
        const segments = await seg.waiting;
        if (gen !== this.gen) return;
        this.queue.unshift(...segments);
        continue;
      }
      const buffer = await seg.buffer;
      if (gen !== this.gen) return;
      if (!buffer) {
        emit("voice:unit", { text: seg.text, ms: 0, skipped: true, kind: seg.kind });
        continue;
      }

      const streaming = buffer instanceof PcmSpeech;
      if (streaming && firstStream) {
        firstStream = false;
        const next = this.queue[0];
        // Build a little extra lead once, while synthesis continues in order.
        // Single-sentence replies and an already-ready successor start immediately.
        if (next && "buffer" in next) {
          // A longer Japanese opener leaves more time for the queued sentence
          // to become ready. Each sentence still has to pass its PCM lead check.
          const lookahead = this.lang === "ja" && (buffer.plannedDuration ?? 0) >= JA_LOOKAHEAD_MIN_SENTENCE_SECONDS
            ? JA_LOOKAHEAD_MS : STREAM_LOOKAHEAD_MS;
          await Promise.race([next.buffer, sleep(lookahead)]);
        }
      }
      if (lastEndedAt !== null && (!streaming || lastStreamEnd === null)) {
        const gap = GAP_MS - (performance.now() - lastEndedAt);
        if (gap > 0) await sleep(gap);
      }
      if (gen !== this.gen) return;
      if (streaming) {
        const end = await this.playStream(seg, buffer, gen, lastStreamEnd);
        if (end === false) return;
        lastStreamEnd = end;
      } else {
        if (!(await this.play(seg, buffer, gen))) return;
        lastStreamEnd = null;
      }
      if (gen !== this.gen) return;
      emit("voice:unit-end");
      lastEndedAt = performance.now();
    }
    if (gen === this.gen) {
      this.playing = false;
      this.endSpeech();
      emit("character:voice-pending", false);
    }
  }

  private async playStream({ text, kind }: Segment, stream: PcmSpeech, gen: number, previousEnd: number | null): Promise<number | null | false> {
    const ctx = this.context();
    if (ctx.state !== "running") await Promise.race([ctx.resume().catch(() => {}), sleep(1000)]);
    if (ctx.state !== "running" || gen !== this.gen) {
      if (gen === this.gen) this.stop();
      return false;
    }
    let until: number | null = null;
    let last: Promise<void> = Promise.resolve();
    const playbackStartedAt = performance.now();
    const early = !stream.complete;
    const total = stream.plannedDuration ?? (stream.complete ? stream.duration : Math.max(stream.duration, text.length / 15));
    const chunksScheduled: { start: number; duration: number; before: number }[] = [];
    let scheduled = 0;
    let finished = false;
    const elapsed = () => {
      if (finished) return total * 1000;
      const time = ctx.currentTime;
      const chunk = chunksScheduled.findLast(({ start }) => start <= time);
      return chunk ? (chunk.before + Math.min(chunk.duration, time - chunk.start)) * 1000 : 0;
    };
    try {
      for (let chunks = await stream.take(); chunks; chunks = await stream.take()) {
        if (gen !== this.gen) return false;
        const first = until === null;
        until ??= Math.max(
          ctx.currentTime + SCHEDULING_LEAD_SECONDS,
          previousEnd === null ? 0 : previousEnd + STREAM_BOUNDARY_SECONDS,
        );
        const gapMs = first && previousEnd !== null ? Math.round((until - previousEnd) * 1000) : null;
        // Resume after a delayed chunk and leave the caption paused through the audio gap.
        if (until <= ctx.currentTime) until = ctx.currentTime + SCHEDULING_LEAD_SECONDS;
        const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        const buffer = ctx.createBuffer(1, length, PCM_SAMPLE_RATE);
        const channel = buffer.getChannelData(0);
        let offset = 0;
        for (const chunk of chunks) {
          channel.set(chunk, offset);
          offset += chunk.length;
        }
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(this.analyser!);
        this.streamSources.add(source);
        last = new Promise<void>((resolve) => {
          source.onended = () => {
            this.streamSources.delete(source);
            source.disconnect();
            resolve();
          };
        });
        chunksScheduled.push({ start: until, duration: buffer.duration, before: scheduled });
        source.start(until);
        scheduled += buffer.duration;
        until += buffer.duration;
        if (first) {
          if (!this.speaking) {
            this.speaking = true;
            emit("character:speech-start", { analyser: this.analyser });
          }
          emit("voice:unit", { text, ms: total * 1000, kind, elapsed, progressive: early });
          const boundary = gapMs === null ? "" : `, ${gapMs} ms since previous sentence`;
          console.debug(`[voice] PCM playback start ${text.length} chars, ${Math.round(stream.duration * 1000)} ms buffered, ${early ? "progressive" : "fully buffered"}${boundary}`);
        }
      }
      console.debug(`[voice] PCM stream complete ${Math.round(stream.duration * 1000)} ms audio, ${early ? Math.round(performance.now() - playbackStartedAt) : 0} ms after playback start`);
    } catch (error) {
      if (gen !== this.gen) return false;
      // Do not resume a sentence after its audio timeline has broken.
      console.warn("[voice] PCM sentence interrupted:", String(error));
      if (until === null) emit("voice:unit", { text, ms: 0, skipped: true, kind });
      until = null;
    }
    await last;
    finished = true;
    return gen === this.gen ? until : false;
  }

  /** Plays one buffer to the end. Returns false if audio isn't allowed yet (no gesture). */
  private async play({ text, kind, waitingLine }: Segment, buffer: AudioBuffer, gen: number): Promise<boolean> {
    const ctx = this.context();
    if (ctx.state !== "running") await Promise.race([ctx.resume().catch(() => {}), sleep(1000)]);
    if (ctx.state !== "running" || gen !== this.gen) {
      if (gen === this.gen) this.stop();
      return false;
    }
    if (!this.speaking) {
      this.speaking = true;
      emit("character:speech-start", { analyser: this.analyser });
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.analyser!);
    this.source = src;
    await new Promise<void>((resolve) => {
      src.onended = () => resolve();
      src.start();
      if (waitingLine) emit("voice:filler-started", { text: waitingLine });
      emit("voice:unit", { text, ms: buffer.duration * 1000, kind });
    });
    if (this.source === src) this.source = null;
    return true;
  }

  /**
   * A soft "mm-hmm" while the visitor talks. Only with Voice on, only from a recorded clip (a live
   * one would arrive too late), and only when nothing else is playing, queued, or still to come.
   */
  private async backchannel() {
    if (!this.on || this.playing || this.open || this.queue.length || this.backchannelSource) return;
    const lines = chatStrings[this.lang].backchannels;
    if (!lines.length) return;
    // Never the same line twice in a row.
    let i = Math.floor(Math.random() * lines.length);
    if (lines.length > 1 && i === this.lastBackchannel) i = (i + 1) % lines.length;
    const line = lines[i];
    const unit = speechUnits(this.lang, line)[0];
    const gen = this.gen;
    const buffer = unit ? await this.clip(unit) : null;
    const ctx = this.audio;
    // Still quiet? A reply may have started while the clip loaded. And never resume the audio
    // context here: this isn't a click, and a backchannel isn't worth asking for one.
    if (!buffer || !ctx || ctx.state !== "running" || gen !== this.gen || this.playing || this.open || this.backchannelSource) return;
    this.lastBackchannel = i;
    const gain = ctx.createGain();
    gain.gain.value = BACKCHANNEL_VOLUME;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(gain);
    gain.connect(ctx.destination); // not through the lip-sync analyser
    this.backchannelSource = src;
    src.onended = () => {
      if (this.backchannelSource === src) this.backchannelSource = null;
    };
    src.start();
    emit("voice:backchannel-played", { text: line, ms: buffer.duration * 1000 });
  }

  private stopBackchannel() {
    const src = this.backchannelSource;
    this.backchannelSource = null;
    try {
      src?.stop();
    } catch {
      /* already ended */
    }
  }

  /** Stops speaking and drops everything queued; the caption shows the rest at once. */
  stop() {
    const active = this.open || this.playing || this.queue.length > 0;
    this.halt();
    if (active) emit("voice:stopped");
  }

  private halt() {
    this.gen++;
    this.pendingSynthesis = Promise.resolve();
    this.liveAbort.abort();
    this.liveAbort = new AbortController();
    for (const source of this.streamSources) {
      try {
        source.stop();
      } catch {
        /* already ended */
      }
    }
    this.streamSources.clear();
    this.stopBackchannel();
    this.queue = [];
    this.open = false;
    const wasPlaying = this.playing;
    this.playing = false;
    const src = this.source;
    this.source = null;
    try {
      src?.stop();
    } catch {
      /* already stopped */
    }
    this.notify();
    this.endSpeech();
    if (wasPlaying) emit("character:voice-pending", false);
  }

  private endSpeech() {
    if (!this.speaking) return;
    this.speaking = false;
    emit("character:speech-end");
  }
}

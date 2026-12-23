// Turn-taking for conversation mode: when the visitor has finished speaking, when to nod, and
// when speech over Shino counts as an interruption. Everything here is pure (no DOM, no audio),
// so it runs in Node for the unit tests; conversation.ts feeds it microphone levels and
// recognizer text in the browser.
import { normalizeText } from "./normalize.ts";
import type { Lang } from "./types.ts";

/** All the timing and loudness thresholds in one place. Tune them with real phones. */
export const TURN_CONFIG = {
  vad: {
    frameMs: 20, // how often conversation.ts samples the microphone level
    onsetDb: 12, // louder than the noise floor by this much: speech
    offsetDb: 8, // quieter than floor + this: not speech (lower than onset, so it doesn't flicker)
    onsetMs: 60, // speech must last this long to count (ignores clicks and taps)
    hangoverMs: 160, // short dips inside a word don't end the speech
    floorStartDb: -55, // starting guess for the room's noise floor
    floorRise: 0.02, // per frame, how fast the floor follows a louder room (slow)
    // …and during speech, much slower still. Speech has gaps between words that pull the floor
    // back down; steady noise (a fan) has none, so the floor catches up and the "speech" ends.
    floorRiseSpeaking: 0.003,
    floorFall: 0.2, // per frame, how fast it follows a quieter room (fast)
    minFloorDb: -80,
  },
  endOfTurn: {
    defaultMs: 600,
    continuingMs: 1200, // give clear continuation cues more time ("…and", 「…けど」)
    noTextMs: 2500, // voice was heard but the recognizer has no words yet
    stableTextMs: 200, // interim words must be unchanged this long, counted alongside silence
  },
  bargeIn: {
    minSpeechMs: 500, // speech over Shino this long is an interruption…
    // …and so is any recognized word that isn't a backchannel, however short.
  },
  // Silent listening nods while the visitor talks (ListeningNods): a short way into a pause, at a
  // low-pitch cue (pitch.ts), and now and then during a long stretch without either, so Shino
  // never looks frozen. Never closer together than minGapMs.
  nod: {
    afterPauseMs: [250, 450] as [number, number], // nod this long into a pause (random in range)
    minSpeechMs: 700, // as in Ward & Tsukahara's rules, not after a cough
    minGapMs: { en: 1500, ja: 1200 } as Record<Lang, number>, // あいづち come more often in Japanese
    stretchMs: [3000, 5000] as [number, number], // a gentle nod after this long without one (random)
  },
  // Spoken backchannels ("mm-hmm", 「うん」), at Ward & Tsukahara's low-pitch cue, which they
  // were fitted to. Much rarer than nods: their rule predicts more than people produce.
  vocal: {
    minGapMs: { en: 4000, ja: 2500 } as Record<Lang, number>,
    notBeforeMs: 2000, // not in the first two seconds of a turn
  },
  idleStopMs: 90_000, // stop listening after this long with no speech, so the mic isn't left on
};

/* ---------- Voice activity from microphone levels ---------- */

export type VadEvent = { type: "speech-start"; at: number } | { type: "speech-end"; at: number };

/**
 * Speech/no-speech from frame levels (dBFS), with a noise floor that adapts to the room.
 * Feed one level per frame; returns the events that frame produced.
 */
export class VadTracker {
  floor: number;
  speaking = false;
  /** When the current speech started (ms), or when the last one did. */
  speechStartedAt = 0;
  /** When the last frame above the offset level was seen (ms). */
  lastLoudAt = -Infinity;
  private aboveSince: number | null = null;
  private cfg: typeof TURN_CONFIG.vad;

  constructor(cfg = TURN_CONFIG.vad) {
    this.cfg = cfg;
    this.floor = cfg.floorStartDb;
  }

  resetSpeech() {
    this.speaking = false;
    this.speechStartedAt = 0;
    this.lastLoudAt = -Infinity;
    this.aboveSince = null;
  }

  push(db: number, now: number): VadEvent[] {
    const c = this.cfg;
    const level = Math.max(db, c.minFloorDb);
    const events: VadEvent[] = [];
    if (level > this.floor + c.offsetDb) this.lastLoudAt = now;

    if (!this.speaking) {
      if (level > this.floor + c.onsetDb) {
        this.aboveSince ??= now;
        if (now - this.aboveSince >= c.onsetMs) {
          this.speaking = true;
          this.speechStartedAt = this.aboveSince;
          events.push({ type: "speech-start", at: this.aboveSince });
        }
      } else {
        this.aboveSince = null;
        const rate = level > this.floor ? c.floorRise : c.floorFall;
        this.floor = Math.max(c.minFloorDb, this.floor + (level - this.floor) * rate);
      }
    } else {
      const rate = level > this.floor ? c.floorRiseSpeaking : c.floorFall;
      this.floor = Math.max(c.minFloorDb, this.floor + (level - this.floor) * rate);
    }
    if (this.speaking && now - this.lastLoudAt >= c.hangoverMs) {
      this.speaking = false;
      this.aboveSince = null;
      events.push({ type: "speech-end", at: this.lastLoudAt });
    }
    return events;
  }

  /** How long the current speech has lasted, or 0 when silent. */
  speechMs(now: number): number {
    return this.speaking ? now - this.speechStartedAt : 0;
  }
}

/** Root-mean-square level of a block of samples, in dBFS (-100 for silence). */
export function levelDb(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
}

/* ---------- How much silence ends a turn? ---------- */

// Web Speech results rarely have punctuation, so this goes by the last word.
const EN_CONTINUING = new Set(
  ("and but or because although if unless the a an my your his her their our its " +
    "um uh er erm hmm mm").split(" "),
);
// Japanese turns that end like this are usually going on: conjunctive particles, て/で forms,
// hesitations, and "the …" demonstratives.
const JA_CONTINUING = [
  "けど", "けれど", "けれども", "ですが", "ますが", "から", "ので", "のに", "とか", "って", "たり",
  "し", "て", "で", "と", "が", "を", "に", "は", "も", "の",
  "えーと", "えっと", "えー", "あの", "あのー", "その", "そのー", "まあ", "なんか",
];
/** How much silence ends the turn, given what the recognizer has heard so far. */
export function endOfTurnDelay(text: string, lang: Lang, cfg = TURN_CONFIG.endOfTurn): number {
  const t = text.trim();
  if (!t) return cfg.noTextMs;
  if (lang === "ja") {
    const s = t.replace(/[\s。．.、,！!]+$/u, "");
    // 「教えて」 can stand as a request even though it ends in て.
    if (/(?:教えて|おしえて|[？?])$/u.test(s)) return cfg.defaultMs;
    return JA_CONTINUING.some((ending) => s.endsWith(ending)) ? cfg.continuingMs : cfg.defaultMs;
  }
  const last = t.toLowerCase().match(/([\p{L}\p{N}']+)[^\p{L}\p{N}']*$/u)?.[1];
  return last && EN_CONTINUING.has(last) ? cfg.continuingMs : cfg.defaultMs;
}

/* ---------- Backchannels and interruptions ---------- */

const EN_BACKCHANNEL = new Set([
  "mm", "mmm", "hmm", "mhm", "mm hmm", "mm hm", "uh huh", "uh-huh", "mm-hmm", "yeah", "yes", "yep", "yup",
  "ok", "okay", "right", "sure", "i see", "oh", "ah", "aha", "cool", "nice", "wow", "got it", "oh nice",
  "oh cool", "oh wow", "ha", "haha", "true", "interesting",
]);
const JA_BACKCHANNEL = [
  "うん", "ううん", "はい", "ええ", "へえ", "へー", "ほう", "ほー", "あー", "おー", "ああ", "おお", "ふーん", "ふうん",
  "なるほど", "そうなんだ", "そうなんですね", "そうですね", "そうですか", "そっか", "すごい", "すごいですね", "たしかに", "確かに",
].map((w) => normalizeText(w, "ja"));
const HESITATION = { en: new Set(["um", "uh", "er", "erm", "hmm", "mm", "mmm", "ah"]), ja: ["エート", "エット", "アノー", "アノ", "エー", "ンー", "ウーン"] };

/** "Mm-hmm", 「うん」 and the like: "keep going", not a turn of its own. */
export function isBackchannel(text: string, lang: Lang): boolean {
  if (lang === "ja") {
    let s = normalizeText(text, "ja");
    if (!s) return false;
    // 「うんうん」「はいはい、なるほど」: strip known backchannels until nothing is left.
    for (let changed = true; s && changed; ) {
      changed = false;
      for (const w of JA_BACKCHANNEL) {
        if (w && s.startsWith(w)) {
          s = s.slice(w.length);
          changed = true;
        }
      }
    }
    return s === "";
  }
  const s = text.toLowerCase().replace(/[^\p{L}' -]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!s) return false;
  if (EN_BACKCHANNEL.has(s)) return true;
  // "yeah yeah", "oh okay", "uh huh right"
  const words = s.split(" ");
  return words.length <= 4 && words.every((w, i) => EN_BACKCHANNEL.has(w) || EN_BACKCHANNEL.has(`${words[i - 1]} ${w}`) || EN_BACKCHANNEL.has(`${w} ${words[i + 1]}`));
}

/** Only "um", 「えーと」: never sent as a question. */
export function isHesitation(text: string, lang: Lang): boolean {
  if (lang === "ja") {
    const s = normalizeText(text, "ja").replace(/ー+/g, "ー");
    return !!s && HESITATION.ja.some((h) => s === h || s === h.replace(/ー$/, ""));
  }
  const words = text.toLowerCase().replace(/[^\p{L} ]+/gu, " ").trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => HESITATION.en.has(w));
}

/**
 * While Shino is talking: is the visitor interrupting? Long enough speech is, and so is any
 * recognized word that isn't a backchannel. "Mm-hmm" over her means keep going.
 */
export function isBargeIn(speechMs: number, transcript: string, lang: Lang, cfg = TURN_CONFIG.bargeIn): boolean {
  const t = transcript.trim();
  if (t && !isBackchannel(t, lang) && !isHesitation(t, lang)) return true;
  if (t && isBackchannel(t, lang)) return false;
  return speechMs >= cfg.minSpeechMs;
}

/* ---------- Nodding while the visitor talks ---------- */

/**
 * When Shino nods while the visitor talks. Three triggers, all sharing one minimum gap:
 *   pause    a short way into a pause, once per pause, after some speech
 *   cue      a prosodic cue (the low-pitch rule in pitch.ts, which conversation.ts runs)
 *   stretch  a gentle nod after a long stretch of speech with no nod, so she never looks frozen
 * `random` is injectable for the tests.
 */
export class ListeningNods {
  private lastNodAt = -Infinity;
  private turnStartedAt = 0;
  private noddedThisPause = false;
  private pauseTarget = 0;
  private stretchTarget = 0;
  private lang: Lang;
  private cfg: typeof TURN_CONFIG.nod;
  private random: () => number;

  constructor(lang: Lang, cfg = TURN_CONFIG.nod, random = Math.random) {
    this.lang = lang;
    this.cfg = cfg;
    this.random = random;
    this.pickTargets();
  }

  private between([lo, hi]: [number, number]) {
    return lo + (hi - lo) * this.random();
  }

  private pickTargets() {
    this.pauseTarget = this.between(this.cfg.afterPauseMs);
    this.stretchTarget = this.between(this.cfg.stretchMs);
  }

  private allowed(now: number) {
    return now - this.lastNodAt >= this.cfg.minGapMs[this.lang];
  }

  /** A new turn: the stretch clock starts now. */
  startTurn(now: number) {
    this.turnStartedAt = now;
    this.noddedThisPause = false;
    this.pickTargets();
  }

  /** Speech resumed after a pause, so the next pause can get a nod. */
  speechResumed() {
    this.noddedThisPause = false;
    this.pauseTarget = this.between(this.cfg.afterPauseMs);
  }

  /** Any nod (or spoken backchannel, which comes with one) restarts the gap and the stretch clock. */
  nodded(now: number) {
    this.lastNodAt = now;
    this.stretchTarget = this.between(this.cfg.stretchMs);
  }

  /** Every frame of a pause: `pauseMs` silence so far, `spokenMs` speech in the turn. */
  pause(now: number, pauseMs: number, spokenMs: number, turnEndMs: number): boolean {
    if (this.noddedThisPause || spokenMs < this.cfg.minSpeechMs) return false;
    if (pauseMs < this.pauseTarget || pauseMs >= turnEndMs || !this.allowed(now)) return false;
    this.noddedThisPause = true;
    this.nodded(now);
    return true;
  }

  /** A prosodic cue fired: nod unless one was too recent. */
  cue(now: number): boolean {
    if (!this.allowed(now)) return false;
    this.nodded(now);
    return true;
  }

  /** Every frame while the visitor speaks: a gentle nod after a long stretch without one. */
  speaking(now: number, spokenMs: number): boolean {
    if (spokenMs < this.cfg.minSpeechMs) return false;
    const since = Math.max(this.lastNodAt, this.turnStartedAt);
    if (now - since < this.stretchTarget || !this.allowed(now)) return false;
    this.nodded(now);
    return true;
  }
}

/* ---------- Answering "Did you mean …?" out loud ---------- */

export type ConfirmRole = "yes" | "as-said" | "else";

const CONFIRM: Record<Lang, Record<ConfirmRole, string[]>> = {
  en: {
    yes: [
      "yes", "yeah", "oh yes", "oh yeah", "yep", "yup", "correct", "right", "that's right", "that's it",
      "exactly", "sure", "uh huh", "mm hmm", "mhm", "the first one", "first one",
      "yes please", "yes please do", "yes i did", "yes i do", "yes that's right", "yeah that's right",
      "yes that's it", "yeah that's it", "yes exactly", "yeah exactly",
    ],
    "as-said": [
      "no", "nope", "no thanks", "not really", "not quite", "that's not it", "wrong",
      "ask what i said", "ask what i typed", "what i said", "the second one", "second one",
      "no that's not it", "no that's wrong", "no i didn't",
    ],
    else: ["something else", "something different", "another topic", "a different topic", "change the topic", "change the subject", "let's talk about something else", "can we talk about something else", "something else please", "never mind", "nevermind", "cancel", "forget it", "skip"],
  },
  ja: {
    yes: [
      "はい", "うん", "ええ", "そうです", "そう", "合ってます", "合っています", "あってます", "あっています",
      "それです", "お願いします", "はいそうです", "はいお願いします", "はいそれです", "はいそれで", "はいそれでお願いします",
      "うんそう", "うんそれ", "ええそうです", "あそうです", "あそれです", "そうそう", "そのとおりです", "その通りです",
    ],
    "as-said": [
      "いいえ", "いや", "ううん", "違います", "ちがいます", "違う", "ちがう", "違いますね",
      "話したとおり", "話した通り", "話したとおりに質問する", "入力したとおりに質問する",
      "いいえ違います", "いや違います", "いやちがいます",
      "いや違う", "いやちがう", "それじゃないです", "そうじゃないです",
    ],
    else: ["ほかのこと", "他のこと", "別のこと", "べつのこと", "ほかの質問", "他の質問", "別の質問", "ほかの話", "他の話", "別の話", "ほかの話題", "他の話題", "別の話題", "話題を変えて", "話題を変えたい", "別の話をしよう", "ほかのことを話したい", "他のことを話したい", "別のことを話したい", "ほかのことをお願いします", "他のことをお願いします", "別のことをお願いします", "やめます", "やめる", "キャンセル"],
  },
};

const confirmKey = (text: string, lang: Lang) =>
  lang === "ja" ? normalizeText(text, "ja") : text.toLowerCase().replace(/[’`]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();

const CONFIRM_KEYS: Record<Lang, [string, ConfirmRole][]> = {
  en: Object.entries(CONFIRM.en).flatMap(([role, list]) => list.map((w) => [confirmKey(w, "en"), role as ConfirmRole] as [string, ConfirmRole])),
  ja: Object.entries(CONFIRM.ja).flatMap(([role, list]) => list.map((w) => [confirmKey(w, "ja"), role as ConfirmRole] as [string, ConfirmRole])),
};

/** Whole-utterance commands only: a question mentioning another topic must still be answered. */
export function isSomethingElse(text: string, lang: Lang): boolean {
  const key = confirmKey(text, lang);
  if (CONFIRM_KEYS[lang].some(([k, role]) => role === "else" && key === k)) return true;
  if (lang === "en") {
    return /^(?:(?:let's|can we|could we|i'd like to|i want to) (?:talk about|discuss) )?(?:something else|something different|another topic|a different topic|another question|a different question)(?: please)?$/.test(key)
      || /^(?:let's|can we|could we) change the (?:topic|subject)(?: please)?$/.test(key);
  }
  return /^(?:ホカノ|他ノ|別ノ|ベツノ)(?:コト|事|話|話題|質問)(?:(?:ヲ|ニツイテ)(?:話シタイ|聞キタイ|話シテ|教エテ)(?:デス|クダサイ)?|ガシタイ(?:デス)?|ニシテ(?:クダサイ)?|ニシヨウ|ヲオ願イシマス)?$/.test(key)
    || /^話題ヲ変エ(?:テ(?:クダサイ)?|タイ(?:デス)?|マショウ)$/.test(key);
}

/**
 * An answer to "Did you mean …?". Match the full reply so follow-up questions go through
 * as new turns ("no, I meant his ETS internship").
 */
export function parseConfirm(text: string, lang: Lang): ConfirmRole | null {
  if (isSomethingElse(text, lang)) return "else";
  const key = confirmKey(text, lang);
  return CONFIRM_KEYS[lang].find(([phrase]) => key === phrase)?.[1] ?? null;
}

/* ---------- Joining the recognizer's results into one turn ---------- */

/**
 * Continuous recognition splits a turn into segments, each with its own alternatives. The turn's
 * alternatives are the earlier segments' best guesses followed by each alternative of the last
 * segment, best first and without duplicates. A trailing interim (not yet final) is the last
 * segment with a single alternative.
 */
export function combineSegments(segments: string[][], lang: Lang): string[] {
  const parts = segments.map((alts) => alts.map((a) => a.trim()).filter(Boolean)).filter((alts) => alts.length);
  if (!parts.length) return [];
  const sep = lang === "ja" ? "" : " ";
  const prefix = parts.slice(0, -1).map((alts) => alts[0]).join(sep);
  const joined = parts[parts.length - 1].map((a) => (prefix ? `${prefix}${sep}${a}` : a));
  return [...new Set(joined)];
}

/** Joins a retracted question with what the visitor said next, keeping every alternative. */
export function prependToAlternatives(prefix: string, alternatives: string[], lang: Lang): string[] {
  const sep = lang === "ja" ? "" : " ";
  const p = prefix.trim();
  if (!alternatives.length) return p ? [p] : [];
  return [...new Set(alternatives.map((a) => (p ? `${p}${sep}${a.trim()}` : a.trim())))];
}

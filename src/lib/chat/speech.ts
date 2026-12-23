// What Shino says out loud, split into the units her voice is recorded in. Shared by the browser
// (to find pre-recorded clips), the Worker (to sign live LLM sentences), and
// scripts/chat/render-voice.mjs (to pre-record curated lines), so all three cut text the same way.
// That matters: a clip is found by a hash of its exact unit text (speechKey).
//
// A unit is one sentence (very long sentences are cut at a comma). Pronunciation fixes are not
// applied here: the TTS server applies its lexicon (tts-server/lexicon.json), so the text in a
// unit is what the visitor reads, with links and other visual references adapted for speech.
//
// Like everything in src/lib/chat, this file uses only type syntax that Node can strip.
import type { Lang } from "./types.ts";

/** Longest unit sent to the TTS server; longer sentences are cut at a comma or a space. */
export const MAX_UNIT: Record<Lang, number> = { en: 280, ja: 110 };


const LINK_RE = /\[([^\]]+)\]\(((?:https?:\/\/|\/)[^)\s]+)\)/g; // same as the caption's renderText
const CITATION_RE = /\[\d+(?:[ \t]*[,–-][ \t]*\d+)*\]/g;
const URL_RE = /\bhttps?:\/\/[^\s)]+/g;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

// English words that end with a period but don't end a sentence.
const ABBREV = new Set(["e.g", "i.e", "etc", "vs", "dr", "mr", "mrs", "ms", "prof", "st", "no", "fig", "approx", "ph.d", "u.s"]);

// An email address is long to listen to and is on screen anyway, so it's never read out. After a
// colon ("Email is the best way to reach him: …") the sentence simply ends; anywhere else (often
// in LLM replies, "email him at …") it becomes "the address on screen".
const EMAIL_AFTER_COLON_RE = /\s*[:：]\s*[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const EMAIL_SPOKEN: Record<Lang, string> = { en: "the address on screen", ja: "画面のアドレス" };

/** The text as it should be spoken, with link labels and without citation markers or addresses. */
export function speechText(lang: Lang, text: string): string {
  return spokenWithMap(lang, text).spoken;
}

// Sticky versions, tried at each position in one pass (same patterns and priority as above).
const sticky = (re: RegExp) => new RegExp(re.source, "y");
const STICKY = { link: sticky(LINK_RE), citation: sticky(CITATION_RE), emailAfterColon: sticky(EMAIL_AFTER_COLON_RE), email: sticky(EMAIL_RE), url: sticky(URL_RE) };

/**
 * speechText, plus where each spoken character came from in the displayed text: `map[i]` is the
 * index in `text` just after spoken character i. The caption uses it to show each sentence while
 * its audio plays (spokenSpans).
 */
function spokenWithMap(lang: Lang, text: string): { spoken: string; map: number[] } {
  const out: string[] = [];
  const map: number[] = [];
  const put = (s: string, end: (k: number) => number) => {
    for (let k = 0; k < s.length; k++) {
      out.push(s[k]);
      map.push(end(k));
    }
  };
  const at = (re: RegExp, i: number) => {
    re.lastIndex = i;
    return re.exec(text);
  };
  for (let i = 0; i < text.length; ) {
    let m: RegExpExecArray | null;
    if ((m = at(STICKY.link, i))) {
      // "[label](url)": the label is spoken; its last character also covers the URL part.
      const label = m[1];
      const labelStart = i + 1;
      const end = i + m[0].length;
      put(label, (k) => (k === label.length - 1 ? end : labelStart + k + 1));
      i = end;
    } else if ((m = at(STICKY.emailAfterColon, i))) {
      // Nothing spoken; the next spoken character (usually the period) covers it.
      i += m[0].length;
    } else if ((m = at(STICKY.email, i))) {
      const end = i + m[0].length;
      put(EMAIL_SPOKEN[lang], () => end);
      i = end;
    } else if ((m = at(STICKY.url, i) ?? at(STICKY.citation, i))) {
      i += m[0].length;
    } else {
      put(text[i], () => i + 1);
      i++;
    }
  }
  // Collapse whitespace runs to one space and trim, keeping the map in step.
  const spoken: string[] = [];
  const smap: number[] = [];
  for (let k = 0; k < out.length; k++) {
    if (/\s/.test(out[k])) {
      if (!spoken.length || spoken[spoken.length - 1] === " ") continue;
      spoken.push(" ");
      smap.push(map[k]);
    } else {
      spoken.push(out[k]);
      smap.push(map[k]);
    }
  }
  while (spoken[spoken.length - 1] === " ") {
    spoken.pop();
    smap.pop();
  }
  return { spoken: spoken.join(""), map: smap };
}

/**
 * Where each spoken unit is in the displayed text: `end` is the index in `text` where its
 * caption is complete. Units are exactly speechUnits(lang, text), in order.
 */
export function spokenSpans(lang: Lang, text: string, sentenceSpeech = false): { unit: string; end: number }[] {
  const { spoken, map } = spokenWithMap(lang, text);
  const spans: { unit: string; end: number }[] = [];
  let from = 0;
  for (const unit of speechUnits(lang, text, sentenceSpeech)) {
    const i = spoken.indexOf(unit, from);
    if (i < 0) break; // can't happen: units are pieces of the spoken text
    from = i + unit.length;
    spans.push({ unit, end: map[from - 1] });
  }
  // The last unit's caption includes anything after it that isn't spoken (a trailing URL).
  if (spans.length) spans[spans.length - 1].end = Math.max(spans[spans.length - 1].end, trimmedEnd(text));
  return spans;
}

const trimmedEnd = (text: string) => text.replace(/\s+$/, "").length;

/** Keeps live sentences intact in sentenceSpeech mode. The clip catalog uses length-limited units. */
export function speechUnits(lang: Lang, text: string, sentenceSpeech = false): string[] {
  const spoken = speechText(lang, text);
  if (!spoken) return [];
  const sentences = lang === "ja" ? splitJa(spoken, sentenceSpeech) : splitEn(spoken, sentenceSpeech);
  return (sentenceSpeech ? sentences : sentences.flatMap((sentence) => cutLong(lang, sentence, MAX_UNIT[lang])))
    .filter((unit) => /[\p{L}\p{N}]/u.test(unit));
}

/*
 * English: a sentence ends at . ! ? … or : (plus closing quotes), followed by a space and a
 * capital letter, digit, or opening quote. The colon is included so that a lead-in like "Like I
 * said earlier:" is its own unit, and the answer after it matches its pre-recorded clip.
 */
const EN_END = /([.!?…:]+["”’)\]]*)\s+(?=["“‘(\[]?[A-Z0-9])/g;

const EN_SENTENCE_END = /([.!?…]+["”’)\]]*)\s+(?=["“‘(\[]?[A-Z0-9])/g;

function splitEn(s: string, sentenceSpeech: boolean): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of s.matchAll(sentenceSpeech ? EN_SENTENCE_END : EN_END)) {
    const end = m.index! + m[1].length;
    const piece = s.slice(start, end);
    if (m[1].startsWith(".") && !m[1].startsWith("..") && notSentenceEnd(piece)) continue;
    out.push(piece.trim());
    start = m.index! + m[0].length;
  }
  out.push(s.slice(start).trim());
  return out.filter(Boolean);
}

/** "e.g." or a middle initial ("Diane J.") before the period. */
function notSentenceEnd(piece: string): boolean {
  const word = /(\S+)\.["”’)\]]*$/.exec(piece)?.[1] ?? "";
  return ABBREV.has(word.toLowerCase()) || /^[A-Z]$/.test(word);
}

const JA_QUOTE_PAIRS: Record<string, string> = {
  "「": "」", "『": "』", "（": "）", "(": ")", "【": "】", "〔": "〕", "［": "］", "[": "]",
  "“": "”", '"': '"',
};

/** Live Japanese speech keeps quoted material inside its enclosing sentence. */
function splitJa(s: string, sentenceSpeech: boolean): string[] {
  const out: string[] = [];
  const re = sentenceSpeech ? /[。！？!?]+[」』）)】"”\]］〕]*/g : /[。！？!?]+[」』）)】"”]*/g;
  const closing: string[] = [];
  let start = 0;
  let scanned = 0;
  const scan = (until: number) => {
    for (; scanned < until; scanned++) {
      const c = s[scanned];
      if (closing.at(-1) === c) closing.pop();
      else if (JA_QUOTE_PAIRS[c]) closing.push(JA_QUOTE_PAIRS[c]);
    }
  };
  for (const m of s.matchAll(re)) {
    const end = m.index! + m[0].length;
    if (sentenceSpeech) {
      scan(m.index!);
      const inside = closing.length > 0;
      scan(end);
      if (inside) continue;
    }
    out.push(s.slice(start, end).trim());
    start = end;
  }
  out.push(s.slice(start).trim());
  return out.filter(Boolean);
}

function cutLong(lang: Lang, s: string, max: number): string[] {
  if (s.length <= max) return [s];
  const head = s.slice(0, max);
  // Prefer the last comma (or similar) in the first `max` characters, then a space.
  let cut = Math.max(...[...head.matchAll(/[,、，;；:：—]/g)].map((m) => m.index! + 1), -1);
  if (cut < max * 0.3 && lang === "en") cut = head.lastIndexOf(" ");
  if (cut < max * 0.3) cut = max;
  return [s.slice(0, cut).trim(), ...cutLong(lang, s.slice(cut).trim(), max)].filter(Boolean);
}

/**
 * The same units for text that arrives in chunks (LLM replies, in the Worker). A unit is
 * returned once it can't change any more: when the next one has begun. flush() returns the
 * rest. The units returned in total are exactly speechUnits() of the whole text.
 */
export class SpeechSegmenter {
  private lang: Lang;
  private text = "";
  private emitted = 0;
  private sentenceSpeech: boolean;

  constructor(lang: Lang, sentenceSpeech = false) {
    this.lang = lang;
    this.sentenceSpeech = sentenceSpeech;
  }

  push(chunk: string): string[] {
    this.text += chunk;
    const units = speechUnits(this.lang, this.text, this.sentenceSpeech);
    // The last unit may still grow. (With trailing text after a sentence end, the last unit is
    // the new sentence; without it, the sentence itself might not be over: "No. 7" vs "No.")
    const ready = units.slice(this.emitted, Math.max(this.emitted, units.length - 1));
    this.emitted += ready.length;
    return ready;
  }

  flush(): string[] {
    const units = speechUnits(this.lang, this.text, this.sentenceSpeech);
    const rest = units.slice(this.emitted);
    this.emitted = units.length;
    return rest;
  }
}

/**
 * The file name of a unit's clip: a hash of the voice's fingerprint, the language, and the unit.
 * The fingerprint changes whenever the voice would sound different (engine, model, speaker,
 * lexicon), so an old clip is never played with a new voice.
 */
export async function speechKey(fingerprint: string, lang: Lang, unit: string): Promise<string> {
  const data = new TextEncoder().encode(`${fingerprint}\n${lang}\n${unit}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest.slice(0, 10), (b) => b.toString(16).padStart(2, "0")).join("");
}

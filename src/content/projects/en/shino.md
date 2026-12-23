---
title: "Shino, the AI guide on this site"
subtitle: "A bilingual, voice-enabled 3D character that answers questions about my work, built to stay accurate, fast, and nearly free to run"
summary: "A voice-enabled 3D guide that answers most questions without an LLM call"
order: 6
period: "2026 – now"
facts:
  - { label: "Role", value: "Sole designer and engineer" }
  - { label: "When", value: "2026 – now" }
  - { label: "Built with", value: "Astro, Cloudflare Workers, Vectorize, Gemini, Voyage rerank" }
  - { label: "Languages", value: "English and Japanese, fully localized" }
links:
  - { label: "Talk to Shino", href: "/" }
  - { label: "Source code", href: "https://github.com/akonoroshi/yuya-asano-site" }
---

## The problem

Shino is the character on this site’s home page. Visitors can ask her about my research, internships, projects, and papers, by typing or by voice, in English or Japanese.

A chat like this on a public site has three constraints. It has to cost almost nothing, because anyone can use it as much as they like. It has to respond quickly, in voice as well as text, because visitors notice a pause. And it has to be accurate, because a wrong answer about me in front of a recruiter is worse than no answer at all. Every design decision below serves one of these three goals.

## Most questions never reach an LLM

Each question goes through the cheapest step that can answer it, and moves on only if that step can’t.

<ol class="pipeline" aria-label="How a question is answered, cheapest step first">
  <li class="is-key">In the browser: suggested questions and matching against curated answers (free)</li>
  <li>Off-topic gate: one embedding and one vector search; if nothing on the site is similar, a friendly redirect</li>
  <li>Retrieval: top 20 candidates, reranked by Voyage</li>
  <li>Gemini answers from the top 5 passages, with a Workers AI model as backup</li>
</ol>
<p class="caption">Each step runs only if the one before it couldn’t answer.</p>

Curated answers cover what recruiters actually ask: background, experience, skills, location, and visa sponsorship. Matching them reuses the method from my [speech recognition correction](/projects/asr-correction/) work. An LLM generates paraphrases of each curated question offline, and I review them before they ship, so a question matches however a visitor phrases it. Typed questions are matched by spelling. A question that contains a curated one plus extra words (“I was wondering, what did he do at ETS?”) is offered as a one-tap confirmation, so a wrong suggestion costs a visitor one tap, not a wrong answer. Spoken questions are also matched by sound, which I describe under factuality below.

I tuned the matching thresholds on a hand-labeled test set of 131 English and 77 Japanese typed and spoken questions, measured with the same code that runs in the browser. As in the paper’s evaluation, it reports precision, recall, and the false positive rate: how often a question that should go to the LLM is wrongly answered from the curated list.

Two smaller choices save LLM calls in the retrieval step. Follow-up questions such as “How did you evaluate it?” are retrieved together with the previous question, so they keep their subject without an extra LLM call to rewrite them. After a generated answer, the suggested follow-up questions come from the curated answers that the retrieval step already found, so they are free as well.

Every question that does reach the LLM is logged. I review the log and turn frequent questions into curated answers, so the share of free answers grows over time.

### Spending limits

Only `/api/*` runs the Worker. Pages, the 3D model, the voice clips, and the curated answers are static files, which are free to serve and don’t count toward any request quota. A traffic spike can’t take the site down or produce a bill. The paid steps have limits on several levels:

- per visitor, 3 requests per 10 seconds and 12 per minute;
- per message, 500 characters and the last 8 turns of the conversation;
- for the whole site, a daily limit on LLM calls, kept in a Durable Object.

The backup model has its own, smaller daily limit, because it shares Workers AI’s free allowance with the embeddings that every question needs.

## Retrieval: measured, not assumed

Shino answers from my papers as well as my pages. The papers are in English, but half of the site is in Japanese, so Japanese questions have to find English text. The usual fixes are to translate the documents, to add keyword search (BM25) for a hybrid search, or to add a Japanese reranker. Before choosing one, I built an evaluation harness:

- 46 question groups in English and Japanese, written to avoid the documents’ own wording;
- a corpus of my site’s content plus 168 chunks from 11 of my papers;
- a strict relevance rule: a chunk counts only if it states the answer, not if it merely shares the topic;
- pass/fail thresholds for quality and latency, set before any run.

The measure is S@4, the share of questions with at least one relevant chunk in the top 4. The baseline, dense retrieval with bge-m3, scored 0.74 in English and 0.70 in Japanese. Translation and hybrid search didn’t meet the thresholds. A Japanese reranker (Ruri) hosted on my own two-core Arm server took 47 to 88 seconds per request. Adding the Voyage rerank-2.5 API raised the scores to:

<table class="results">
  <tr><td>.74 → .89</td><td>S@4 for English questions, with dense retrieval plus reranking (95% confidence interval excludes zero)</td></tr>
  <tr><td>.70 → .91</td><td>S@4 for Japanese questions, with the same system</td></tr>
</table>

For Japanese questions, the reranker scored the English originals as well as it scored their translations. Translation, BM25, and hybrid search all became unnecessary, so the best-scoring system was also the simplest one.

In production, the reranker runs after the daily limit check, so the same limit caps its cost. It has an 800 ms timeout. If it fails or times out, the Worker keeps the dense retrieval order, so the chat never breaks. The similarity threshold now serves only as the off-topic gate. Applying it after reranking would drop relevant English passages for Japanese questions, because similarities across languages run lower.

## Factuality

- **Answers only from sources.** The LLM gets a fact sheet from my CV and the reranked passages. It is told to use nothing else, to say it isn’t sure and suggest emailing me when the answer isn’t there, and never to guess. Text inside the passages is marked as reference material, not instructions. Links can only point to the sources it was given. Replies are at most four short sentences, which leaves little room for extra claims.
- **Checked curated answers.** I wrote every curated answer from my CV and pages and checked it against them.
- **A backup that doesn’t change voices mid-answer.** The Workers AI model takes over only if Gemini fails before its first word. A reply is never stitched together from two models.
- **Confirming what was heard.** Speech recognition often mishears names and terms, such as “SigIQ.” Shino compares spoken questions with curated ones by sound, using CMUdict for English and kuromoji for Japanese, in a Web Worker so the page stays responsive. Before answering, she asks the visitor to confirm. This is the phonetic matching from my COLING 2025 paper, adapted for the browser.

## Voice without a voice bill

- **Open engines on a free server.** Kokoro speaks English and VOICEVOX speaks Japanese. Both run on an Oracle Cloud Always Free Arm server behind Cloudflare Tunnel and Cloudflare Access. I ruled out Workers AI’s MeloTTS, which was scheduled for deprecation, and Deepgram Aura-2, whose free allowance covers only a few replies a day.
- **Curated lines are recorded in advance.** About 690 clips are recorded at build time with the same engines that voice live replies, and served as static files. They play instantly and cost nothing. Each clip is keyed by a fingerprint of the engine, voice, and pronunciation lexicon. If the server’s voice ever changes, live speech stops until the clips are re-recorded, so the two never sound different.
- **Live replies one sentence at a time.** Only LLM replies are spoken live, a sentence at a time, so audio starts after the first sentence instead of after the whole reply. Repeated sentences are cached at Cloudflare’s edge for a week.
- **An endpoint that only speaks for Shino.** The Worker signs every sentence the chat produces, and signatures expire after three minutes. The speech endpoint also has its own per-visitor limit, so it can’t be used as a free text-to-speech service. On the server, a separate script stops it before outbound traffic nears Oracle’s free bandwidth limit.
- **Off by default.** Voice loads only when a visitor turns it on.

## Feeling responsive

Every reply streams, including curated answers, and the captions keep pace with the audio. Gemini runs at its minimal thinking level, which is enough for short answers from given sources.

In conversation mode, Shino listens continuously. She detects the end of a visitor’s turn and stops speaking when interrupted. She says a short filler (“Let me see…”) while the server works. While the visitor is talking, she nods and gives backchannels (“mm-hmm”), timed by the low-pitch rule of Ward and Tsukahara (2000). I considered full-duplex speech models, which listen and speak at the same time, and decided they were too heavy for a portfolio site. Layering these timing cues on top of Shino’s existing gestures gives most of the effect at a small fraction of the cost.

## The character

Shino is a VRM model, rendered by the same character library as my [AI learning companion](/projects/learning-companion/). Every reply carries behavior tags for gestures (`[act:…]`) and facial expressions with a strength (`[emo:…]`), so curated and generated answers drive the same animation. Her motions are checked in advance against her body and the furniture around her, so playback needs no collision checks while it runs.

<ul class="stack" aria-label="Technologies">
  <li>Astro</li>
  <li>Cloudflare Workers</li>
  <li>Vectorize</li>
  <li>bge-m3</li>
  <li>Voyage rerank-2.5</li>
  <li>Gemini Flash</li>
  <li>Kokoro</li>
  <li>VOICEVOX</li>
  <li>VRM</li>
</ul>

## Next

- Stream audio as it is synthesized, and prompt the LLM to open with a short first sentence, to start speaking sooner. Both are in testing on preview builds.
- Re-run the retrieval evaluation on real visitor questions, since I wrote the current 46 myself.

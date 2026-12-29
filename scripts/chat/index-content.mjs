// Syncs the retrieval index used by the LLM answers. Run it locally after changing project
// pages, paper texts, or FAQ answers, then commit the index-specific vector ID manifest.
//
//   npm run chat:index -- --dry-run   show the chunks without calling any API
//   CF_ACCOUNT_ID=... CF_API_TOKEN=... npm run chat:index
//
// The token needs "Workers AI: Read" and "Vectorize: Edit". Chunk ids are content hashes,
// so only new or changed chunks are embedded, and removed ones are deleted.
//
// Sources and their scope (the Worker retrieves scope = page language, plus "all"):
//   src/content/projects/en/*.md   scope "en", url /projects/<id>/
//   src/content/projects/ja/*.md   scope "ja", url /ja/projects/<id>/
//   src/data/chat/papers/*.md      scope "all", frontmatter: title, url
//   faq.ts answers                 scope "en" / "ja"
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fail, root } from "./lib.mjs";

const { faq } = await import("../../src/data/chat/faq.ts");
const { stripTags } = await import("../../src/lib/chat/tags.ts");

const automatic = process.argv.includes("--auto");
const plan = process.argv.includes("--plan");
const dryRun = process.argv.includes("--dry-run");
const INDEX = process.env.VECTORIZE_INDEX ?? (automatic ? "site-chat-dev" : "site-chat");
if (automatic && INDEX !== "site-chat-dev" && INDEX !== "site-chat") {
  fail("--auto requires site-chat-dev or site-chat");
}
if (plan && !automatic) fail("--plan requires --auto");
if (!/^[a-z0-9-]+$/.test(INDEX)) fail("VECTORIZE_INDEX must use lowercase letters, digits, or hyphens");
const EMBED_MODEL = "@cf/baai/bge-m3"; // must match EMBED_MODEL in wrangler.jsonc
const manifestName = INDEX === "site-chat" ? "vector-ids.json" : `vector-ids.${INDEX}.json`;
const manifestFile = path.join(root, "src/data/chat/generated", manifestName);
const MAX_CHARS = { en: 1200, ja: 500, all: 1200 }; // Japanese packs more meaning per character

/* ---------- Reading sources ---------- */

function frontmatter(src) {
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: src };
  const data = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return { data, body: src.slice(m[0].length) };
}

/** Markdown to plain text with headings kept (as "## Heading" lines), components and code dropped. */
function plain(md) {
  const prose = md
    .replace(/^import .*$/gm, "")
    .replace(/```[\s\S]*?```/g, "");
  // Convert text pieces independently so joining them cannot form a new HTML tag.
  const text = prose.split(/<\/?[A-Za-z][^<>]*>/g)
    .map((part) => part.replaceAll("<", "＜").replaceAll(">", "＞"))
    .join("");
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Paragraph chunks of up to max characters, each prefixed with the document title and current heading. */
function chunk(title, text, max) {
  const out = [];
  let heading = "";
  let buf = [];
  let len = 0;
  const flush = () => {
    if (buf.length) out.push([title, heading, ...buf].filter(Boolean).join("\n"));
    buf = [];
    len = 0;
  };
  for (const para of text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)) {
    const h = para.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      flush();
      heading = h[1];
      continue;
    }
    if (len + para.length > max && buf.length) {
      const carry = buf[buf.length - 1]; // overlap one paragraph between chunks
      flush();
      if (carry.length < max / 3) {
        buf = [carry];
        len = carry.length;
      }
    }
    for (const piece of para.length > max ? splitLong(para, max) : [para]) {
      if (len + piece.length > max && buf.length) flush();
      buf.push(piece);
      len += piece.length;
    }
  }
  flush();
  return out;
}

/** Splits a long paragraph at sentence ends into pieces of at most max characters (hard cut if a sentence is longer). */
function splitLong(para, max) {
  const pieces = [];
  let cur = "";
  for (const sentence of para.match(/[^.!?。！？]+[.!?。！？]*\s*/g) ?? [para]) {
    if (cur && cur.length + sentence.length > max) {
      pieces.push(cur.trim());
      cur = "";
    }
    cur += sentence;
    while (cur.length > max) {
      pieces.push(cur.slice(0, max).trim());
      cur = cur.slice(max);
    }
  }
  if (cur.trim()) pieces.push(cur.trim());
  return pieces;
}

async function mdFiles(dir, { optional = false } = {}) {
  try {
    return (await fs.readdir(dir)).filter((f) => /\.mdx?$/.test(f)).map((f) => path.join(dir, f));
  } catch (error) {
    if (optional && error.code === "ENOENT") return [];
    throw error;
  }
}

const docs = [];
for (const lang of ["en", "ja"]) {
  for (const file of await mdFiles(path.join(root, "src/content/projects", lang))) {
    const { data, body } = frontmatter(await fs.readFile(file, "utf8"));
    if (data.draft === "true") continue;
    const id = path.basename(file).replace(/\.mdx?$/, "");
    docs.push({ scope: lang, kind: "project", title: data.title || id, url: `${lang === "ja" ? "/ja" : ""}/projects/${id}/`, text: plain(body) });
  }
}
for (const file of await mdFiles(path.join(root, "src/data/chat/papers"), { optional: true })) {
  const { data, body } = frontmatter(await fs.readFile(file, "utf8"));
  if (!data.title || !data.url) fail(`${path.relative(root, file)}: add "title" and "url" to the frontmatter`);
  docs.push({ scope: "all", kind: "paper", title: data.title, url: data.url, text: plain(body) });
}
for (const e of faq) {
  for (const lang of ["en", "ja"]) {
    docs.push({ scope: lang, kind: "faq", faqId: e.id, title: e.questions[lang][0], url: "", text: stripTags(e.answer[lang]) });
  }
}

/* ---------- Chunks and ids ---------- */

function buildChunks(documents) {
  const chunks = new Map();
  for (const d of documents) {
    for (const text of chunk(d.title, d.text, MAX_CHARS[d.scope])) {
      const id = createHash("sha256").update(`${d.scope}|${d.url}|${text}`).digest("hex").slice(0, 40);
      const metadata = { scope: d.scope, kind: d.kind, title: d.title, url: d.url, text };
      if (d.faqId) metadata.faqId = d.faqId;
      if (d.paperContent) Object.assign(metadata, { paperContent: d.paperContent, paperSource: d.paperSource });
      chunks.set(id, { id, text, metadata });
    }
  }
  return [...chunks.values()];
}

const previous = new Set(JSON.parse(await fs.readFile(manifestFile, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return "[]";
})));
const chunks = buildChunks(docs);
const current = new Set(chunks.map((c) => c.id));
const toEmbed = chunks.filter((c) => !previous.has(c.id));
const toDelete = [...previous].filter((id) => !current.has(id));

const byKind = chunks.reduce((m, c) => ((m[`${c.metadata.kind}/${c.metadata.scope}`] = (m[`${c.metadata.kind}/${c.metadata.scope}`] ?? 0) + 1), m), {});
if (!automatic) {
  console.log(`${docs.length} documents -> ${chunks.length} chunks`, byKind);
  console.log(`${toEmbed.length} to embed, ${toDelete.length} to delete`);
}
if (dryRun) {
  if (automatic) fail("Use --auto --plan to check the live dev index without writing.");
  for (const c of toEmbed.slice(0, 5)) console.log(`\n--- ${c.metadata.kind}/${c.metadata.scope} ${c.metadata.url}\n${c.text}`);
  process.exit(0);
}

/* ---------- Cloudflare API ---------- */

const account = process.env.CF_ACCOUNT_ID ?? fail("set CF_ACCOUNT_ID");
const token = process.env.CF_API_TOKEN ?? fail("set CF_API_TOKEN");
const api = `https://api.cloudflare.com/client/v4/accounts/${account}`;

async function call(route, init) {
  // Vectorize's get_by_ids is a read even though it takes a POST body.
  const readOnly = (init?.method ?? "GET") === "GET" || route.endsWith("/get_by_ids");
  const maxRetries = readOnly ? 3 : 0;
  const headers = { Authorization: `Bearer ${token}`, ...init?.headers };
  for (let attempt = 0; ; attempt++) {
    let res;
    let failure;
    try {
      res = await fetch(api + route, { ...init, headers, signal: AbortSignal.timeout(45_000) });
    } catch (error) {
      failure = error.cause?.code ?? error.message;
    }
    if (res) {
      const transient = res.status === 429 || [500, 502, 503, 504].includes(res.status) ||
        (res.status >= 520 && res.status <= 527);
      if (!transient || attempt === maxRetries) {
        const json = await res.json().catch(() => null);
        if (!res.ok || json?.success === false) {
          const details = json ? `\n${JSON.stringify(json.errors ?? json)}` : "";
          fail(`HTTP ${res.status} ${route}${details}`);
        }
        if (!json) fail(`Invalid JSON from Cloudflare for ${route}`);
        return json.result;
      }
      await res.body?.cancel().catch(() => {});
      failure = `HTTP ${res.status}`;
    }
    if (attempt === maxRetries) fail(`${failure} ${route}`);
    const seconds = 2 ** attempt;
    console.warn(`${failure} ${route}. Retrying in ${seconds}s (${attempt + 1}/${maxRetries}).`);
    await pause(seconds * 1000);
  }
}

async function upsert(items) {
  for (let i = 0; i < items.length; i += 20) {
    const batch = items.slice(i, i + 20);
    const result = await call(`/ai/run/${EMBED_MODEL}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch.map((c) => c.text) }),
    });
    if (result?.data?.length !== batch.length || result.data.some((v) => v.length !== 1024 || !v.every(Number.isFinite))) {
      throw new Error("Workers AI returned invalid embeddings.");
    }
    const ndjson = batch
      .map((c, k) => {
        const metadata = { ...c.metadata };
        while (Buffer.byteLength(JSON.stringify(metadata)) > 9000) metadata.text = metadata.text.slice(0, -100); // 10 KiB limit
        return JSON.stringify({ id: c.id, values: result.data[k], metadata });
      })
      .join("\n");
    await call(`/vectorize/v2/indexes/${INDEX}/upsert`, { method: "POST", headers: { "Content-Type": "application/x-ndjson" }, body: ndjson });
    console.log(`✓ embedded and upserted ${Math.min(i + 20, items.length)}/${items.length}`);
  }
}

if (automatic) {
  const { syncLiveIndex } = await import("./sync-live-index.mjs");
  await syncLiveIndex({
    index: INDEX,
    docs,
    buildChunks,
    publications: [path.join(root, "src/data/publications.json"), process.env.CHAT_INDEX_EXTRA_PUBLICATIONS],
    manifestIds: previous,
    call,
    upsert,
    plan,
  });
  process.exit(0);
}

await upsert(toEmbed);
for (let i = 0; i < toDelete.length; i += 100) {
  await call(`/vectorize/v2/indexes/${INDEX}/delete_by_ids`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: toDelete.slice(i, i + 100) }),
  });
}
if (toDelete.length) console.log(`✓ deleted ${toDelete.length}`);

await fs.mkdir(path.dirname(manifestFile), { recursive: true });
await fs.writeFile(manifestFile, JSON.stringify([...current].sort(), null, 1) + "\n");
console.log(`✓ wrote ${path.relative(root, manifestFile)}; commit it`);

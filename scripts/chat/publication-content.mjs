import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const extract = promisify(execFile);
const MAX_PDF_BYTES = 16 * 1024 * 1024;

export const paperKey = (title) => title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export async function readPublications(files) {
  const papers = new Map();
  for (const file of files.filter(Boolean)) {
    for (const paper of JSON.parse(await readFile(file, "utf8"))) {
      const key = paperKey(paper.title);
      if (key && !papers.has(key)) papers.set(key, paper);
    }
  }
  return [...papers.values()].filter((paper) => !paper.hidden);
}

function publicUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port) return url;
  } catch {
    // The publication catalog also allows an empty href.
  }
  return null;
}

function pdfSource(paper) {
  for (const link of [paper.href, paper.arxiv]) {
    const url = publicUrl(link);
    if (!url) continue;
    const anthology = url.pathname.match(/^\/([\w.-]+?)(?:\.pdf)?\/?$/);
    if (url.hostname === "aclanthology.org" && anthology && /\d/.test(anthology[1])) {
      return `https://aclanthology.org/${anthology[1]}.pdf`;
    }
    const arxiv = url.pathname.match(/^\/(?:abs|pdf)\/((?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?)(?:\.pdf)?\/?$/);
    if (url.hostname === "arxiv.org" && arxiv) return `https://arxiv.org/pdf/${arxiv[1]}`;
  }
  return null;
}

async function pdfText(source) {
  const res = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!res.ok || !res.body || !res.headers.get("content-type")?.includes("application/pdf")) {
    throw new Error(`expected a PDF (HTTP ${res.status})`);
  }
  const parts = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.length;
    if (size > MAX_PDF_BYTES) throw new Error("PDF exceeds 16 MiB");
    parts.push(part);
  }
  const folder = await mkdtemp(path.join(tmpdir(), "chat-paper-"));
  try {
    const file = path.join(folder, "paper.pdf");
    await writeFile(file, Buffer.concat(parts));
    const env = { ...process.env };
    delete env.CF_API_TOKEN;
    const { stdout } = await extract("pdftotext", ["-enc", "UTF-8", file, "-"], {
      env,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    const text = stdout
      .split(/^\s*(?:References|Bibliography)\s*$/im, 1)[0]
      .replace(/\r/g, "")
      .replace(/(\p{L})-\n(?=\p{Ll})/gu, "$1")
      .split(/\n\s*\n/)
      .map((p) => p.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n\n");
    if (text.length < 300) throw new Error("no usable text layer");
    return text;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function crossrefAbstract(link) {
  const url = publicUrl(link);
  if (url?.hostname !== "doi.org" || !/^\/10\.\d{4,9}\/.+/.test(url.pathname)) return "";
  const doi = decodeURIComponent(url.pathname.slice(1));
  const response = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (response.status === 404) return "";
  if (!response.ok) throw new Error(`Crossref HTTP ${response.status}`);
  const { message } = await response.json();
  return typeof message?.abstract === "string"
    ? message.abstract.replace(/<[^>]*>/g, " ").replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => ({
      "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'",
    })[entity]).replace(/\s+/g, " ").trim()
    : "";
}

export async function publicationDocument(paper) {
  const canonical = publicUrl(paper.href)?.href ?? publicUrl(paper.arxiv)?.href ?? "";
  const citation = [
    paper.authors?.length ? `Authors: ${paper.authors.join(", ")}.` : "",
    paper.venue ? `Venue: ${paper.venue}.` : "",
    paper.year ? `Year: ${paper.year}.` : "",
  ].filter(Boolean).join(" ");
  const base = { scope: "all", kind: "paper", title: paper.title, url: canonical };
  const pdf = pdfSource(paper);
  if (pdf) {
    try {
      return { ...base, text: `${citation}\n\n${await pdfText(pdf)}`, paperContent: "full-text", paperSource: pdf };
    } catch (error) {
      if (error.code === "ENOENT") throw new Error("Install Poppler to extract paper PDFs (pdftotext).");
      console.warn(`Could not extract ${pdf}: ${error.message.split("\n", 1)[0]}`);
    }
  }
  try {
    const abstract = await crossrefAbstract(canonical);
    if (abstract) return { ...base, text: `${citation}\n\nAbstract: ${abstract}`, paperContent: "abstract", paperSource: canonical };
  } catch (error) {
    console.warn(`Could not retrieve the abstract for ${paper.title}: ${error.message}`);
  }
  return { ...base, text: `${citation}\n\nPublication metadata only.`, paperContent: "citation", paperSource: canonical };
}

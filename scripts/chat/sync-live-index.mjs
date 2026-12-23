import { setTimeout as pause } from "node:timers/promises";
import { paperKey, publicationDocument, readPublications } from "./publication-content.mjs";

const OWNER = "chat-index-automation";

export async function syncLiveIndex({ index, docs, buildChunks, publications, manifestIds, call, upsert, plan }) {
  const base = `/vectorize/v2/indexes/${index}`;
  const post = (route, body) => call(base + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const scope = await call(base + "/metadata_index/list");
  if (!scope.metadataIndexes.some((m) => m.propertyName === "scope" && m.indexType.toLowerCase() === "string")) {
    throw new Error(`Create a string metadata index for scope on ${index} first.`);
  }
  const vectors = new Map();
  let cursor;
  do {
    const params = new URLSearchParams({ count: "1000" });
    if (cursor) params.set("cursor", cursor);
    const page = await call(`${base}/list?${params}`);
    const ids = page.vectors.map((item) => item.id);
    for (let i = 0; i < ids.length; i += 20) {
      const batch = ids.slice(i, i + 20);
      const items = await post("/get_by_ids", { ids: batch });
      if (items.length !== batch.length) throw new Error("The live index changed during the scan. Retry the sync.");
      for (const item of items) vectors.set(item.id, item.metadata ?? {});
    }
    cursor = page.nextCursor;
    if (page.isTruncated && !cursor) throw new Error("Vector listing ended before the final page.");
  } while (cursor);

  const published = await readPublications(publications);
  const curated = new Set(docs.filter((d) => d.kind === "paper").map((d) => paperKey(d.title)));
  const byTitle = Map.groupBy([...vectors.values()].filter((m) => m.kind === "paper"), (m) => paperKey(m.title ?? ""));
  const keep = new Set();
  for (const paper of published) {
    const key = paperKey(paper.title);
    if (curated.has(key)) continue;
    const existing = byTitle.get(key) ?? [];
    if (existing.some((m) => m.managedBy !== OWNER)) continue;
    // Revisit citation/abstract fallbacks so a newly accessible PDF can replace them.
    if (existing.some((m) => m.paperContent === "full-text")) {
      keep.add(key);
      continue;
    }
    const doc = await publicationDocument(paper);
    if (doc.paperContent === "citation" && existing.some((m) => m.paperContent === "abstract")) {
      keep.add(key);
      continue;
    }
    console.log(`${doc.paperContent}: ${doc.title}`);
    docs.push(doc);
  }

  const desired = new Map(buildChunks(docs).map((item) => [item.id, item]));
  const toEmbed = [...desired.values()].filter((item) => !vectors.has(item.id));
  const toDelete = [...vectors].filter(([id, m]) => {
    if (desired.has(id)) return false;
    if (m.kind === "paper" && keep.has(paperKey(m.title ?? ""))) return false;
    return m.managedBy === OWNER || (m.kind !== "paper" && manifestIds.has(id));
  }).map(([id]) => id);
  console.log(`${index}: ${toEmbed.length} new chunks, ${toDelete.length} obsolete chunks.`);
  if (plan) return;

  if (toEmbed.length) {
    for (const item of toEmbed) item.metadata.managedBy = OWNER;
    await upsert(toEmbed);
    // Upserts are asynchronous. Preserve prior content until all replacement IDs are readable.
    const pending = new Set(toEmbed.map((item) => item.id));
    const deadline = Date.now() + 10 * 60_000;
    while (pending.size && Date.now() < deadline) {
      const ids = [...pending];
      for (let i = 0; i < ids.length; i += 20) {
        for (const item of await post("/get_by_ids", { ids: ids.slice(i, i + 20) })) pending.delete(item.id);
      }
      if (pending.size) await pause(5000);
    }
    if (pending.size) throw new Error(`${pending.size} new chunks are still pending. Retry after Vectorize processes the upload.`);
  }
  for (let i = 0; i < toDelete.length; i += 100) {
    await post("/delete_by_ids", { ids: toDelete.slice(i, i + 100) });
  }
}

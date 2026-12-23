import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readPublications } from "../../scripts/chat/publication-content.mjs";
import { syncLiveIndex } from "../../scripts/chat/sync-live-index.mjs";

test("catalog merge respects dev edits and hidden papers", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "chat-catalog-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dev = path.join(dir, "dev.json");
  const main = path.join(dir, "main.json");
  await writeFile(dev, JSON.stringify([{ title: "Hide this!", hidden: true }, { title: "Keep me", year: 2025 }]));
  await writeFile(main, JSON.stringify([{ title: "Hide this" }, { title: "Keep me", year: 2024 }, { title: "New paper" }]));
  assert.deepEqual(await readPublications([dev, main]), [{ title: "Keep me", year: 2025 }, { title: "New paper" }]);
});

test("automatic sync preserves curated papers and waits for replacements before deleting", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "chat-sync-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalog = path.join(dir, "publications.json");
  await writeFile(catalog, JSON.stringify([{ title: "Curated paper" }, { title: "New paper", year: 2026 }]));
  const indexed = new Map<string, object>([
    ["curated", { kind: "paper", title: "Curated Paper" }],
    ["old-page", { kind: "project", managedBy: "chat-index-automation" }],
  ]);
  const operations: string[] = [];
  await syncLiveIndex({
    index: "site-chat-dev",
    docs: [],
    publications: [catalog],
    manifestIds: new Set(),
    buildChunks: (docs: { title: string, paperContent: string }[]) => docs.map((doc) => ({ id: doc.title, metadata: doc })),
    async call(route: string, init?: { body: string }) {
      if (route.endsWith("/metadata_index/list")) return { metadataIndexes: [{ propertyName: "scope", indexType: "String" }] };
      if (route.includes("/list?")) return { vectors: [...indexed.keys()].map((id) => ({ id })) };
      const { ids } = JSON.parse(init!.body);
      if (route.endsWith("/get_by_ids")) {
        if (ids.includes("New paper")) operations.push("read replacement");
        return ids.filter((id: string) => indexed.has(id)).map((id: string) => ({ id, metadata: indexed.get(id) }));
      }
      assert.ok(route.endsWith("/delete_by_ids"));
      operations.push("delete");
      assert.deepEqual(ids, ["old-page"]);
    },
    async upsert(items: { id: string, metadata: { paperContent: string } }[]) {
      operations.push("upsert");
      assert.deepEqual(items.map((i) => [i.id, i.metadata.paperContent]), [["New paper", "citation"]]);
      for (const item of items) indexed.set(item.id, item.metadata);
    },
    plan: false,
  });
  assert.deepEqual(operations, ["upsert", "read replacement", "delete"]);
});

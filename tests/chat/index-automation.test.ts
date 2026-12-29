import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { readPublications } from "../../scripts/chat/publication-content.mjs";
import { syncLiveIndex } from "../../scripts/chat/sync-live-index.mjs";

test("the index CLI recovers from a Vectorize gateway timeout during a live scan", async () => {
  const mockFetch = `
    let listAttempts = 0;
    globalThis.fetch = async (url, init) => {
      const { hostname, pathname } = new URL(url);
      if (hostname === "aclanthology.org" || hostname === "arxiv.org" || hostname === "api.crossref.org") {
        return new Response(null, { status: 404 });
      }
      if (hostname !== "api.cloudflare.com" || init.method) throw new Error(\`Unexpected request: \${url}\`);
      if (pathname.endsWith("/metadata_index/list")) {
        return Response.json({ result: { metadataIndexes: [{ propertyName: "scope", indexType: "String" }] } });
      }
      if (pathname.endsWith("/site-chat/list")) {
        if (++listAttempts === 1) return new Response("Gateway timeout", { status: 504 });
        return Response.json({ result: { vectors: [] } });
      }
      throw new Error(\`Unexpected request: \${url}\`);
    };
  `;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(mockFetch)}`,
    "scripts/chat/index-content.mjs", "--auto", "--plan",
  ], {
    cwd: new URL("../../", import.meta.url),
    env: { ...process.env, CF_ACCOUNT_ID: "test", CF_API_TOKEN: "test", VECTORIZE_INDEX: "site-chat", CHAT_INDEX_EXTRA_PUBLICATIONS: "" },
  });
  assert.match(stderr, /HTTP 504 .*\/site-chat\/list\?count=1000\. Retrying in 1s/);
  assert.match(stdout, /site-chat: \d+ new chunks, 0 obsolete chunks/);
});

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

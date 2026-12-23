import assert from "node:assert/strict";
import { test } from "node:test";
import { CitationStream } from "../../worker/citations.ts";

const passages = [
  { title: "Unused paper", url: "/unused", text: "Unused excerpt." },
  { title: "Supporting paper", url: "/support", text: "Supporting excerpt." },
  { title: "Supporting paper", url: "/support", text: "Another supporting excerpt." },
];

test("only cited links are returned and the footer never appears in streamed text", () => {
  const answer = "[emo:focused]The study reported an improvement.\n";
  const output = answer + "[sources:2, 3]";
  for (let split = 0; split <= output.length; split++) {
    const stream = new CitationStream();
    const text = stream.push(output.slice(0, split)) + stream.push(output.slice(split));
    assert.equal(text, answer);
    assert.deepEqual(stream.sources(passages), [{ label: "Supporting paper", href: "/support" }]);
  }
});

test("refusal, missing, truncated and invalid footers yield no links", () => {
  const answer = "浅野の研究やプロジェクトについてならお話しできます。\n";
  for (const footer of ["", "[sources:none]", "[sou", "[sources:2", "[sources:2,4]", "[sources:2] [sources:1]"]) {
    const stream = new CitationStream();
    const text = Array.from(answer + footer, (c) => stream.push(c)).join("");
    assert.equal(text, answer);
    assert.deepEqual(stream.sources(passages), []);
  }
});

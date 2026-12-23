import type { Link } from "../src/lib/chat/types.ts";
import type { Passage } from "./prompt.ts";

const marker = "[sources:";

/** Keeps the model's citation footer out of both the text stream and the voice stream. */
export class CitationStream {
  private pending = "";
  private footer = "";

  push(chunk: string): string {
    if (this.footer) {
      this.footer += chunk;
      return "";
    }
    const text = this.pending + chunk;
    this.pending = "";
    const start = text.indexOf(marker);
    if (start >= 0) {
      this.footer = text.slice(start);
      return text.slice(0, start);
    }
    const open = text.lastIndexOf("[");
    if (open >= 0 && marker.startsWith(text.slice(open))) {
      this.pending = text.slice(open);
      return text.slice(0, open);
    }
    return text;
  }

  sources(passages: readonly Passage[]): Link[] {
    const match = /^\[sources:([1-9]\d*(?:,\s*[1-9]\d*)*)\]$/.exec(this.footer.trimEnd());
    if (!match) return [];
    const sources = new Map<string, Link>();
    for (const id of match[1].split(",")) {
      const passage = passages[Number(id) - 1];
      if (!passage) return [];
      if (passage.url && !sources.has(passage.url)) {
        sources.set(passage.url, { label: passage.title, href: passage.url });
      }
    }
    return [...sources.values()];
  }
}

// Client for POST /api/chat. Successful replies stream as server-sent events; errors come back
// as JSON with a non-200 status.
import { TagStream } from "./tags.ts";
import type { ApiErrorCode, ChatMessage, Lang, ServerEvent } from "./types.ts";

export class ChatApiError extends Error {
  code: ApiErrorCode;
  constructor(code: ApiErrorCode) {
    super(code);
    this.code = code;
  }
}

// Vite replaces import.meta.env.DEV with false in production builds, so the mock below is
// dropped from them. (The typeof check only matters when Node runs this file, in tests.)
const DEV = typeof import.meta.env !== "undefined" && import.meta.env.DEV;
const FIRST_REPLY_TIMEOUT_MS = 30_000;
const REPLY_IDLE_TIMEOUT_MS = 10_000;

export async function* streamChat(
  body: { lang: Lang; messages: ChatMessage[] },
  signal?: AbortSignal,
): AsyncGenerator<ServerEvent> {
  if (DEV) {
    // `npm run dev` with ?mock in the URL: answer from a stand-in instead of the Worker (see mock.ts).
    const mock = await import("./mock.ts");
    const mode = mock.mockMode();
    if (mode) {
      yield* mock.mockChat(body, mode, signal);
      return;
    }
  }
  const deadline = new AbortController();
  let timer = setTimeout(() => deadline.abort(), FIRST_REPLY_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const tags = new TagStream();
  let receivedText = false;
  let receivedError = false;
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: requestSignal,
    });
    if (!res.ok || !res.body) {
      const data = (await res.json().catch(() => ({}))) as { error?: ApiErrorCode };
      throw new ChatApiError(data.error ?? "unavailable");
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    const cancel = () => void reader.cancel().catch(() => {});
    requestSignal.addEventListener("abort", cancel, { once: true });
    let buf = "";
    try {
      for (;;) {
        requestSignal.throwIfAborted();
        const { value, done } = await reader.read();
        requestSignal.throwIfAborted();
        if (done) break;
        buf += value;
        let cut: number;
        while ((cut = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          for (const line of block.split("\n")) {
            requestSignal.throwIfAborted();
            if (!line.startsWith("data: ")) continue;
            const event = JSON.parse(line.slice(6)) as ServerEvent;
            if (event.type === "delta" && tags.push(event.text).text.trim()) {
              receivedText = true;
              clearTimeout(timer);
              timer = setTimeout(() => deadline.abort(), REPLY_IDLE_TIMEOUT_MS);
            }
            if (event.type === "error") receivedError = true;
            if (event.type === "done") {
              if (!receivedText && !receivedError) yield { type: "error", code: "unavailable" };
              yield event;
              return;
            }
            yield event;
          }
        }
      }
    } finally {
      requestSignal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
    // EOF without a terminal event, even if the connection closed cleanly.
    if (!receivedError) yield { type: "error", code: receivedText ? "interrupted" : "unavailable" };
  } catch (error) {
    signal?.throwIfAborted(); // A visitor's cancellation stays quiet.
    if (error instanceof ChatApiError) throw error;
    if (!receivedError) yield { type: "error", code: receivedText ? "interrupted" : "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { PcmSpeech } from "../../src/lib/chat/pcm-stream.ts";

function frame(samples: number[]) {
  const bytes = new Uint8Array(4 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, samples.length * 2, true);
  samples.forEach((sample, i) => view.setInt16(4 + 2 * i, sample, true));
  return bytes;
}

test("PCM across arbitrary network chunks preserves samples and waits for the terminal frame", async () => {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const pcm = new PcmSpeech(new ReadableStream({ start: (controller) => { output = controller; } }));
  const bytes = frame([-32768, 16384, 0, -8192]);
  for (const byte of bytes) output.enqueue(Uint8Array.of(byte));
  output.enqueue(frame([]));
  output.close();
  assert.equal(await pcm.ready(), true);
  assert.equal(pcm.complete, true);
  assert.deepEqual((await pcm.take())?.map((chunk) => Array.from(chunk)), [[-1, 0.5, 0, -0.25]]);
  assert.equal(await pcm.take(), null);
});

test("a truncated stream cannot be mistaken for a fully buffered sentence", async () => {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const pcm = new PcmSpeech(new ReadableStream({ start: (controller) => { output = controller; } }));
  output.enqueue(frame([12, 32]));
  output.close();
  assert.equal(await pcm.ready(), false);
  assert.equal(await pcm.finished, false);
  await assert.rejects(pcm.take(), /incomplete/);
});

test("a real-time stream can start with lead while more of the sentence is still arriving", async () => {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const pcm = new PcmSpeech(new ReadableStream({ start: (controller) => { output = controller; } }));
  // Four half-second frames arrive without a terminator.
  const chunk = frame(new Array<number>(12_000).fill(123));
  for (let i = 0; i < 4; i++) {
    output.enqueue(chunk);
    if (i < 3) await new Promise((resolve) => setTimeout(resolve, 125));
  }
  assert.equal(await pcm.ready(), true);
  assert.equal(pcm.complete, false);
  assert.equal((await pcm.take())?.reduce((total, data) => total + data.length, 0), 48_000);
  output.enqueue(frame([]));
  output.close();
  assert.equal(await pcm.finished, true);
});

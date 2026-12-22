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

test("a slower stream with a known duration waits for a lead that covers the remaining synthesis", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const pcm = new PcmSpeech(new ReadableStream({ start: (controller) => { output = controller; } }));
  const metadata = new Uint8Array(4);
  new DataView(metadata.buffer).setUint32(0, 0x8000_0000 + 120_000, true);
  output.enqueue(metadata);
  let ready = false;
  const readiness = pcm.ready().then((result) => { ready = result; });
  const chunk = frame(new Array<number>(24_000).fill(123));
  for (let i = 0; i < 3; i++) {
    output.enqueue(chunk);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(ready, false);
    now += 2000;
  }
  output.enqueue(chunk);
  await readiness;
  assert.equal(pcm.plannedDuration, 5);
  assert.equal(pcm.duration, 4);
  assert.equal(pcm.complete, false);
  output.enqueue(chunk);
  output.enqueue(frame([]));
  output.close();
  assert.equal(await pcm.finished, true);
});

test("only an eligible successor can be requested before the current stream finishes", async () => {
  for (const withSampleCount of [true, false]) {
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const pcm = new PcmSpeech(new ReadableStream({ start: (controller) => { output = controller; } }));
    if (withSampleCount) {
      const metadata = new Uint8Array(4);
      new DataView(metadata.buffer).setUint32(0, 0x8000_0000 + 96_000, true);
      output.enqueue(metadata);
    }
    let canRequest = false;
    const allowed = pcm.waitForSuccessor().then(() => { canRequest = true; });
    const chunk = frame(new Array<number>(24_000).fill(123));
    output.enqueue(chunk);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(canRequest, false);
    output.enqueue(chunk);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(canRequest, withSampleCount);
    assert.equal(pcm.complete, false);
    output.enqueue(chunk);
    output.enqueue(chunk);
    output.enqueue(frame([]));
    output.close();
    await allowed;
    assert.equal(await pcm.finished, true);
  }
});

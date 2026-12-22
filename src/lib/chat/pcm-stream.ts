/** Stream frames are a little-endian uint32 byte count and mono 24 kHz PCM16. A zero ends synthesis. */
export const PCM_SAMPLE_RATE = 24_000;
const SAMPLE_COUNT_FLAG = 0x8000_0000;
const MAX_FRAME_BYTES = PCM_SAMPLE_RATE * 2;
const MAX_SAMPLES = PCM_SAMPLE_RATE * 90;
const MIN_LEAD_SECONDS = 2;
const MIN_OBSERVATION_MS = 350;
// Allow one HTTP request to get through the Worker while the gateway finishes
// the current sentence. The gateway serializes synthesis for each language.
const SUCCESSOR_LEAD_SAMPLES = 2 * PCM_SAMPLE_RATE;

export class PcmSpeech {
  readonly finished: Promise<boolean>;
  private chunks: Float32Array[] = [];
  private waiters = new Set<() => void>();
  private state: "reading" | "complete" | "failed" = "reading";
  private samples = 0;
  private expectedSamples: number | null = null;
  private firstFrameAt = 0;
  private lastFrameAt = 0;
  private longestArrivalGap = 0;
  private frames = 0;

  constructor(body: ReadableStream<Uint8Array>) {
    this.finished = this.read(body);
  }

  get duration() {
    return this.samples / PCM_SAMPLE_RATE;
  }

  get plannedDuration() {
    return this.expectedSamples === null ? null : this.expectedSamples / PCM_SAMPLE_RATE;
  }

  get complete() {
    return this.state === "complete";
  }

  async ready(): Promise<boolean> {
    while (this.state === "reading") {
      const observedMs = this.lastFrameAt - this.firstFrameAt;
      if (observedMs >= MIN_OBSERVATION_MS && this.hasPlaybackLead(observedMs / 1000)) return true;
      await this.changed();
    }
    return this.complete;
  }

  private hasPlaybackLead(observedSeconds: number): boolean {
    const gap = this.longestArrivalGap / 1000;
    const buffered = this.duration;
    const planned = this.plannedDuration;
    if (planned === null) {
      // Without a known total, wait for a substantial lead at near-playback speed.
      return buffered >= Math.max(MIN_LEAD_SECONDS, 3 * gap, 1.12 * observedSeconds);
    }
    // A continuous sentence can start even when synthesis is slower than playback,
    // provided the buffer can cover both the next chunk and the projected deficit.
    const synthesisPace = 1.12 * (observedSeconds + gap) / buffered;
    const remaining = planned - buffered;
    const deficit = remaining * Math.max(0, synthesisPace - 1);
    return buffered >= Math.max(MIN_LEAD_SECONDS, gap + 0.75, deficit + 0.75);
  }

  async waitForSuccessor(): Promise<void> {
    while (this.state === "reading") {
      if (this.expectedSamples !== null && this.samples > 0 &&
        this.expectedSamples - this.samples <= SUCCESSOR_LEAD_SAMPLES) return;
      await this.changed();
    }
  }

  async take(): Promise<Float32Array[] | null> {
    while (!this.chunks.length && this.state === "reading") await this.changed();
    if (this.state === "failed") throw new Error("incomplete PCM stream");
    if (!this.chunks.length) return null;
    return this.chunks.splice(0);
  }

  private changed() {
    return new Promise<void>((resolve) => this.waiters.add(resolve));
  }

  private notify() {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  private async read(body: ReadableStream<Uint8Array>): Promise<boolean> {
    const reader = body.getReader();
    let pending = new Uint8Array(0);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error("missing PCM terminator");
        const bytes = new Uint8Array(pending.length + value.length);
        bytes.set(pending);
        bytes.set(value, pending.length);
        let offset = 0;
        const view = new DataView(bytes.buffer);
        while (bytes.length - offset >= 4) {
          const size = view.getUint32(offset, true);
          if (size >= SAMPLE_COUNT_FLAG) {
            const count = size - SAMPLE_COUNT_FLAG;
            if (!count || count > MAX_SAMPLES || this.samples || this.expectedSamples !== null) {
              throw new Error("invalid PCM sample count");
            }
            this.expectedSamples = count;
            offset += 4;
            continue;
          }
          if (!size) {
            if (!this.samples || bytes.length !== offset + 4 ||
              (this.expectedSamples !== null && this.samples !== this.expectedSamples)) {
              throw new Error("invalid PCM terminator");
            }
            this.state = "complete";
            return true;
          }
          if (size > MAX_FRAME_BYTES || size % 2 || this.samples + size / 2 > (this.expectedSamples ?? MAX_SAMPLES)) {
            throw new Error("invalid PCM frame length");
          }
          if (bytes.length - offset - 4 < size) break;
          const pcm = new Float32Array(size / 2);
          for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(offset + 4 + i * 2, true) / 32768;
          offset += 4 + size;
          this.samples += pcm.length;
          this.chunks.push(pcm);
          const now = performance.now();
          if (this.frames++) this.longestArrivalGap = Math.max(this.longestArrivalGap, now - this.lastFrameAt);
          else this.firstFrameAt = now;
          this.lastFrameAt = now;
        }
        pending = bytes.slice(offset);
        this.notify();
      }
    } catch {
      this.state = "failed";
      this.chunks.length = 0;
      return false;
    } finally {
      this.notify();
      void reader.cancel().catch(() => {});
    }
  }
}

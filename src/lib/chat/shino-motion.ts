import { CompanionMotion, type CompanionMotionOptions, type armFoldTags, type Intent } from "@tonari/characters/gestures";
import type { CuratedHoldTag } from "./tags.ts";

type HoldTag = (typeof armFoldTags)[number] | CuratedHoldTag;
type HoldStart = Extract<HoldTag, `${string}_start`>;
type HoldRelease = Extract<HoldTag, `${string}_release`>;
type Hold = { kind: "hold"; start: HoldStart; release: HoldRelease; released: boolean };
type Gesture = { kind: "reply"; intent: Intent; variation?: "gentle" } | { kind: "listening" } | Hold;
type SampleOptions = Parameters<CompanionMotion["sample"]>[1];

export class ShinoMotion extends CompanionMotion {
  private readonly idle = new CompanionMotion();
  private queue: Gesture[] = [];
  private playing?: { gesture: Gesture; startsAt: number; returnsAt: number; releaseApplied?: boolean };
  private sampled = false;
  private readonly progressive: boolean;
  private readonly preparedExits = new Map<string, { track: string; seconds: number; release: boolean }>();

  constructor(exitSeconds: Readonly<Record<string, number>> = {}, options?: CompanionMotionOptions, progressive = false) {
    super("default", options);
    this.progressive = progressive;
    for (const [id, seconds] of Object.entries(exitSeconds)) {
      const track = JSON.stringify([id, "exit"]);
      this.preparedExits.set(id, { track, seconds, release: false });
      this.preparedExits.set(JSON.stringify([id, "release"]), { track, seconds, release: true });
    }
  }

  enqueue(intent: Intent, variation?: "gentle") {
    this.queue.push({ kind: "reply", intent, variation });
  }

  enqueueListeningCue() {
    if (this.playing?.gesture.kind !== "listening" && !this.queue.some(({ kind }) => kind === "listening")) {
      this.queue.push({ kind: "listening" });
    }
  }

  clearListeningCues() {
    const index = this.queue.findIndex(({ kind }) => kind === "listening");
    if (index >= 0) this.queue.splice(index, 1);
  }

  hold(tag: HoldTag) {
    if (tag.endsWith("_start")) {
      const start = tag as HoldStart;
      const release = start.replace(/_start$/, "_release") as HoldRelease;
      this.queue.push({ kind: "hold", start, release, released: false });
      return;
    }
    const playing = this.playing?.gesture;
    if (playing?.kind === "hold" && playing.release === tag && !playing.released) {
      playing.released = true;
      return;
    }
    const queued = this.queue.find((gesture) => gesture.kind === "hold" && gesture.release === tag && !gesture.released);
    if (queued?.kind === "hold") queued.released = true;
  }

  releaseHolds() {
    const playing = this.playing?.gesture;
    if (playing?.kind === "hold") playing.released = true;
    for (const gesture of this.queue) {
      if (gesture.kind === "hold") gesture.released = true;
    }
  }

  interruptReply() {
    this.queue.length = 0;
    this.releaseHolds();
  }

  override sample(now: number, options: SampleOptions) {
    if (options.speaking) this.clearListeningCues();
    if (this.sampled && !this.playing) {
      const next = this.queue[0];
      if (next && this.isReady(next, options)) {
        this.queue.shift();
        this.startGesture(next, now, options);
      }
    }
    const playing = this.playing;
    if (playing?.gesture.kind === "hold" && (playing.gesture.released || options.reducedMotion) && !playing.releaseApplied) {
      this.applyHoldTag(playing.gesture.release, now);
      playing.releaseApplied = true;
    }

    // The stage still renders idle, gaze and facial motion. Route skeletal cues
    // through this queue so an automatic think pose can't overtake a return clip.
    const sampleOptions = { ...options, thinking: false };
    const frame = super.sample(now, sampleOptions);
    this.sampled = true;
    const cue = frame.preparedGesture;
    const prepared = cue && options.hasPreparedGesture?.(cue.id);
    if (playing && prepared) {
      const exit = this.preparedExits.get(cue.id);
      // The renderer plays the prepared return after the main cue disappears.
      // Held poses advance the clock with an explicit release cue.
      if (!cue.preparedOnly || exit?.release) {
        const releaseSeconds = cue.preparedOnly ? 0 : cue.releaseSeconds ?? 0;
        const exitSeconds = exit && options.hasPreparedGesture?.(exit.track) ? exit.seconds : 0;
        playing.returnsAt = now - cue.time + cue.duration + releaseSeconds + exitSeconds;
      }
    }
    if (playing && !prepared && Object.keys(frame.idleMask).length === 0 && now >= playing.startsAt && now >= playing.returnsAt) {
      if (playing.gesture.kind === "hold" && !playing.releaseApplied) this.applyHoldTag(playing.gesture.release, now);
      // Render this rest frame before the next cue takes ownership.
      this.playing = undefined;
    }
    return prepared ? frame : this.idle.sample(now, sampleOptions);
  }

  private isReady(gesture: Gesture, options: SampleOptions) {
    if (!this.progressive || options.hasPreparedGesture?.("cross_arms_v1")) return true;
    if (gesture.kind === "listening") return options.hasPreparedGesture?.("ack_v1");
    if (gesture.kind === "reply" && gesture.intent === "greet") return options.hasPreparedGesture?.("greet_v1");
    if (gesture.kind === "reply" && gesture.intent === "ack") return options.hasPreparedGesture?.("ack_v1");
    // The starter catalog has no other cues. Keep them queued until the full catalog is installed.
    return false;
  }

  private startGesture(gesture: Gesture, now: number, options: SampleOptions) {
    let startsAt = now;
    if (gesture.kind === "hold") {
      if (options.reducedMotion) return;
      this.applyHoldTag(gesture.start, now);
    } else if (gesture.kind === "listening") {
      // As an event, a nod that's already under way can finish if speech starts.
      this.event("ack", 0.7, 50, "event", options.phase, now, undefined, { waitForReply: false });
      startsAt += this.getProfile().reactionLead;
    } else {
      this.event(gesture.intent, 0.7, 60, "speech", options.phase, now, gesture.variation, { waitForReply: false });
    }
    this.playing = { gesture, startsAt, returnsAt: now };
  }

  private applyHoldTag(tag: HoldTag, now: number) {
    if ("applyGestureHoldTag" in this && typeof this.applyGestureHoldTag === "function") {
      this.applyGestureHoldTag(tag, now);
    } else if (tag === "cross_arms_start" || tag === "cross_arms_release") {
      this.applyArmFoldTag(tag, now);
    }
  }
}

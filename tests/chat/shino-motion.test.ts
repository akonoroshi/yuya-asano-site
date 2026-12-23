import assert from "node:assert/strict";
import { test } from "node:test";
import { ShinoMotion } from "../../src/lib/chat/shino-motion.ts";

function stage(motion = new ShinoMotion(), hasPreparedGesture = (_id: string) => true) {
  let now = 0;
  const frames = (seconds: number, speaking = false) => Array.from({ length: Math.round(seconds * 60) }, () => ({
    now: now += 1 / 60,
    frame: motion.sample(now, {
      phase: "conversation", speaking, listening: false, reducedMotion: false, hasPreparedGesture,
    }),
  }));
  return { motion, frames };
}

test("each prepared gesture gets its return interval and a rest frame before the next starts", () => {
  const { motion, frames } = stage();
  motion.enqueue("greet");
  motion.enqueue("confident_claim");
  const samples = frames(8, true);
  const first = samples.find(({ frame }) => frame.preparedGesture);
  const cue = first?.frame.preparedGesture;
  assert.ok(first && cue);
  const second = samples.findIndex(({ frame }) => frame.preparedGesture && frame.preparedGesture.id !== cue.id);
  const returnEnds = first.now - cue.time + cue.duration + (cue.releaseSeconds ?? 0);
  assert.ok(second > 0 && samples[second - 1].now >= returnEnds);
  assert.equal(samples[second - 1].frame.preparedGesture, undefined);
  assert.deepEqual(motion.getDebugHistory().map(({ intent }) => intent), ["greet", "confident_claim"]);
});

test("the queue waits for separate certified exit tracks after regular and held releases", () => {
  const exits = { greet_v1: 1.1, cross_arms_v1: 0.7 };
  const { motion, frames } = stage(new ShinoMotion(exits));
  motion.enqueue("greet");
  motion.hold("cross_arms_start");
  motion.hold("cross_arms_release");
  motion.enqueue("confident_claim");
  const samples = frames(12);
  const first = samples.find(({ frame }) => frame.preparedGesture?.id === "greet_v1");
  const fold = samples.find(({ frame }) => frame.preparedGesture?.id === "cross_arms_v1");
  const release = samples.find(({ frame }) => frame.preparedGesture?.id === '["cross_arms_v1","release"]');
  const next = samples.find(({ frame }) => frame.preparedGesture?.id === "confident_claim_v1");
  const firstCue = first?.frame.preparedGesture;
  const releaseCue = release?.frame.preparedGesture;
  assert.ok(first && firstCue && fold && release && releaseCue && next);
  assert.ok(fold.now > first.now - firstCue.time + firstCue.duration + (firstCue.releaseSeconds ?? 0) + exits.greet_v1);
  assert.ok(next.now > release.now - releaseCue.time + releaseCue.duration + exits.cross_arms_v1);
});

test("barge-in preserves the active gesture and drops unreached gestures from the interrupted reply", () => {
  const { motion, frames } = stage();
  motion.enqueue("greet");
  motion.enqueue("confident_claim");
  const before = frames(0.4, true).at(-1)?.frame.preparedGesture;
  assert.ok(before);
  motion.interruptReply();
  motion.enqueueListeningCue();
  const after = frames(0.1)[0].frame.preparedGesture;
  assert.equal(after?.id, before.id);
  assert.ok(after && after.time > before.time);
  const returning = frames(0.8);
  assert.ok(returning.some(({ frame }) => frame.preparedGesture?.id === before.id));
  assert.deepEqual(motion.getDebugHistory().map(({ intent }) => intent), ["greet"]);
  frames(4);
  assert.deepEqual(motion.getDebugHistory().map(({ intent }) => intent), ["greet", "ack"]);
});

test("a reply waits for a listening nod that has already started", () => {
  const { motion, frames } = stage();
  motion.enqueueListeningCue();
  const nod = frames(0.25).at(-1)?.frame.preparedGesture;
  assert.equal(motion.getDebugHistory().at(-1)?.intent, "ack");
  motion.enqueue("greet");
  assert.equal(frames(0.1, true)[0].frame.preparedGesture?.id, nod?.id);
  assert.equal(motion.getDebugHistory().at(-1)?.intent, "ack");
  frames(4, true);
  assert.deepEqual(motion.getDebugHistory().map(({ intent }) => intent), ["ack", "greet"]);
});

test("unavailable reply and listening tracks leave the avatar in desk idle", () => {
  const { motion, frames } = stage(new ShinoMotion(), () => false);
  motion.enqueue("greet");
  motion.enqueueListeningCue();
  for (const { frame } of frames(6)) {
    assert.equal(frame.preparedGesture, undefined);
    assert.deepEqual(frame.armOverwrite, { armL: 0, armR: 0 });
    assert.deepEqual(frame.idleMask, {});
    assert.equal(frame.hands, undefined);
  }
  assert.deepEqual(motion.getDebugHistory().map(({ intent }) => intent), ["greet", "ack"]);
});

test("a queued hold remembers its release, and an interrupted hold plays its prepared return", () => {
  const { motion, frames } = stage();
  motion.enqueue("greet");
  motion.hold("cross_arms_start");
  motion.hold("cross_arms_release");
  motion.enqueue("confident_claim");
  const clip = frames(11).map(({ frame }) => frame.preparedGesture?.id);
  const fold = clip.indexOf("cross_arms_v1");
  const release = clip.indexOf('["cross_arms_v1","release"]');
  const next = clip.indexOf("confident_claim_v1");
  assert.ok(fold > 0 && release > fold && next > release);
  assert.equal(clip[next - 1], undefined);

  motion.hold("cross_arms_start");
  assert.equal(frames(0.3).at(-1)?.frame.preparedGesture?.id, "cross_arms_v1");
  motion.enqueue("farewell");
  motion.interruptReply();
  const remaining = frames(6).map(({ frame }) => frame.preparedGesture?.id);
  assert.equal(remaining[0], "cross_arms_v1");
  assert.ok(remaining.includes('["cross_arms_v1","release"]'));
  assert.equal(remaining.at(-1), undefined);
  assert.ok(motion.getDebugHistory().every(({ intent }) => intent !== "farewell"));
});

test("the mobile starter plays the greeting and queues a full-catalog hold until its tracks arrive", () => {
  let fullCatalog = false;
  const available = (id: string) => fullCatalog || id.includes("greet_v1") || id.includes("ack_v1");
  const { motion, frames } = stage(new ShinoMotion({ greet_v1: .6, cross_arms_v1: .6 }, undefined, true), available);
  motion.enqueue("greet");
  motion.hold("cross_arms_start");
  motion.hold("cross_arms_release");
  const startup = frames(8);
  assert.ok(startup.some(({ frame }) => frame.preparedGesture?.id === "greet_v1"));
  assert.ok(startup.every(({ frame }) => frame.preparedGesture?.id !== "cross_arms_v1"));
  fullCatalog = true;
  const upgraded = frames(8).map(({ frame }) => frame.preparedGesture?.id);
  assert.ok(upgraded.indexOf("cross_arms_v1") >= 0);
  assert.ok(upgraded.includes('["cross_arms_v1","release"]'));
});

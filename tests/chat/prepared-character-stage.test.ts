import assert from "node:assert/strict";
import { test } from "node:test";
import { requirePreparedFrames } from "../../scripts/character-checkout.mjs";

test("the website stage uses certified desk rest when a clip is absent and never enters live rendering", () => {
  const source = `
    function AvatarStage({ proof, catalog, baked, playback, live }) {
      if (catalog.collisionCertificate.fingerprint !== proof) return;
      const preparedDeskCursor = { id: "desk" };
      const sampleTime = 0, cue = undefined, armsAtRest = true, onPreparedSeat = true, playbackTracks = baked?.tracks;
      const directCursor = playback.sample(sampleTime, cue, armsAtRest, onPreparedSeat, playbackTracks);
      const directPose = directCursor !== undefined;
      const cursor = directCursor;
      return directPose ? baked.saved.apply(cursor) : live();
    }
  `;
  const transformed = requirePreparedFrames(source);
  assert.ok(transformed);
  assert.equal(requirePreparedFrames(source.replace("catalog.collisionCertificate.fingerprint !== proof", "false")), undefined);

  const stage = new Function(`${transformed}\nreturn AvatarStage;`)();
  assert.equal(stage.preparedFramesOnly, true);
  const certified = {
    proof: "matched",
    catalog: { collisionCertificate: { fingerprint: "matched" } },
    playback: { sample: () => undefined },
    live: () => assert.fail("Live rendering ran"),
  };
  assert.equal(stage(certified), undefined);
  const baked = { tracks: new Set(["desk"]), saved: { apply: (cursor: { id: string }) => cursor.id } };
  assert.equal(stage({ ...certified, baked }), "desk");
  assert.equal(stage({ ...certified, baked, proof: "wrong-room" }), undefined);
  assert.equal(stage({ ...certified, baked, playback: { sample: () => ({ id: "exit" }) } }), "exit");
});

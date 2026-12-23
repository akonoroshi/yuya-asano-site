import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync, gunzipSync } from "node:zlib";
import { Box3, Vector3 } from "three";
import { createBundledModels } from "@tonari/characters/models";
import { characterStage, characterAssets } from "./character-checkout.mjs";

const maxPartBytes = 4 * 1024 * 1024;
const framesPerBlock = 12;
const starterGestures = ["greet_v1", "ack_v1"];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
// Rounded obstacle bounds from the certified Shino room at cup depth zero.
const layoutPath = new URL("./shino-certified-room-layout.json", import.meta.url);
const cupDepth = 0;

function certificateHash(catalog, scene) {
  const { collisionCertificate, ...body } = catalog;
  // Stream the outer list to avoid copying the large serialized catalog.
  return createHash("sha256").update("[" + collisionCertificate.revision + ",")
    .update(JSON.stringify(body)).update("," + JSON.stringify(scene).slice(1)).digest("hex");
}

/** Bind the packed representation to the fully checked originals and scene. */
export async function prepareMobileCharacterMotions(source, target, manifests) {
  if (!manifests.length) return;
  const sharedLib = join(dirname(characterStage), "../lib");
  const getShared = (file) => import(pathToFileURL(join(sharedLib, file + ".js")).href);
  const [{ validatePreparedCatalog }, { compactReferenceClothing }, { assertAppendedModelMorphs, combineAppendedMorphBakes },
    { deskBreathingId, preparedPhaseIds }, { preparedCollisionInputs }, { bundledGarmentFit }] = await Promise.all([
    getShared("prepared-catalog-validation"), getShared("prepared-reference-clothing"),
    getShared("prepared-model-variant"), getShared("prepared-gesture-trajectory"),
    getShared("prepared-collision-certificate"),
    import(pathToFileURL(join(sharedLib, "../models/data/garment-fit.js")).href),
  ]);
  const bounds = JSON.parse(await readFile(layoutPath, "utf8"));
  const obstacles = bounds.map(box => {
    const metres = box.map(value => value / 1e6);
    return new Box3(new Vector3(...metres.slice(0, 3)), new Vector3(...metres.slice(3)));
  });
  const model = createBundledModels().find(({ id }) => id === "shino");
  const fit = bundledGarmentFit(model.id);
  const sceneFor = catalog => preparedCollisionInputs(catalog, model, fit, cupDepth, obstacles).slice(2);
  const proofs = {};
  const toArrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const [foldModel, originalModel, seatedAnimation] = await Promise.all([
    readFile(join(source, "fold.vrm")), readFile(join(characterAssets, "avatars/shino.vrm")),
    readFile(join(characterAssets, "animations/study-seated.vrma")),
  ]);
  const appended = assertAppendedModelMorphs(toArrayBuffer(originalModel), toArrayBuffer(foldModel));
  const originalModelHash = digest(originalModel);
  const foldModelHash = digest(foldModel);
  const animationHash = digest(seatedAnimation);

  const starterFrom = (catalog, gestureIds) => {
    const ids = [deskBreathingId, ...gestureIds.flatMap(preparedPhaseIds)];
    const selected = (tracks) => Object.fromEntries(ids.map(id => [id, tracks[id]]));
    const times = (durations) => Object.fromEntries(gestureIds.map(id => [id, durations[id]]));
    return {
      ...catalog,
      seatedMotion: {
        ...catalog.seatedMotion,
        entrySeconds: times(catalog.seatedMotion.entrySeconds),
        exitSeconds: times(catalog.seatedMotion.exitSeconds),
        trajectories: catalog.seatedMotion.trajectories.filter(track => ids.includes(track.id)),
      },
      preparedClothing: compactReferenceClothing(catalog.preparedClothing, ids),
      protectedRawPose: { ...catalog.protectedRawPose, tracks: selected(catalog.protectedRawPose.tracks) },
    };
  };

  let starterRest, starterCues;
  for (const { file, parts } of manifests) {
    const compressed = Buffer.concat(await Promise.all(parts.map(part => readFile(join(source, part)))));
    const asset = JSON.parse(gunzipSync(compressed).toString("utf8"));
    const isFold = file === "fold.parts.json";
    const revision = isFold ? 14 : 13;
    if (asset.catalogs.length !== 1 || asset.cupDepthOffset !== cupDepth) throw Error("Unexpected Shino catalog or desk layout");
    const [catalog] = asset.catalogs;
    const scene = sceneFor(catalog);
    if (catalog.modelHash !== (isFold ? foldModelHash : originalModelHash) || catalog.animationHash !== animationHash
      || catalog.collisionCertificate?.fingerprint !== certificateHash(catalog, scene)) {
      throw Error("Shino’s release certificate does not match the packed motion inputs");
    }
    validatePreparedCatalog(catalog, Object.keys(catalog.seatedMotion.entrySeconds), revision);

    if (isFold) {
      // Keep the pose and timing arrays for the small selection before compacting the full catalog.
      starterRest = starterFrom(catalog, []);
    } else starterCues = starterFrom(catalog, starterGestures);
    const name = file.replace(".parts.json", "-mobile");
    proofs[name + ".json"] = { manifestHash: await packAsset(target, name, asset), sceneHash: digest(JSON.stringify(scene)) };
  }
  if (!starterRest || !starterCues) throw Error("Missing mobile startup motion");
  const starter = combineAppendedMorphBakes(validatePreparedCatalog(starterCues, starterGestures, 13),
    validatePreparedCatalog(starterRest, []), appended);
  const startup = {
    ...starterRest,
    sourceBlendHashes: Object.fromEntries(starterGestures.map(id => [id, starterCues.sourceBlendHashes[id]])),
    seatedMotion: starter.seated,
    protectedRawPose: starter.raw,
    preparedClothing: compactReferenceClothing(starter.clothing, starter.trackIds),
    collisionCertificate: { revision: 14, fingerprint: "" },
  };
  const startupScene = sceneFor(startup);
  startup.collisionCertificate.fingerprint = certificateHash(startup, startupScene);
  validatePreparedCatalog(startup, starterGestures);
  const manifestHash = await packAsset(target, "startup-mobile", { catalogs: [startup], cupDepthOffset: cupDepth });
  proofs["startup-mobile.json"] = { manifestHash, sceneHash: digest(JSON.stringify(startupScene)) };
  await writeFile(join(target, "mobile-proofs.json"), JSON.stringify(proofs));
}

/** Repack identical catalog values into independently decodable blocks. */
async function packAsset(target, name, asset) {
  const blocks = [];
  const partNames = [];
  const partHashes = [];
  let byteLength = 0;

  async function flush() {
    if (!byteLength) return;
    const data = Buffer.concat(blocks, byteLength);
    const hash = digest(data);
    const part = name + "-" + hash.slice(0, 16) + ".bin";
    await writeFile(join(target, part), data);
    partNames.push(part);
    partHashes.push(hash);
    blocks.length = 0;
    byteLength = 0;
  }

  async function append(uncompressed) {
    const block = deflateRawSync(uncompressed, { level: 3 });
    if (byteLength + block.length > maxPartBytes) await flush();
    const location = [partNames.length, byteLength, block.length];
    blocks.push(block);
    byteLength += block.length;
    return location;
  }

  for (const catalog of asset.catalogs) {
    const clothing = catalog.preparedClothing;
    if (clothing?.buffers) {
      for (let index = 0; index < clothing.buffers.length; index++) {
        const encoded = clothing.buffers[index];
        const decoded = Buffer.from(encoded, "base64");
        if (decoded.toString("base64") !== encoded) throw new Error("Noncanonical clothing buffer");
        clothing.buffers[index] = await append(decoded);
      }
    }
    for (const [id, frames] of Object.entries(catalog.protectedRawPose.tracks)) {
      const chunks = [];
      for (let start = 0; start < frames.length; start += framesPerBlock) {
        chunks.push(await append(Buffer.from(JSON.stringify(frames.slice(start, start + framesPerBlock)))));
      }
      catalog.protectedRawPose.tracks[id] = { length: frames.length, chunks };
    }
  }
  await flush();
  const manifest = JSON.stringify({ ...asset, parts: partNames, partHashes, framesPerBlock });
  await writeFile(join(target, name + ".json"), manifest);
  return digest(manifest);
}

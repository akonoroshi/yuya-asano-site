import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = new URL("../../vrm-characters/", import.meta.url);
const require = createRequire(import.meta.url);

const installedPackage = dirname(require.resolve("@tonari/characters/package.json"));
export const websiteMotionDirectory = join(installedPackage, "assets", "shino-website");

export const shinoWebsiteMotion = existsSync(join(websiteMotionDirectory, "fold.parts.json"));
export const characterCheckout = !shinoWebsiteMotion && existsSync(new URL("package.json", checkout))
  ? fileURLToPath(checkout)
  : undefined;

const characterPackage = characterCheckout ?? installedPackage;
export const characterAssets = join(characterPackage, "assets");
export const characterStage = join(characterPackage, characterCheckout ? "src/components/AvatarStage.tsx" : "dist/components/AvatarStage.js");

const preparedFrame = /const directCursor = playback\.sample\(sampleTime, cue, armsAtRest, onPreparedSeat, playbackTracks\);\s+const directPose = directCursor !== undefined;/;
const drawingBufferSize = /renderer\.setSize\((width, height|Math\.round\(width \* scale\), Math\.round\(height \* scale\)), false\);/;

/** Keep the first visible frame at the shared renderer's startup resolution. */
export function enableShinoHighResolution(source) {
  const startupRatio = /renderer\.setPixelRatio\((?:2|lowMemory \? 1 : 2)\);/;
  const renderedFrame = "const renderFinished = measureFrame ? performance.now() : 0;";
  if (!startupRatio.test(source) || !drawingBufferSize.test(source) || !source.includes(renderedFrame)) {
    throw new Error("The shared avatar stage does not support Shino's drawing buffer sizing");
  }

  return source
    .replace(startupRatio, `$&
        const startupPixelRatio = renderer.getPixelRatio();
        let shinoFirstFrameRendered = false;
        let shinoHighResolutionRejected = false;`)
    .replace(drawingBufferSize, `let highResolutionApplied = false;
        const deviceMemory = Reflect.get(navigator, 'deviceMemory');
        const preferredRatio = Math.min(window.devicePixelRatio, typeof deviceMemory === 'number' && deviceMemory < 4 ? 2 : 3);
        if (shinoFirstFrameRendered && !shinoHighResolutionRejected && preferredRatio > startupPixelRatio) {
          const gl = renderer.getContext();
          if (!gl.isContextLost()) {
            const [maxWidth, maxHeight] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
            const maxBufferSide = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
            const pixelRatio = Math.min(preferredRatio, Math.sqrt(3_000_000 / (width * height)),
              Math.min(maxWidth, maxBufferSide) / width, Math.min(maxHeight, maxBufferSide) / height);
            if (pixelRatio > startupPixelRatio) {
              renderer.setDrawingBufferSize(width, height, pixelRatio);
              highResolutionApplied = gl.drawingBufferWidth === Math.floor(width * pixelRatio)
                && gl.drawingBufferHeight === Math.floor(height * pixelRatio);
              shinoHighResolutionRejected = !highResolutionApplied;
            }
          }
        }
        if (!highResolutionApplied) renderer.setDrawingBufferSize($1, startupPixelRatio);`)
    .replace(renderedFrame, `$&
        if (!shinoFirstFrameRendered && activeVrm?.scene.visible) {
          shinoFirstFrameRendered = true;
          if (window.devicePixelRatio > startupPixelRatio) requestAnimationFrame(() => { if (!disposed) sizeRenderer(); });
        }`);
}

/** Keep the shared certificate loader and renderer, with desk rest as the only pose fallback. */
export function requirePreparedFrames(source) {
  if (!source.includes("catalog.collisionCertificate.fingerprint !== proof")
    || !source.includes("baked.saved.apply(cursor)") || !preparedFrame.test(source)) return;

  const playback = source.replace(preparedFrame, `const directCursor = playback.sample(sampleTime, cue, armsAtRest, onPreparedSeat, playbackTracks)
            ?? (baked?.tracks.has(preparedDeskCursor.id) ? preparedDeskCursor : undefined);
          if (!directCursor) return;
          const directPose = true;`);
  return playback + '\nObject.defineProperty(AvatarStage, "preparedFramesOnly", { value: true });\n';
}

export function shinoWebsiteManifests() {
  if (!shinoWebsiteMotion) return [];
  return ["fold.parts.json", "other.parts.json"].map((file) => {
    const manifest = JSON.parse(readFileSync(join(websiteMotionDirectory, file), "utf8"));
    if (!Array.isArray(manifest.parts) || !manifest.parts.length
      || manifest.parts.some((part) => !/^[a-z0-9-]+\.bin$/u.test(part))
      || !Object.keys(manifest.exitSeconds ?? {}).length) {
      throw new Error(`Invalid Shino motion manifest ${file}`);
    }
    return { file, ...manifest };
  });
}

export function shinoPreparedExitSeconds() {
  if (shinoWebsiteMotion) {
    if (!requirePreparedFrames(readFileSync(characterStage, "utf8"))) {
      throw new Error("The shared avatar stage does not support certified Shino playback");
    }
    const durations = {};
    for (const { exitSeconds } of shinoWebsiteManifests()) {
      for (const [id, seconds] of Object.entries(exitSeconds)) {
        durations[id] = Math.max(seconds, durations[id] ?? 0);
      }
    }
    return durations;
  }
  const path = join(characterAssets, "avatars", "shino.gestures.json");
  if (!existsSync(path) || !existsSync(characterStage) || !requirePreparedFrames(readFileSync(characterStage, "utf8"))) return {};

  const { catalogs } = JSON.parse(readFileSync(path, "utf8"));
  // Reserve enough time for any profile. The renderer verifies the certificate and selects the track.
  const durations = new Map();
  for (const { collisionCertificate, seatedMotion, preparedClothing, protectedRawPose } of catalogs) {
    if (!/^[a-f0-9]{64}$/u.test(collisionCertificate?.fingerprint ?? "") || !preparedClothing || !protectedRawPose
      || !seatedMotion?.exitSeconds || !seatedMotion.trajectories?.some(({ id }) => id === "desk_breathing_v1")) continue;
    for (const [id, seconds] of Object.entries(seatedMotion.exitSeconds)) {
      if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
        durations.set(id, Math.max(seconds, durations.get(id) ?? 0));
      }
    }
  }
  return Object.fromEntries(durations);
}

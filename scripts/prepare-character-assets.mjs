import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { characterAssets, shinoPreparedExitSeconds, shinoWebsiteManifests, websiteMotionDirectory } from "./character-checkout.mjs";

import { packMobileCharacterMotion } from "./pack-mobile-character-motion.mjs";

const destination = fileURLToPath(new URL("../public/characters/", import.meta.url));

const files = ["avatars/shino.png", "avatars/LICENSES.md"];
if (Object.keys(shinoPreparedExitSeconds()).length > 0) files.push(
  "avatars/shino.vrm",
  "avatars/shino-iris.png",
  "avatars/shino-uniform.png",
  "avatars/shino-ribbon.png",
  "avatars/hair-sheen.png",
  "animations/study-seated.vrma",
  "animations/100style-NOTICE.txt",
  "animations/Quaternius-LICENSE.txt",
  "animations/THIRD_PARTY_NOTICES.md",
  "motion-references/NOTICE.md",
);

const manifests = shinoWebsiteManifests();
if (!manifests.length && Object.keys(shinoPreparedExitSeconds()).length) files.push("avatars/shino.gestures.json");

const assets = files.map((file) => [join(characterAssets, file), file]);
if (manifests.length) {
  assets.push([join(websiteMotionDirectory, "fold.vrm"), "avatars/shino-fold.vrm"]);
  for (const file of manifests.flatMap(({ file, parts }) => [file, ...parts])) {
    assets.push([join(websiteMotionDirectory, file), join("shino-website", file)]);
  }
}
await Promise.all(assets.map(async ([source, file]) => {
  const target = join(destination, file);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
}));

for (const manifest of manifests) {
  await packMobileCharacterMotion(websiteMotionDirectory, join(destination, "shino-website"), manifest);
}

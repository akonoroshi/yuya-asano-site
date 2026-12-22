import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync, gunzipSync } from "node:zlib";

const maxPartBytes = 4 * 1024 * 1024;
const framesPerBlock = 12;

/** Repack identical catalog values into independently decodable blocks. */
export async function packMobileCharacterMotion(source, target, { file, parts }) {
  const compressed = Buffer.concat(await Promise.all(parts.map(part => readFile(join(source, part)))));
  const asset = JSON.parse(gunzipSync(compressed).toString("utf8"));
  const blocks = [];
  const partNames = [];
  const name = file.replace(".parts.json", "-mobile");
  let byteLength = 0;

  async function flush() {
    if (!byteLength) return;
    const data = Buffer.concat(blocks, byteLength);
    const hash = createHash("sha256").update(data).digest("hex").slice(0, 16);
    const part = name + "-" + hash + ".bin";
    await writeFile(join(target, part), data);
    partNames.push(part);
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
  await writeFile(join(target, name + ".json"), JSON.stringify({ ...asset, parts: partNames, framesPerBlock }));
}

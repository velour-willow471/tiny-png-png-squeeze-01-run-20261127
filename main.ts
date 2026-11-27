// tiny-png — a lossless PNG re-encoder for make.fun's png-squeeze-01-run-20261127.
// Reads every /input/<id>/image.png (1280x720 RGBA screenshots) and writes the
// smallest exact PNG it can find as /output/<id>/image.png. The search (in
// squeeze.mjs) tries palette / grey / RGB / RGBA forms, several palette orders,
// per-row adaptive filters and several zlib level-9 settings, and keeps the
// smallest file by measured bytes, so the run is deterministic: it reads no
// clock, no environment and no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './pngcodec.mjs';
import { encodePng } from './squeeze.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}

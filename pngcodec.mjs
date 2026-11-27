// pngcodec.mjs — my own minimal PNG codec for this entry, written from scratch
// in this session. Reads 8-bit, non-interlaced PNGs (colour types 0, 2, 3, 4, 6)
// into RGBA bytes, and writes PNG files from chunk lists. Uses node:zlib only
// for inflate/deflate; every PNG concept here (chunk framing, CRC-32, filters)
// is implemented below by hand.

import { inflateSync } from 'node:zlib';

export const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** Channels per colour type at bit depth 8. */
export const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (PNG's ISO 3309) over bytes[start, end). */
export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Assemble a PNG file from [type, data] chunk pairs. */
export function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR chunk data for an 8-bit, non-interlaced image of the given colour type. */
export function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  d[10] = 0;
  d[11] = 0;
  d[12] = 0;
  return d;
}

/**
 * Decode a PNG file's bytes to RGBA. Returns { ok: true, width, height, rgba }
 * or { ok: false, why }. Accepts only what the contest accepts: one IHDR
 * (bit depth 8, no interlace, colour type 0/2/3/4/6), optional PLTE (type 3)
 * and tRNS, one run of IDAT holding a single zlib stream, then IEND.
 */
export function decodePng(bytes) {
  const fail = (why) => ({ ok: false, why });
  if (bytes.length < 8) return fail('file too short for a PNG signature');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return fail('bad PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let trns = null;
  const idat = [];
  let seenIhdr = false;
  let seenIend = false;
  let seenIdat = false;
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const dataStart = at + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) return fail(`chunk ${type} runs past the end`);
    if (view.getUint32(dataEnd) !== crc32(bytes, at + 4, dataEnd)) return fail(`chunk ${type} has a bad CRC`);
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (seenIhdr) return fail('two IHDR chunks');
      seenIhdr = true;
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      if (data[8] !== 8) return fail(`bit depth ${data[8]}, not 8`);
      colourType = data[9];
      if (!(colourType in CHANNELS)) return fail(`colour type ${colourType} not accepted`);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return fail('compressed, filtered or interlaced PNG');
    } else if (type === 'PLTE') {
      if (colourType !== 3) return fail('PLTE without colour type 3');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('bad PLTE length');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('two tRNS chunks');
      trns = data;
    } else if (type === 'IDAT') {
      if (!seenIhdr) return fail('IDAT before IHDR');
      seenIdat = true;
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return fail('non-empty IEND');
      seenIend = true;
      at = dataEnd + 4;
      break;
    } else {
      return fail(`chunk ${type} not accepted`);
    }
    at = dataEnd + 4;
  }
  if (!seenIhdr) return fail('no IHDR');
  if (!seenIdat) return fail('no IDAT');
  if (!seenIend) return fail('no IEND');
  if (at !== bytes.length) return fail('bytes after IEND');
  if (colourType === 3 && palette === null) return fail('palette image without PLTE');

  // Join the IDAT chunks into one zlib stream and inflate it.
  let total = 0;
  for (const part of idat) total += part.length;
  const stream = new Uint8Array(total);
  let off = 0;
  for (const part of idat) { stream.set(part, off); off += part.length; }
  let raw;
  try {
    raw = inflateSync(stream);
  } catch (e) {
    return fail(`IDAT does not inflate: ${e.message}`);
  }
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) {
    return fail(`inflated data is ${raw.length} bytes, expected ${height * (stride + 1)}`);
  }

  // Unfilter the rows.
  const samples = new Uint8Array(height * stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) return fail(`row ${y} has filter ${filter}`);
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = row[x];
      const left = x >= ch ? out[x - ch] : 0;
      const up = y === 0 ? 0 : prev[x];
      const upLeft = y === 0 || x < ch ? 0 : prev[x - ch];
      let v;
      if (filter === 0) v = a;
      else if (filter === 1) v = a + left;
      else if (filter === 2) v = a + up;
      else if (filter === 3) v = a + ((left + up) >> 1);
      else {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        v = a + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      }
      out[x] = v & 0xff;
    }
    prev.set(out);
  }

  // Expand the samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    // tRNS for RGB: one 16-bit-per-sample triple marks that exact colour transparent.
    let keyR = -1;
    let keyG = -1;
    let keyB = -1;
    if (trns !== null && trns.length === 6) {
      keyR = trns[1];
      keyG = trns[3];
      keyB = trns[5];
    }
    for (let i = 0, d = 0; i < samples.length; i += 3, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i + 1];
      rgba[d + 2] = samples[i + 2];
      rgba[d + 3] = samples[i] === keyR && samples[i + 1] === keyG && samples[i + 2] === keyB ? 0 : 255;
    }
  } else if (colourType === 0) {
    // tRNS for grey: one 16-bit sample marks that exact grey transparent.
    let key = -1;
    if (trns !== null && trns.length === 2) key = trns[1];
    for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = samples[i] === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0; i < samples.length; i += 2, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = samples[i + 1];
    }
  } else {
    // Palette: samples are indices; tRNS gives per-entry alpha.
    for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
      const idx = samples[i];
      if (idx * 3 + 2 >= palette.length) return fail(`palette index ${idx} out of range`);
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}

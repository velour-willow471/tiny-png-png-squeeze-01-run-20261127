// squeeze.mjs — my own PNG re-encoder, written from scratch in this session.
// Strategy: pick the smallest exact representation among several colour forms
// (palette in several orders, grey / grey+alpha / RGB / RGBA, with a tRNS key
// when the image has a single transparent colour), several per-row filter
// choices (minimum-sum, fewest-pairs, per-row brute force weighed by zlib,
// fixed filters), and several zlib settings at level 9. Everything is chosen
// by measured byte counts, so the program is deterministic: no clock reads,
// no randomness, no environment input.

import { deflateSync, constants } from 'node:zlib';
import { ihdrOf, pngOf } from './pngcodec.mjs';
import { deflateCustom } from './deflate.mjs';

const { Z_DEFAULT_STRATEGY, Z_FILTERED, Z_RLE } = constants;

/** Words of the RGBA bytes as 32-bit values (a copy when misaligned). */
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/**
 * What the image holds: whether every pixel is opaque, whether every pixel is
 * grey, and its colours (at most 256) with counts and first positions.
 */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, { count: 1, first: i });
      } else k.count++;
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([word, v]) => {
        const d = v.first * 4;
        return { word, count: v.count, first: v.first, rgba: [rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]] };
      });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent colour the image may key by tRNS instead of an
 * alpha channel: every non-opaque pixel is alpha 0 of that one colour, and no
 * opaque pixel has that colour. Null when there is none.
 */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** Luminance weight, for palette ordering. */
const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

/** Squared colour distance with perceptual-ish channel weights. */
function colourDist(a, b) {
  const dr = a.rgba[0] - b.rgba[0];
  const dg = a.rgba[1] - b.rgba[1];
  const db = a.rgba[2] - b.rgba[2];
  const da = a.rgba[3] - b.rgba[3];
  return 3 * dr * dr + 6 * dg * dg + db * db + 4 * da * da;
}

/**
 * Order palette entries: transparent entries first (by alpha, then word), then
 * the opaque ones by `order`: 'count' (most frequent first), 'luminance',
 * 'first' (first appearance scanning the image), or 'greedy' (each next entry
 * the unused colour closest to the previous one, starting from the most
 * frequent — keeps colours that sit next to each other in the image at nearby
 * indices, which the Sub filter turns into small deltas).
 */
function paletteOrder(colours, order) {
  const transparent = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
  const opaque = colours.filter((c) => c.rgba[3] === 255);
  if (order === 'count') opaque.sort((x, y) => y.count - x.count || x.word - y.word);
  else if (order === 'luminance') opaque.sort((x, y) => lum(x) - lum(y) || x.word - y.word);
  else if (order === 'first') opaque.sort((x, y) => x.first - y.first);
  else if (order === 'greedy') {
    opaque.sort((x, y) => y.count - x.count || x.word - y.word);
    const rest = opaque.slice(1);
    const chain = opaque.length === 0 ? [] : [opaque[0]];
    const used = new Set(chain.length === 0 ? [] : [chain[0].word]);
    while (rest.length > 0) {
      const last = chain[chain.length - 1];
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const d = colourDist(last, rest[i]);
        if (d < bestDist) { bestDist = d; best = i; }
      }
      chain.push(rest[best]);
      used.add(rest[best].word);
      rest.splice(best, 1);
    }
    return [...transparent, ...chain];
  }
  return [...transparent, ...opaque];
}

/** The palette form: { plte, trns, indices }. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

/** The forms an image can be written in: each { colourType, bpp, samples, plte, trns, label }. */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'greedy', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, label: `palette-${order}` });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, label: `type${ct}${key !== null ? '-trns' : ''}` });
  return forms;
}

/** Paeth predictor over left, above and up-left samples. */
function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  return pa <= pb && pa <= pc ? left : pb <= pc ? above : upLeft;
}

/** Filter one row of `cur` against `prev` (null on the first row) into `out`. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev === null ? 0 : prev[x];
    const upLeft = prev === null || x < bpp ? 0 : prev[x - bpp];
    let pred;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = cur[x] - pred;
  }
}

/** Sum of absolute values of a filtered row read as signed bytes. */
function signedAbsSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

/** How many distinct neighbouring byte pairs a filtered row holds. */
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The raw (filtered) data of an image's samples, one filter byte per row.
 * `choice` is a fixed filter type (0..4), 'minsum' (lowest signed-abs sum per
 * row), 'pairs' (fewest distinct byte pairs per row) or 'brute' (each row's
 * five filters weighed by a level-1 zlib run over the bytes written so far).
 * 'adaptive' returns both the minsum and the pairs raw data from one shared
 * filtering pass: { minsum, pairs }.
 */
export function filtered(samples, width, height, bpp, choice, bruteLevel = 1) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const rawPairs = choice === 'adaptive' ? new Uint8Array(height * (stride + 1)) : null;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    if (choice === 'minsum' || choice === 'pairs' || choice === 'adaptive') {
      let typeMin = 0;
      let bestMin = Infinity;
      let typePairs = 0;
      let bestPairs = Infinity;
      for (let t = 0; t < 5; t++) {
        if (choice === 'minsum' || choice === 'adaptive') {
          const cost = signedAbsSum(trial[t]);
          if (cost < bestMin) { bestMin = cost; typeMin = t; }
        }
        if (choice === 'pairs' || choice === 'adaptive') {
          const cost = pairsOf(trial[t]);
          if (cost < bestPairs) { bestPairs = cost; typePairs = t; }
        }
      }
      if (choice === 'adaptive') {
        raw[at] = typeMin;
        raw.set(trial[typeMin], at + 1);
        rawPairs[at] = typePairs;
        rawPairs.set(trial[typePairs], at + 1);
        continue;
      }
      type = choice === 'minsum' ? typeMin : typePairs;
    } else if (choice === 'brute') {
      // Weigh each trial by compressing it (with its filter byte) at level 1,
      // using the raw bytes already chosen as the dictionary.
      const before = raw.subarray(Math.max(0, at - 32768), at);
      const rowBuf = new Uint8Array(stride + 1);
      for (let t = 0; t < 5; t++) {
        rowBuf[0] = t;
        rowBuf.set(trial[t], 1);
        const len = deflateSync(rowBuf, before.length === 0
          ? { level: bruteLevel, memLevel: 9 }
          : { level: bruteLevel, memLevel: 9, dictionary: before }).length;
        if (len < best) { best = len; type = t; }
      }
    } else {
      throw new Error(`unknown filter choice ${choice}`);
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  if (choice === 'adaptive') return { minsum: raw, pairs: rawPairs };
  return raw;
}

/** Chunk overhead (length + type + CRC) of a form's PLTE and tRNS chunks. */
export const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** zlib settings tried for a finalist. RLE and Huffman-only never win on filtered data; memLevel 9 never beat 8 here. */
const FINAL_SETTINGS = [
  { level: 9, memLevel: 8, strategy: Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: Z_FILTERED },
];

/** The screening setting: level 6 ranks candidates the same as level 9 here and costs half as much. */
const SCREEN_SETTINGS = { level: 6, memLevel: 8, strategy: Z_DEFAULT_STRATEGY };

/**
 * Encode one RGBA image (width x height) as the smallest PNG this search
 * finds. Returns the PNG file's bytes.
 *
 * The search: every form (see formsOf) with every filter choice — the five
 * fixed filters, the minimum-sum and fewest-pairs adaptive choices — is
 * screened at level 6; the best form also gets the per-row brute-force
 * choice; the three best candidates are then compressed at level 9 under
 * several strategies and the smallest file wins. All choices are by measured
 * byte counts, so the run is deterministic.
 */
export function encodePng(rgba, width, height) {
  const forms = formsOf(rgba);
  const candidates = [];
  for (const form of forms) {
    for (const choice of [0, 1, 2, 3, 4]) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN_SETTINGS);
      candidates.push({ form, choice, data, bytes: zlib.length + chunkBytes(form) });
    }
    // minsum and pairs share one filtering pass.
    const { minsum, pairs } = filtered(form.samples, width, height, form.bpp, 'adaptive');
    for (const [choice, data] of [['minsum', minsum], ['pairs', pairs]]) {
      const zlib = deflateSync(data, SCREEN_SETTINGS);
      candidates.push({ form, choice, data, bytes: zlib.length + chunkBytes(form) });
    }
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  // The best form also gets the per-row brute-force filter choice.
  const bestForm = candidates[0].form;
  const bruteData = filtered(bestForm.samples, width, height, bestForm.bpp, 'brute');
  const bruteZlib = deflateSync(bruteData, SCREEN_SETTINGS);
  candidates.push({ form: bestForm, choice: 'brute', data: bruteData, bytes: bruteZlib.length + chunkBytes(bestForm) });
  candidates.sort((a, b) => a.bytes - b.bytes);
  // The three best candidates get every final zlib setting; keep the smallest file.
  const finalists = candidates.slice(0, 3);
  let best = null;
  let bestData = null;
  for (const c of finalists) {
    for (const settings of FINAL_SETTINGS) {
      const zlib = deflateSync(c.data, settings);
      const bytes = zlib.length + chunkBytes(c.form);
      if (best === null || bytes < best.bytes) {
        best = { form: c.form, bytes, zlib };
        bestData = c.data;
      }
    }
  }
  // The custom optimal-parsing DEFLATE encoder usually beats zlib level 9 by
  // a few percent on this data; keep it when it is smaller.
  const custom = deflateCustom(bestData);
  if (custom.length + chunkBytes(best.form) < best.bytes) {
    best = { form: best.form, bytes: custom.length + chunkBytes(best.form), zlib: custom };
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.zlib.buffer, best.zlib.byteOffset, best.zlib.length)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

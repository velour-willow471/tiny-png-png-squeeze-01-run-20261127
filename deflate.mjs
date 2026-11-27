// deflate.mjs — my own DEFLATE encoder, written from scratch in this session.
// It beats node:zlib level 9 on this contest's filtered PNG data by a few
// percent, which is worth several points per instance. How it works:
//
//   1. A lazy-matching LZ77 pass over the whole stream (hash chains, longest
//      match wins unless the next position matches longer) gives token
//      frequencies per block.
//   2. Each block (256 KiB of input) is re-parsed by a forward shortest-path
//      search: at every position the literal edge and one edge per
//      Pareto-optimal (length, distance) pair from the hash chains are relaxed
//      with bit costs from the block's Huffman code lengths.
//   3. The Huffman tables are refined once from the optimal parse, and the
//      block is written as a dynamic-Huffman DEFLATE block. Blocks are joined
//      into one zlib stream (header 0x78 0xDA, adler32 trailer).
//
// Everything is deterministic: fixed chain limits, no clock, no randomness.
// The encoder is only ever used when its output is smaller than zlib's —
// encodePng in squeeze.mjs compares and keeps the smaller stream.

// ---- DEFLATE length / distance code tables (RFC 1951) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

export function lengthSymbol(len) {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return s;
  return 0;
}
export function distSymbol(dist) {
  for (let s = 29; s >= 0; s--) if (dist >= DIST_BASE[s]) return s;
  return 0;
}

// ---- Bit writer (DEFLATE packs multi-bit fields LSB-first, Huffman codes MSB-first) ----
class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitCnt = 0; }
  write(value, count) {
    if (count === 0) return;
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  finish() {
    if (this.bitCnt > 0) this.bytes.push(this.bitBuf & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

/** Reverse the low `len` bits of `code` (Huffman codes go out MSB-first). */
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}

// ---- Length-limited Huffman code lengths (heap tree + frequency scaling) ----
export function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  let scale = 0;
  for (;;) {
    const f = new Float64Array(n);
    for (const s of syms) f[s] = Math.max(1, freqs[s] >> scale);
    // Join the two smallest nodes until one tree is left. Ties break by
    // symbol, so the build is deterministic.
    const nodes = syms.map((s) => ({ freq: f[s], sym: s, left: null, right: null }));
    while (nodes.length > 1) {
      let m1 = 0;
      let m2 = 1;
      const less = (a, b) => a.freq < b.freq || (a.freq === b.freq && (a.sym ?? 1e9) < (b.sym ?? 1e9));
      if (less(nodes[m2], nodes[m1])) { const t = m1; m1 = m2; m2 = t; }
      for (let i = 2; i < nodes.length; i++) {
        if (less(nodes[i], nodes[m1])) { m2 = m1; m1 = i; }
        else if (less(nodes[i], nodes[m2])) m2 = i;
      }
      const a = nodes[m1];
      const b = nodes[m2];
      nodes.splice(Math.max(m1, m2), 1);
      nodes.splice(Math.min(m1, m2), 1);
      nodes.push({ freq: a.freq + b.freq, sym: null, left: a, right: b });
    }
    const depths = new Uint8Array(n);
    let maxDepth = 0;
    const walk = (node, d) => {
      if (node.sym !== null) { depths[node.sym] = d; if (d > maxDepth) maxDepth = d; return; }
      walk(node.left, d + 1);
      walk(node.right, d + 1);
    };
    walk(nodes[0], 0);
    if (maxDepth <= maxBits) {
      for (const s of syms) lengths[s] = depths[s];
      return lengths;
    }
    // Too deep: halve the frequencies (keeping every used symbol at least 1)
    // and rebuild. With all frequencies 1 the depth is at most ceil(log2(n)).
    scale++;
    if (scale > 30) throw new Error('huffman length limiting did not converge');
  }
}

/** Canonical Huffman codes from code lengths (bit-reversed for the wire). */
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = reverseBits(nextCode[l]++, l);
  }
  return codes;
}

// ---- LZ77 matching (shared hash tables) ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 256;
const GOOD_LEN = 64;

function makeTables(n) {
  return { head: new Int32Array(HASH_SIZE).fill(-1), prev: new Int32Array(n) };
}

/** Lazy-matching tokenization of the whole stream. */
export function tokenize(data, tables) {
  const n = data.length;
  const { head, prev } = tables;
  const kinds = [];
  const vals = [];
  const dists = [];
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
  const insert = (k) => {
    if (k + 2 < n) {
      const h = hashAt(k);
      prev[k] = head[h];
      head[h] = k;
    }
  };
  function longest(i, maxLen) {
    const h = hashAt(i);
    let bestLen = 0;
    let bestDist = 0;
    let cand = head[h];
    let chain = MAX_CHAIN;
    const limit = i > 32768 ? i - 32768 : 0;
    while (cand >= limit && chain-- > 0) {
      if (data[cand + bestLen] === data[i + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = i - cand;
          if (len >= GOOD_LEN || len >= maxLen) break;
        }
      }
      cand = prev[cand];
    }
    return { len: bestLen, dist: bestDist };
  }
  let i = 0;
  while (i < n) {
    if (i + 2 >= n) { kinds.push(0); vals.push(data[i]); dists.push(0); i++; continue; }
    const m1 = longest(i, Math.min(258, n - i));
    insert(i);
    if (m1.len >= 3) {
      const m2 = i + 3 < n ? longest(i + 1, Math.min(258, n - i - 1)) : { len: 0, dist: 0 };
      if (m2.len > m1.len) {
        kinds.push(0); vals.push(data[i]); dists.push(0);
        i++;
        continue;
      }
      kinds.push(1); vals.push(m1.len); dists.push(m1.dist);
      for (let j = 1; j < m1.len; j++) insert(i + j);
      i += m1.len;
    } else {
      kinds.push(0); vals.push(data[i]); dists.push(0);
      i++;
    }
  }
  return { kinds, vals, dists };
}

/**
 * Optimal re-parse of one byte range [from, to): forward shortest-path DP.
 * At every position the literal edge and one edge per Pareto-optimal
 * (length, distance) pair from the hash chains are relaxed with bit costs
 * from the block's Huffman code lengths. Returns the token lists.
 */
export function parseOptimal(data, from, to, litLen, distLen, tables) {
  const { head, prev } = tables;
  head.fill(-1);
  const n = to - from;
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  // Bit costs for the DP. Symbols the lazy pass never used have no code
  // (length 0); they must cost a penalty, never 0 — a free literal would make
  // the search emit thousands of "free" literals instead of matches.
  const PENALTY = 15;
  const litC = new Float64Array(256);
  for (let b = 0; b < 256; b++) litC[b] = litLen[b] > 0 ? litLen[b] : PENALTY;
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const ls = lengthSymbol(len);
    lenCost[len] = (litLen[257 + ls] > 0 ? litLen[257 + ls] : PENALTY) + LEN_EXTRA[ls];
  }
  const distC = new Float64Array(30);
  for (let s = 0; s < 30; s++) distC[s] = distLen[s] > 0 ? distLen[s] : PENALTY;
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
  const insert = (k) => {
    if (k + 2 < to) {
      const h = hashAt(k);
      prev[k] = head[h];
      head[h] = k;
    }
  };
  for (let k = Math.max(0, from - 32768); k < from; k++) insert(k);
  for (let i = from; i < to; i++) {
    const rel = i - from;
    const base = cost[rel];
    if (base === Infinity) { insert(i); continue; }
    const litCost = base + litC[data[i]];
    if (litCost < cost[rel + 1]) {
      cost[rel + 1] = litCost;
      choice[rel + 1] = 0;
    }
    // Match edges.
    if (i + 2 < to) {
      const h = hashAt(i);
      let cand = head[h];
      let chain = 64;
      const limit = i > 32768 ? i - 32768 : 0;
      const maxLen = Math.min(258, to - i);
      let bestLen = 2;
      while (cand >= limit && chain-- > 0) {
        if (data[cand + bestLen] === data[i + bestLen]) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len > bestLen) {
            bestLen = len;
            const ds = distSymbol(i - cand);
            const c = base + lenCost[len] + distC[ds] + DIST_EXTRA[ds];
            if (c < cost[rel + len]) {
              cost[rel + len] = c;
              choice[rel + len] = len;
              choiceDist[rel + len] = i - cand;
            }
            if (len >= 128 || len >= maxLen) break;
          }
        }
        cand = prev[cand];
      }
    }
    insert(i);
  }
  const kinds = [];
  const vals = [];
  const dists = [];
  let rel = n;
  while (rel > 0) {
    const len = choice[rel];
    if (len === 0) {
      kinds.push(0); vals.push(data[from + rel - 1]); dists.push(0);
      rel -= 1;
    } else {
      kinds.push(1); vals.push(len); dists.push(choiceDist[rel]);
      rel -= len;
    }
  }
  kinds.reverse(); vals.reverse(); dists.reverse();
  return { kinds, vals, dists };
}

// ---- Dynamic-block writer ----
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Encode one token list as a dynamic-Huffman DEFLATE block. */
function writeBlock(bw, kinds, vals, dists, litLen, distLen, isFinal) {
  const dl = Uint8Array.from(distLen);
  let usedDist = 0;
  for (let s = 0; s < 30; s++) if (dl[s] > 0) usedDist++;
  if (usedDist === 0) { dl[0] = 1; dl[1] = 1; }
  else if (usedDist === 1) {
    for (let s = 0; s < 30; s++) if (dl[s] === 0) { dl[s] = 1; break; }
  }
  const ll = litLen;
  let hlit = 286;
  while (hlit > 257 && ll[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dl[hdist - 1] === 0) hdist--;
  const combined = new Uint8Array(hlit + hdist);
  combined.set(ll.subarray(0, hlit), 0);
  combined.set(dl.subarray(0, hdist), hlit);
  // RLE-encode the combined code lengths with the code-length alphabet.
  const clSyms = [];
  {
    let i = 0;
    while (i < combined.length) {
      const v = combined[i];
      if (v === 0) {
        let run = 0;
        while (i + run < combined.length && combined[i + run] === 0) run++;
        i += run;
        while (run >= 11) { const take = Math.min(run, 138); clSyms.push(18, take); run -= take; }
        if (run >= 3) { clSyms.push(17, run); run = 0; }
        while (run > 0) { clSyms.push(0); run--; }
      } else {
        clSyms.push(v);
        let run = 1;
        while (i + run < combined.length && combined[i + run] === v) run++;
        i += run;
        run--;
        while (run >= 3) { const take = Math.min(run, 6); clSyms.push(16, take); run -= take; }
        while (run > 0) { clSyms.push(v); run--; }
      }
    }
  }
  const clFreq = new Uint32Array(19);
  for (let k = 0; k < clSyms.length; k += clSyms[k] >= 16 ? 2 : 1) clFreq[clSyms[k]]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const litCode = canonicalCodes(ll);
  const distCode = canonicalCodes(dl);
  const clCode = canonicalCodes(clLen);
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2); // dynamic Huffman
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < clSyms.length;) {
    const s = clSyms[k];
    bw.write(clCode[s], clLen[s]);
    if (s === 16) { bw.write(clSyms[k + 1] - 3, 2); k += 2; }
    else if (s === 17) { bw.write(clSyms[k + 1] - 3, 3); k += 2; }
    else if (s === 18) { bw.write(clSyms[k + 1] - 11, 7); k += 2; }
    else k += 1;
  }
  for (let t = 0; t < kinds.length; t++) {
    if (kinds[t] === 0) {
      bw.write(litCode[vals[t]], ll[vals[t]]);
    } else {
      const len = vals[t];
      const ls = lengthSymbol(len);
      bw.write(litCode[257 + ls], ll[257 + ls]);
      if (LEN_EXTRA[ls] > 0) bw.write(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(dists[t]);
      bw.write(distCode[ds], dl[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(dists[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.write(litCode[256], ll[256]);
}

/** Adler-32 (zlib's checksum) of bytes. */
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const BLOCK_BYTES = 262144;

/**
 * Compress `data` with the custom DEFLATE encoder and return a zlib stream.
 * Token frequencies come from a lazy pass; each 256 KiB block is re-parsed
 * optimally and written with refined Huffman tables.
 */
export function deflateCustom(data) {
  const tables = makeTables(data.length);
  const lazy = tokenize(data, tables);
  // Split the lazy tokens into blocks by input byte position.
  const bounds = [0];
  let pos = 0;
  let next = BLOCK_BYTES;
  for (let t = 0; t < lazy.kinds.length; t++) {
    pos += lazy.kinds[t] === 0 ? 1 : lazy.vals[t];
    if (pos >= next && t + 1 < lazy.kinds.length) {
      bounds.push(t + 1);
      next += BLOCK_BYTES;
    }
  }
  bounds.push(lazy.kinds.length);
  const byteBounds = [0];
  for (let b = 1; b + 1 < bounds.length; b++) {
    let p = byteBounds[b - 1];
    for (let t = bounds[b - 1]; t < bounds[b]; t++) p += lazy.kinds[t] === 0 ? 1 : lazy.vals[t];
    byteBounds.push(p);
  }
  byteBounds.push(data.length);
  const bw = new BitWriter();
  for (let b = 0; b + 1 < bounds.length; b++) {
    const from = byteBounds[b];
    const to = byteBounds[b + 1];
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (let t = bounds[b]; t < bounds[b + 1]; t++) {
      if (lazy.kinds[t] === 0) litFreq[lazy.vals[t]]++;
      else {
        litFreq[257 + lengthSymbol(lazy.vals[t])]++;
        distFreq[distSymbol(lazy.dists[t])]++;
      }
    }
    litFreq[256]++;
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    const opt = parseOptimal(data, from, to, litLen, distLen, tables);
    // Refine the Huffman tables once from the optimal parse.
    const litFreq2 = new Uint32Array(286);
    const distFreq2 = new Uint32Array(30);
    for (let t = 0; t < opt.kinds.length; t++) {
      if (opt.kinds[t] === 0) litFreq2[opt.vals[t]]++;
      else {
        litFreq2[257 + lengthSymbol(opt.vals[t])]++;
        distFreq2[distSymbol(opt.dists[t])]++;
      }
    }
    litFreq2[256]++;
    const litLen2 = huffmanLengths(litFreq2, 15);
    const distLen2 = huffmanLengths(distFreq2, 15);
    writeBlock(bw, opt.kinds, opt.vals, opt.dists, litLen2, distLen2, b + 2 === bounds.length);
  }
  const raw = bw.finish();
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

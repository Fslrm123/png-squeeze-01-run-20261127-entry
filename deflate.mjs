// Optimal-parsing DEFLATE (RFC 1951), written from the specification: hash-chain match finding
// (with suffix-match reuse inside long matches), a shortest-path parse under a bit-cost model,
// Huffman code lengths rebuilt from the parse and iterated, dynamic-Huffman blocks emitted with
// a bit writer. The output is a complete zlib stream (RFC 1950 header + deflate blocks + Adler-32).
// Deterministic: fixed chain limits and iteration counts chosen by input size, never by the clock.

import { adler32 } from './png.mjs';

// Length codes 257..285: base lengths and extra-bit counts (RFC 1951 section 3.2.5).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0..29: base distances and extra-bit counts.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Order in which code-length code lengths are stored in a dynamic block header.
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const MAX_LEN = 258;
const MAX_DIST = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

// Per-length and per-distance code lookups, precomputed once.
const LEN_CODE_OF = new Uint8Array(MAX_LEN + 1);
const LEN_EXTRA_OF = new Uint8Array(MAX_LEN + 1);
const LEN_EXTRA_BITS = new Uint8Array(MAX_LEN + 1);
for (let len = 3; len <= MAX_LEN; len++) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  LEN_CODE_OF[len] = lo;
  LEN_EXTRA_OF[len] = len - LEN_BASE[lo];
  LEN_EXTRA_BITS[len] = LEN_EXTRA[lo];
}
const DIST_CODE_OF = new Uint8Array(MAX_DIST + 1);
const DIST_EXTRA_OF = new Uint16Array(MAX_DIST + 1);
const DIST_EXTRA_BITS = new Uint8Array(MAX_DIST + 1);
for (let d = 1; d <= MAX_DIST; d++) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  DIST_CODE_OF[d] = lo;
  DIST_EXTRA_OF[d] = d - DIST_BASE[lo];
  DIST_EXTRA_BITS[d] = DIST_EXTRA[lo];
}

function hash3(data, i) {
  const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return ((v * 0x9e3779b1) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

/**
 * Length-limited Huffman code lengths (max `maxBits` bits) from symbol frequencies, by the
 * package-merge algorithm with count vectors. Zero-frequency symbols get length 0; a single used
 * symbol gets a 1-bit code.
 */
export function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  const leaves = used
    .map((s) => {
      const counts = new Uint16Array(n);
      counts[s] = 1;
      return { weight: freq[s], counts };
    })
    .sort((a, b) => a.weight - b.weight);
  let level = leaves;
  for (let depth = 1; depth < maxBits; depth++) {
    const packaged = [];
    for (let i = 0; i + 1 < level.length; i += 2) {
      const a = level[i];
      const b = level[i + 1];
      const counts = new Uint16Array(n);
      for (let s = 0; s < n; s++) counts[s] = a.counts[s] + b.counts[s];
      packaged.push({ weight: a.weight + b.weight, counts });
    }
    const merged = new Array(leaves.length + packaged.length);
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < leaves.length || j < packaged.length) {
      if (j >= packaged.length || (i < leaves.length && leaves[i].weight <= packaged[j].weight)) merged[k++] = leaves[i++];
      else merged[k++] = packaged[j++];
    }
    level = merged;
  }
  const need = 2 * used.length - 2;
  for (let i = 0; i < need && i < level.length; i++) {
    const counts = level[i].counts;
    for (let s = 0; s < n; s++) if (counts[s] !== 0) lengths[s] += counts[s];
  }
  return lengths;
}

/** Canonical Huffman codes from code lengths, bit-reversed for LSB-first writing. */
function canonicalCodes(lengths) {
  const blCount = new Uint32Array(16);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) {
      let c = nextCode[lengths[i]]++;
      let rev = 0;
      for (let b = 0; b < lengths[i]; b++) {
        rev = (rev << 1) | (c & 1);
        c >>>= 1;
      }
      codes[i] = rev;
    }
  }
  return codes;
}

/** LSB-first bit writer over a growable byte buffer. */
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  finish() {
    this.align();
    return Uint8Array.from(this.bytes);
  }
}

/**
 * For every position, a good match (length 3..258, distance <= 32768) via hash chains. Positions
 * inside a found match reuse its suffix (length shrinking by one per step) instead of searching
 * again; every position is still inserted into the hash so later matches can point at it.
 */
function findMatches(data, maxChain, useSublen = true, skipAt = 3) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  // Second candidate per position: the longest match at a distance different from the best one's
  // (a shorter match at a cheaper distance can win in the parse).
  const altLen = new Uint16Array(n);
  const altDist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  let pendingLen = 0;
  let pendingDist = 0;
  for (let i = 0; i < n; i++) {
    if (useSublen && pendingLen > 0) {
      bestLen[i] = pendingLen;
      bestDist[i] = pendingDist;
      pendingLen--;
    } else if (i + 2 < n) {
      let cand = head[hash3(data, i)];
      let chain = 0;
      let bl = 0;
      let bd = 0;
      let al = 0;
      let ad = 0;
      let chainCap = maxChain;
      const maxLen = Math.min(MAX_LEN, n - i);
      while (cand !== -1 && chain < chainCap) {
        const dist = i - cand;
        if (dist > MAX_DIST) break;
        if (bl === 0 || data[cand + bl] === data[i + bl]) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len >= 3) {
            if (len > bl) {
              if (bd !== 0 && bd !== dist && bl > al) {
                al = bl;
                ad = bd;
              }
              bl = len;
              bd = dist;
              if (len >= maxLen || len >= 128) break;
              // A decent match already: spend less of the chain looking for a better one.
              if (len >= 32) chainCap = Math.min(chainCap, chain + 4);
              else if (len >= 16) chainCap = Math.min(chainCap, chain + 8);
            } else if (dist !== bd && len > al) {
              al = len;
              ad = dist;
            }
          }
        }
        cand = prev[cand];
        chain++;
      }
      if (bl >= 3) {
        bestLen[i] = bl;
        bestDist[i] = bd;
        if (al >= 3) {
          altLen[i] = al;
          altDist[i] = ad;
        }
        if (bl >= skipAt) {
          pendingLen = bl - 1;
          pendingDist = bd;
        }
      }
    }
    if (i + 2 < n) {
      const h = hash3(data, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { bestLen, bestDist, altLen, altDist };
}

// Candidate match lengths for the DP: every length up to 32, then length-code boundaries and L.
const CAND = new Uint16Array(64);
function candidateLengths(L) {
  let k = 0;
  const small = Math.min(L, 32);
  for (let l = 3; l <= small; l++) CAND[k++] = l;
  if (L > 32) {
    for (let i = 0; i < LEN_BASE.length; i++) {
      const b = LEN_BASE[i];
      if (b > 32 && b < L) CAND[k++] = b;
    }
    CAND[k++] = L;
  }
  return k;
}

/**
 * Shortest-path parse of data[start, end) under per-symbol bit costs (litCost[288], distCost[32]).
 * Returns {symbols, litFreq, distFreq}: symbols are {lit} or {len, dist} in order, end-of-block
 * excluded (its frequency is counted).
 */
function parseBlock(data, start, end, matches, litCost, distCost) {
  const { bestLen, bestDist, altLen, altDist } = matches;
  const n = end - start;
  const lenBitCost = new Float64Array(MAX_LEN + 1);
  for (let len = 3; len <= MAX_LEN; len++) lenBitCost[len] = litCost[257 + LEN_CODE_OF[len]] + LEN_EXTRA_BITS[len];
  const distBitCost = new Float64Array(MAX_DIST + 1);
  for (let d = 1; d <= MAX_DIST; d++) distBitCost[d] = distCost[DIST_CODE_OF[d]] + DIST_EXTRA_BITS[d];

  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  for (let i = n - 1; i >= 0; i--) {
    const pos = start + i;
    let best = litCost[data[pos]] + cost[i + 1];
    let bestL = 0;
    let bestD = 0;
    for (let m = 0; m < 2; m++) {
      const L = Math.min(m === 0 ? bestLen[pos] : altLen[pos], n - i);
      if (L < 3) continue;
      const d = m === 0 ? bestDist[pos] : altDist[pos];
      const dCost = distBitCost[d];
      const k = candidateLengths(L);
      for (let j = 0; j < k; j++) {
        const len = CAND[j];
        const c = lenBitCost[len] + dCost + cost[i + len];
        if (c < best) {
          best = c;
          bestL = len;
          bestD = d;
        }
      }
    }
    cost[i] = best;
    choiceLen[i] = bestL;
    choiceDist[i] = bestD;
  }
  const symbols = [];
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(32);
  let i = 0;
  while (i < n) {
    const pos = start + i;
    const l = choiceLen[i];
    if (l === 0) {
      symbols.push({ lit: data[pos] });
      litFreq[data[pos]]++;
      i++;
    } else {
      const d = choiceDist[i];
      symbols.push({ len: l, dist: d });
      litFreq[257 + LEN_CODE_OF[l]]++;
      distFreq[DIST_CODE_OF[d]]++;
      i += l;
    }
  }
  litFreq[256]++;
  return { symbols, litFreq, distFreq };
}

/** Run-length encode a code-length sequence for a dynamic header: symbols {sym, extra, nbits}. */
function rleCodeLengths(lengths) {
  const out = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    let run = 1;
    while (i + run < n && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        out.push({ sym: 18, extra: take - 11, nbits: 7 });
        left -= take;
      }
      if (left >= 3) {
        out.push({ sym: 17, extra: left - 3, nbits: 3 });
        left = 0;
      }
      while (left-- > 0) out.push({ sym: 0, extra: 0, nbits: 0 });
    } else {
      out.push({ sym: v, extra: 0, nbits: 0 });
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        out.push({ sym: 16, extra: take - 3, nbits: 2 });
        left -= take;
      }
      while (left-- > 0) out.push({ sym: v, extra: 0, nbits: 0 });
    }
    i += run;
  }
  return out;
}

/** Emit one dynamic-Huffman block into the writer (not byte-aligned afterwards). */
function emitBlock(writer, symbols, litLengths, distLengths, isFinal) {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLengths.subarray(0, hlit), 0);
  seq.set(distLengths.subarray(0, hdist), hlit);
  const rle = rleCodeLengths(seq);
  const clenFreq = new Float64Array(19);
  for (const s of rle) clenFreq[s.sym]++;
  const clenLengths = huffmanLengths(clenFreq, 7);
  const clenCodes = canonicalCodes(clenLengths);
  let hclen = 19;
  while (hclen > 4 && clenLengths[CLEN_ORDER[hclen - 1]] === 0) hclen--;

  writer.write(isFinal ? 1 : 0, 1);
  writer.write(2, 2);
  writer.write(hlit - 257, 5);
  writer.write(hdist - 1, 5);
  writer.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) writer.write(clenLengths[CLEN_ORDER[i]], 3);
  for (const s of rle) {
    writer.write(clenCodes[s.sym], clenLengths[s.sym]);
    if (s.nbits > 0) writer.write(s.extra, s.nbits);
  }
  for (const s of symbols) {
    if (s.lit !== undefined) {
      writer.write(litCodes[s.lit], litLengths[s.lit]);
    } else {
      const lc = LEN_CODE_OF[s.len];
      writer.write(litCodes[257 + lc], litLengths[257 + lc]);
      if (LEN_EXTRA_BITS[s.len] > 0) writer.write(LEN_EXTRA_OF[s.len], LEN_EXTRA_BITS[s.len]);
      const dc = DIST_CODE_OF[s.dist];
      writer.write(distCodes[dc], distLengths[dc]);
      if (DIST_EXTRA_BITS[s.dist] > 0) writer.write(DIST_EXTRA_OF[s.dist], DIST_EXTRA_BITS[s.dist]);
    }
  }
  writer.write(litCodes[256], litLengths[256]);
}

/**
 * Compress `data` into a zlib stream with an optimal parse. Blocks of `blockSize` input bytes
 * each get their own Huffman tables; costs are iterated `iterations` times per block.
 */
export function deflateOptimal(data, { maxChain = 32, iterations = 2, blockSize = 1 << 18, useSublen = true, skipAt = 3 } = {}) {
  const n = data.length;
  const writer = new BitWriter();
  if (n === 0) {
    const litLengths = new Uint8Array(288);
    litLengths[256] = 1;
    const distLengths = new Uint8Array(32);
    distLengths[0] = 1;
    emitBlock(writer, [], litLengths, distLengths, true);
  } else {
    const matches = findMatches(data, maxChain, useSublen, skipAt);
    let litCost = new Float64Array(288).fill(8);
    let distCost = new Float64Array(32).fill(8);
    for (let start = 0; start < n; start += blockSize) {
      const end = Math.min(n, start + blockSize);
      const isFinal = end === n;
      let parsed = null;
      let litLengths = null;
      let distLengths = null;
      for (let iter = 0; iter <= iterations; iter++) {
        parsed = parseBlock(data, start, end, matches, litCost, distCost);
        litLengths = huffmanLengths(parsed.litFreq, 15);
        distLengths = huffmanLengths(parsed.distFreq, 15);
        if (!distLengths.some((l) => l > 0)) distLengths[0] = 1;
        litCost = Float64Array.from(litLengths, (l) => (l === 0 ? 32 : l));
        distCost = Float64Array.from(distLengths, (l) => (l === 0 ? 32 : l));
      }
      emitBlock(writer, parsed.symbols, litLengths, distLengths, isFinal);
    }
  }
  const body = writer.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

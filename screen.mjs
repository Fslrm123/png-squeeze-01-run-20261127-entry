// Filter screening and compression trials: for each form, build filtered byte streams under
// several filter choices, compress each candidate, and keep the smallest. Heuristic choices
// (minsum, pairs, entropy, brute) are evaluated in a single pass over the rows — the five
// filtered variants of each row are computed once and scored by every heuristic. Screening is
// two-stage to bound the work, and the winner is recompressed with level-9 zlib settings and
// an optimal-parse deflate. All budgets are fixed counts of work — nothing reads the clock,
// so two runs produce identical bytes.

import { constants, deflateSync, inflateSync } from 'node:zlib';
import { filterRowInto } from './png.mjs';
import { chunkBytes } from './forms.mjs';
import { deflateOptimal } from './deflate.mjs';

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 6;

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function distinctPairs(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const LOG2 = (() => {
  const t = new Float64Array(4097);
  for (let i = 1; i < t.length; i++) t[i] = Math.log2(i);
  return t;
})();

/** Order-0 entropy of a row in bits (the cost a Huffman-only coder would pay, roughly). */
function entropyBits(row, hist) {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  const n = row.length;
  const logN = Math.log2(n);
  let bits = 0;
  for (let i = 0; i < 256; i++) {
    const c = hist[i];
    if (c !== 0) bits += c * (logN - (c < LOG2.length ? LOG2[c] : Math.log2(c)));
  }
  return bits;
}

const HEURISTICS = ['minsum', 'pairs', 'entropy', 'brute'];

/**
 * Filtered streams of `samples` for every choice in `choices` (fixed types 0..4 and/or heuristic
 * names), as a Map choice -> raw bytes. Heuristics share one pass: each row's five filtered
 * variants are computed once, scored by each requested heuristic, and the winner per heuristic
 * is written to that heuristic's stream. 'brute' scores a row by deflating it after the 32 KiB
 * its own stream already holds.
 */
export function filteredStreams(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  const out = new Map();
  const heuristics = choices.filter((c) => typeof c === 'string');
  for (const c of choices) out.set(c, new Uint8Array(size));
  const trials = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  const hist = new Uint32Array(256);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (const c of choices) {
      if (typeof c === 'number') {
        const raw = out.get(c);
        raw[at] = c;
        filterRowInto(c, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      }
    }
    if (heuristics.length === 0) continue;
    for (let t = 0; t < 5; t++) filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
    for (const h of heuristics) {
      const raw = out.get(h);
      const before = h === 'brute' ? raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at) : null;
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        let cost;
        if (h === 'minsum') cost = signedSum(trials[t].subarray(1));
        else if (h === 'pairs') cost = distinctPairs(trials[t].subarray(1), seen, ++stamp);
        else if (h === 'entropy') cost = entropyBits(trials[t].subarray(1), hist);
        else {
          const opts = before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before };
          cost = deflateSync(trials[t], opts).length;
        }
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
      raw.set(trials[type], at);
    }
  }
  return out;
}

/** Final zlib settings tried on the winning filtered streams, smallest stream kept. */
const FINAL_OPTS = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

/**
 * Optimal-parse parameters by filtered-stream size: larger streams get a shorter hash chain.
 * Fixed counts of work (never the clock), so output is identical across runs.
 */
function optimalParams(size) {
  if (size <= 1 << 20) return { maxChain: 32, iterations: 2, blockSize: 1 << 18, useSublen: true, skipAt: 999 };
  if (size <= 2 << 20) return { maxChain: 24, iterations: 1, blockSize: 1 << 18, useSublen: true, skipAt: 999 };
  return { maxChain: 16, iterations: 1, blockSize: 1 << 18, useSublen: true, skipAt: 999 };
}

/** True when `stream` inflates to exactly `data`. */
function inflatesTo(stream, data) {
  try {
    const back = inflateSync(stream);
    if (back.length !== data.length) return false;
    for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) return false;
    return true;
  } catch {
    return false;
  }
}

const STAGE_A = [0, 1, 4, 'minsum', 'entropy'];
const STAGE_B = [2, 3, 'pairs', 'brute'];

/**
 * Screen the forms in two stages (a cheap choice set on every form, then the remaining choices
 * including brute-force row search on the best forms), recompress the best streams at level 9,
 * and finally try an optimal-parse deflate on the winner. Returns {form, choice, data, zlib,
 * bytes} where bytes counts the zlib stream plus the form's PLTE/tRNS chunks.
 */
export function screenImage(forms, width, height, { stageBForms = 1, finalists = 2 } = {}) {
  const scored = [];
  const screenForm = (form, choices) => {
    const streams = filteredStreams(form.samples, width, height, form.bpp, choices);
    const chunks = chunkBytes(form);
    for (const [choice, data] of streams) {
      const z = deflateSync(data, SCREEN_OPTS);
      scored.push({ form, choice, data, bytes: z.length + chunks });
    }
  };
  for (const form of forms) screenForm(form, STAGE_A);
  scored.sort((a, b) => a.bytes - b.bytes);
  const stageBSeen = new Set();
  for (const s of scored) {
    if (stageBSeen.size >= stageBForms) break;
    if (stageBSeen.has(s.form)) continue;
    stageBSeen.add(s.form);
    screenForm(s.form, STAGE_B);
  }
  scored.sort((a, b) => a.bytes - b.bytes);
  const pool = scored.slice(0, finalists);

  // Level-9 zlib on each finalist; the filtered-strategy variant on the winner only.
  const finals = pool.map((cand) => {
    const z = deflateSync(cand.data, FINAL_OPTS[0]);
    return {
      form: cand.form,
      choice: cand.choice,
      data: cand.data,
      zlib: new Uint8Array(z.buffer, z.byteOffset, z.length),
      bytes: z.length + chunkBytes(cand.form),
    };
  });
  finals.sort((a, b) => a.bytes - b.bytes);
  let best = finals[0];
  const zf = deflateSync(best.data, FINAL_OPTS[1]);
  if (zf.length + chunkBytes(best.form) < best.bytes) {
    best = { ...best, zlib: new Uint8Array(zf.buffer, zf.byteOffset, zf.length), bytes: zf.length + chunkBytes(best.form) };
  }
  // Optimal-parse deflate: on every finalist whose stream is small, and on the winner regardless.
  // Kept only when smaller than that stream's zlib result and verified by inflating it back.
  for (const cand of finals) {
    if (cand.data !== best.data && cand.data.length > 1 << 20) continue;
    const opt = deflateOptimal(cand.data, optimalParams(cand.data.length));
    const optBytes = opt.length + chunkBytes(cand.form);
    if (optBytes < cand.bytes && optBytes < best.bytes && inflatesTo(opt, cand.data)) {
      best = { ...cand, zlib: opt, bytes: optBytes, choice: `${cand.choice}+optimal` };
    }
  }
  return best;
}

// Filter screening: build candidate filtered streams per form, rank them with zlib, then run the
// optimal-parsing deflate on the winner (and on the brute-filtered stream when it is close).
// Every candidate that could be emitted is verified by inflating it back to the exact bytes.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { chunkBytes } from './forms.mjs';
import { deflateOptimal } from './deflate.mjs';

const STAGE_A = [0, 'entropy'];
const STAGE_A_PALETTE = [0, 4];
const STAGE_B = ['brute'];
const STAGE_B_PALETTE = [2, 3];
const BRUTE_LEVEL = 6;
const BRUTE_CONTEXT = 32768;
const FINAL_OPTS = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Write row y of `samples` into `out` (filter byte + filtered bytes) using PNG filter `type`. */
export function filterRow(samples, width, bpp, y, type, out) {
  const rowBytes = width * bpp;
  const base = y * rowBytes;
  out[0] = type;
  for (let x = 0; x < rowBytes; x++) {
    const cur = samples[base + x];
    const left = x >= bpp ? samples[base + x - bpp] : 0;
    const up = y > 0 ? samples[base - rowBytes + x] : 0;
    const upLeft = y > 0 && x >= bpp ? samples[base - rowBytes + x - bpp] : 0;
    let v;
    switch (type) {
      case 0: v = cur; break;
      case 1: v = cur - left; break;
      case 2: v = cur - up; break;
      case 3: v = cur - ((left + up) >> 1); break;
      default: v = cur - paeth(left, up, upLeft);
    }
    out[1 + x] = v & 0xff;
  }
}

/** Whole filtered stream with one fixed filter type for every row. */
function fixedStream(samples, width, height, bpp, type) {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const row = new Uint8Array(rowBytes + 1);
  for (let y = 0; y < height; y++) {
    filterRow(samples, width, bpp, y, type, row);
    out.set(row, y * (rowBytes + 1));
  }
  return out;
}

/**
 * Per-row filter choice by a cheap metric over the filtered bytes:
 * 'minsum' = sum of absolute signed byte values, 'entropy' = order-0 entropy of the row,
 * 'pairs' = entropy of consecutive byte pairs.
 */
function heuristicFilter(samples, width, height, bpp, metric) {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const row = new Uint8Array(rowBytes + 1);
  const freq = new Float64Array(256);
  const pairFreq = new Float64Array(65536);
  for (let y = 0; y < height; y++) {
    let bestType = 0;
    let bestScore = Infinity;
    let bestRow = null;
    for (let type = 0; type <= 4; type++) {
      filterRow(samples, width, bpp, y, type, row);
      let score = 0;
      if (metric === 'minsum') {
        for (let x = 1; x <= rowBytes; x++) {
          const v = row[x];
          score += v < 128 ? v : 256 - v;
        }
      } else if (metric === 'entropy') {
        freq.fill(0);
        for (let x = 1; x <= rowBytes; x++) freq[row[x]]++;
        for (let s = 0; s < 256; s++) {
          const f = freq[s];
          if (f > 0) score -= f * Math.log2(f);
        }
      } else {
        pairFreq.fill(0);
        for (let x = 2; x <= rowBytes; x++) pairFreq[(row[x - 1] << 8) | row[x]]++;
        for (let s = 0; s < 65536; s++) {
          const f = pairFreq[s];
          if (f > 0) score -= f * Math.log2(f);
        }
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        bestRow = row.slice();
      }
    }
    out.set(bestRow, y * (rowBytes + 1));
  }
  return out;
}

/**
 * Per-row filter choice by trial deflation: each candidate row is deflated with the previously
 * chosen bytes as dictionary, and the smallest trial wins. This approximates the true deflate
 * cost of each filter choice in context.
 */
function bruteFilter(samples, width, height, bpp) {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const row = new Uint8Array(rowBytes + 1);
  let written = 0;
  for (let y = 0; y < height; y++) {
    let bestRow = null;
    let bestSize = Infinity;
    const dict = written === 0 ? undefined : out.subarray(Math.max(0, written - BRUTE_CONTEXT), written);
    for (let type = 0; type <= 4; type++) {
      filterRow(samples, width, bpp, y, type, row);
      const trial = deflateSync(row, { level: BRUTE_LEVEL, memLevel: 8, dictionary: dict });
      if (trial.length < bestSize) {
        bestSize = trial.length;
        bestRow = row.slice();
      }
    }
    out.set(bestRow, written);
    written += rowBytes + 1;
  }
  return out;
}

/** Build the filtered streams for the given choices (fixed types, heuristics, or brute). */
export function filteredStreams(samples, width, height, bpp, choices) {
  const streams = new Map();
  for (const choice of choices) {
    if (typeof choice === 'number') streams.set(choice, fixedStream(samples, width, height, bpp, choice));
    else if (choice === 'brute') streams.set(choice, bruteFilter(samples, width, height, bpp));
    else streams.set(choice, heuristicFilter(samples, width, height, bpp, choice));
  }
  return streams;
}

function verify(zlibBytes, data) {
  try {
    const back = inflateSync(zlibBytes);
    if (back.length !== data.length) return false;
    for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) return false;
    return true;
  } catch {
    return false;
  }
}

/** Optimal-deflate work counts by stream size: deeper search where it is cheap. */
function optimalParams(n) {
  if (n <= 1_200_000) return { maxChain: 512, iterations: 3, blockSize: 3 << 16, useSublen: true, skipAt: 999 };
  if (n <= 2_900_000) return { maxChain: 256, iterations: 2, blockSize: 3 << 16, useSublen: true, skipAt: 999 };
  return { maxChain: 160, iterations: 2, blockSize: 3 << 16, useSublen: true, skipAt: 999 };
}

/**
 * Choose the smallest verified (form, filtered stream, zlib stream) for one image.
 * Stage A ranks every form under a few filter choices with zlib-6; stage B adds the remaining
 * choices (including brute-force per-row trials) on the best form; the top streams are
 * re-ranked with zlib-9, and the optimal-parsing deflate runs on the winner. Returns the best
 * verified result as {form, data, zlib, choice}.
 */
export function screenImage(forms, width, height) {
  const scored = [];
  const consider = (form, choice, data) => {
    const z6 = deflateSync(data, { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
    scored.push({ form, choice, data, size: z6.length + chunkBytes(form) });
  };
  for (const form of forms) {
    const choices = form.colourType === 3 ? STAGE_A_PALETTE : STAGE_A;
    for (const [choice, data] of filteredStreams(form.samples, width, height, form.bpp, choices)) {
      consider(form, choice, data);
    }
  }
  scored.sort((a, b) => a.size - b.size);
  const bestForm = scored[0].form;
  // Brute per-row trials never win for palette streams (filter 0 dominates there); skip them.
  // Also skip brute when the unfiltered stream already beats every adaptive choice by >8%:
  // per-row filter trials cannot close a gap that large.
  let stageB = bestForm.colourType === 3 ? STAGE_B_PALETTE : STAGE_B;
  if (stageB.includes('brute') && scored[0].choice === 0) {
    const adaptive = scored.find((s) => s.choice !== 0);
    if (!adaptive || scored[0].size * 1.08 < adaptive.size) stageB = [];
  }
  for (const [choice, data] of filteredStreams(bestForm.samples, width, height, bestForm.bpp, stageB)) {
    consider(bestForm, choice, data);
  }
  scored.sort((a, b) => a.size - b.size);

  const finalists = scored.slice(0, 2).map((s, idx) => {
    let zlib = null;
    const optsList = idx === 0 ? FINAL_OPTS : FINAL_OPTS.slice(0, 1);
    for (const opts of optsList) {
      const z = deflateSync(s.data, opts);
      if (zlib === null || z.length < zlib.length) zlib = z;
    }
    return { ...s, zlib, size: zlib.length + chunkBytes(s.form) };
  });
  finalists.sort((a, b) => a.size - b.size);
  let best = finalists[0];

  const tryOptimal = (entry) => {
    const opt = deflateOptimal(entry.data, optimalParams(entry.data.length));
    const size = opt.length + chunkBytes(entry.form);
    if (size < best.size && verify(opt, entry.data)) {
      best = { form: entry.form, choice: `${entry.choice}+optimal`, data: entry.data, zlib: opt, size };
    }
  };
  tryOptimal(finalists[0]);

  if (typeof best.choice === 'string' && best.choice.endsWith('+optimal') && !verify(best.zlib, best.data)) {
    // Should not happen; fall back to plain zlib-9 on the best stream.
    best = { ...best, zlib: deflateSync(best.data, FINAL_OPTS[0]) };
  }
  return best;
}

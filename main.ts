// png-squeeze-01 entry: rewrite each 1280x720 screenshot as the smallest lossless PNG we can,
// within the contest's decoder rules (bit depth 8, colour types 0/2/3/4/6, chunks IHDR/PLTE/tRNS/
// IDAT/IEND, one zlib stream). For every instance: decode to RGBA, screen the lossless forms
// (palette orderings, grey, tRNS-keyed, RGB/RGBA) against fixed and per-row filter choices
// (including a brute-force row search), then write the winner with the best zlib settings found.
// Deterministic: fixed work counts, no clock, no environment reads beyond the input/output dirs.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPng, decodeToRgba } from './png.mjs';
import { formsOf } from './forms.mjs';
import { screenImage } from './screen.mjs';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const { width, height, rgba } = decodeToRgba(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  const forms = formsOf(rgba, width, height);
  const best = screenImage(forms, width, height);
  const png = buildPng(width, height, best.form.colourType, best.form.plte, best.form.trns, best.zlib);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
}

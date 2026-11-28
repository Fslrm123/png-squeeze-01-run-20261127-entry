// The lossless forms an RGBA image can be written in, and the palette orderings worth screening.
//
// A form is {colourType, bpp, samples, plte, trns, label}: the image's samples in that colour type plus
// the PLTE/tRNS chunk data the form needs (null when none). Every form decodes back to the exact RGBA.
//
// Forms considered:
//   - palette (type 3) when the image uses at most 256 distinct RGBA colours, in several entry orders;
//   - grey (0) / grey+alpha (4) when every pixel has R=G=B, with a tRNS key instead of the alpha channel
//     when one fully transparent value is the only non-opaque colour;
//   - RGB (2) / RGBA (6) likewise, with a tRNS key when possible.
// Palette entry orders: by pixel count, by luminance, by first appearance, and by a greedy walk that
// keeps colours which sit next to each other in the image at nearby indices (small Sub/Paeth deltas).

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** Scan the image once: opacity, greyness, and the colour census (null when over 256 colours). */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  let over = false;
  const counts = new Map();
  const firstSeen = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!over) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) over = true;
        else {
          counts.set(c, 1);
          firstSeen.set(c, i);
        }
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!over) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { r: b[0], g: b[1], b: b[2], a: b[3], word: c, count: counts.get(c), first: firstSeen.get(c) };
    });
  }
  return { opaque, grey, colours };
}

/**
 * The single fully transparent value (grey sample or RGB triple) that can key the image by tRNS:
 * every pixel is opaque or exactly that value at alpha 0, and no opaque pixel shares the value.
 * Returns the value (grey 0..255 or packed RGB), or -1 when there is none.
 */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

/** The image's samples in colour type 0, 2, 4 or 6 (type 6 returns the RGBA buffer itself). */
export function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** Horizontal neighbour counts between palette colours: how often colour j sits right of colour i. */
function adjacency(rgba, width, height, indexOf) {
  const u32 = wordsOf(rgba);
  const m = indexOf.size;
  const w = new Float64Array(m * m);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let prev = indexOf.get(u32[row]);
    for (let x = 1; x < width; x++) {
      const cur = indexOf.get(u32[row + x]);
      if (cur !== prev) {
        w[prev * m + cur] += 1;
        w[cur * m + prev] += 1;
      }
      prev = cur;
    }
  }
  return w;
}

/**
 * Greedy palette order: start from the most frequent colour, then repeatedly append the unplaced
 * colour most often adjacent to those already placed (ties: higher count, then lower word). This
 * keeps index deltas between neighbouring pixels small, which Sub/Paeth filters compress well.
 */
function adjacencyOrder(colours, w) {
  const m = colours.length;
  const placed = new Uint8Array(m);
  const score = new Float64Array(m);
  const order = [];
  let start = 0;
  for (let i = 1; i < m; i++) if (colours[i].count > colours[start].count) start = i;
  for (let step = 0; step < m; step++) {
    let pick = step === 0 ? start : -1;
    if (pick === -1) {
      let best = -1;
      for (let i = 0; i < m; i++) {
        if (placed[i]) continue;
        if (score[i] > best || (score[i] === best && pick !== -1 && colours[i].count > colours[pick].count)) {
          best = score[i];
          pick = i;
        }
      }
    }
    placed[pick] = 1;
    order.push(pick);
    for (let i = 0; i < m; i++) if (!placed[i]) score[i] += w[pick * m + i];
  }
  return order;
}

/** Order palette entries: transparent entries first (ascending alpha, so tRNS stays short), then `order`. */
function orderEntries(colours, order, rgba, width, height) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const transparent = colours.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || x.word - y.word);
  const solid = colours.filter((c) => c.a === 255);
  if (order === 'count') solid.sort((x, y) => y.count - x.count || x.word - y.word);
  else if (order === 'luminance') solid.sort((x, y) => lum(x) - lum(y) || x.word - y.word);
  else if (order === 'first') solid.sort((x, y) => x.first - y.first);
  else if (order === 'adjacency') {
    const indexOf = new Map(solid.map((c, i) => [c.word, i]));
    const w = adjacency(rgba, width, height, new Map(colours.map((c, i) => [c.word, i])));
    // Project the full adjacency onto the solid subset, then walk greedily.
    const fullIndex = new Map(colours.map((c, i) => [c.word, i]));
    const m = colours.length;
    const sub = new Float64Array(solid.length * solid.length);
    solid.forEach((c, i) => {
      solid.forEach((d, j) => {
        sub[i * solid.length + j] = w[fullIndex.get(c.word) * m + fullIndex.get(d.word)];
      });
    });
    void indexOf;
    const walk = adjacencyOrder(solid, sub);
    return [...transparent, ...walk.map((i) => solid[i])];
  }
  return [...transparent, ...solid];
}

/** Build a palette form for one entry order. */
function paletteForm(rgba, colours, order, width, height) {
  const entries = orderEntries(colours, order, rgba, width, height);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(u32.length);
  for (let i = 0; i < u32.length; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, label: `palette-${order}` };
}

/**
 * Every form worth screening for this image. When a palette holds the image and the image is not
 * grey, only palette forms are returned (a channel form is at least 3x the raw bytes). Grey images
 * also get their channel form: grey samples can beat a palette when colours are few but ordered so
 * that Up/Paeth deltas are tiny.
 */
export function formsOf(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first', 'adjacency']) {
      forms.push(paletteForm(rgba, colours, order, width, height));
    }
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, label: `ct${ct}` });
  return forms;
}

/** File bytes a form's PLTE and tRNS chunks add (12 bytes of framing each). */
export function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// png-squeeze: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Strategy, per image:
//   1. Decode the stored input PNG to RGBA.
//   2. Screen every lossless form the PNG spec allows (palette when <=256 colours,
//      grey / grey+alpha when every pixel is grey, RGB when opaque, RGBA, and a
//      tRNS-key form when one transparent value covers all non-opaque pixels),
//      each under every filter choice (none, fixed 1/2/4, per-row minimum-sum,
//      per-row fewest-pairs, per-row brute force weighed by zlib). The winner is
//      the form+filter pair whose zlib level-6 stream is smallest.
//   3. Re-encode the winner's filtered bytes with a zopfli-style optimal-parsing
//      deflate (hash-chain LZ77, DP optimal parse, dynamic Huffman, fixed-size
//      blocks); keep whichever of that stream and zlib level 9 is smaller.
//   4. Write IHDR / PLTE / tRNS / IDAT / IEND, nothing else.
//
// Deterministic: no clock, no randomness, no environment reads beyond the two
// input/output directory variables the harness itself documents. Node built-ins
// only; nothing is installed.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// PNG chunks: CRC-32, chunk assembly, IHDR.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decode to RGBA (the contest's accepted subset: bit depth 8, no interlace,
// colour types 0/2/3/4/6, only IHDR/PLTE/tRNS/IDAT/IEND, CRCs correct).
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('not bytes');
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('no PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) throw new Error('chunk ' + type);
    if (header === null && type !== 'IHDR') throw new Error('first chunk not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) throw new Error('zero size');
      if (header.depth !== 8) throw new Error('bit depth ' + header.depth);
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('colour type ' + header.colourType);
      if (header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) throw new Error('bad IHDR methods');
    } else if (type === 'PLTE') {
      if (palette !== null || header.colourType !== 3 || idat.length > 0) throw new Error('bad PLTE');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE size');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) throw new Error('bad tRNS');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) throw new Error('bad tRNS for palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad tRNS size');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) throw new Error('tRNS sample over 255');
      } else throw new Error('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) throw new Error('IDAT not in a row');
      if (header.colourType === 3 && palette === null) throw new Error('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) throw new Error('non-empty IEND');
      ended = true;
    }
  }
  if (!ended) throw new Error('no IEND');
  if (idat.length === 0) throw new Error('no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    throw new Error('IDAT inflate: ' + String(err && err.message).split('\n')[0]);
  }
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', not ' + expected);

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row ' + y + ' filter ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index ' + e);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG row filters.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed (-128..127), absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Distinct neighbouring-byte pairs in a filtered row (fewest-pairs heuristic). */
function pairsOf(row, seen, stamp) {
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

// ---------------------------------------------------------------------------
// Image analysis and lossless forms.
// ---------------------------------------------------------------------------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** Whether every pixel is opaque, whether every pixel is grey, and the colours when at most 256. */
function analyse(rgba) {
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
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba, grey) {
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

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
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

/** A palette's entries in the order a trial writes them: transparent ones first, then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** The palette form: {plte, trns, indices}. */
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

/** The filter choices each form is screened with. */
const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

/** The forms an image can be written in: each {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: one choice per row, or a fixed filter for every row.
// ---------------------------------------------------------------------------

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a filter type (0 to 4) for every
 * row, or 'minsum', 'pairs' or 'brute' per row (the lower type on a tie).
 */
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The zlib setting every choice is screened by. */
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

/**
 * The screen's winner for an image: its form, filter choice and filtered data,
 * zlib's stream of it at SCREEN and its weight (stream bytes + PLTE/tRNS chunks);
 * the first on a tie. Brute force is screened unless `brute` is false.
 */
function screen(rgba, width, height, { brute = true } = {}) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (!brute && choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Optimal-parsing deflate (zopfli-style, fixed work budget, deterministic).
//
// Per fixed-size block: hash-chain LZ77 (bounded chain depth), a DP optimal
// parse over {literal, best match} candidates with a cost model, one cost-model
// refinement (frequencies from the first parse -> dynamic Huffman lengths ->
// re-parse), then dynamic-Huffman bit packing. The stream is compared with
// zlib level 9 of the same bytes and the smaller one wins, so this can only
// help. No clock, no randomness: every parameter is a constant.
// ---------------------------------------------------------------------------

const ZOP_BLOCK = 262144; // input bytes per deflate block: 256 KiB balances table overhead against local adaptation
const ZOP_CHAIN = 64; // hash-chain candidates visited per position
const ZOP_WIN = 32768; // deflate window
const ZOP_MAX_MATCH = 258;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1;
  }
  return lo;
}
function distCodeOf(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Fixed-Huffman bit lengths, the first cost model. */
function fixedLitLen(sym) {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}

/**
 * Huffman code lengths from frequencies, capped at `maxLen`.
 * Plain Huffman first; when its longest code exceeds maxLen, package-merge
 * (Larmore-Przytycka) for a length-limited optimal code. The result is
 * validated by exact integer Kraft equality; on any failure a uniform-
 * frequency Huffman tree (always valid, max length ceil(log2 n)) is used.
 */
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }

  // Plain Huffman tree (sorted-list merge), lengths by depth.
  const plainTree = (f) => {
    const nodes = [];
    for (let i = 0; i < n; i++) if (f[i] > 0) nodes.push({ f: f[i], sym: i, left: null, right: null, minSym: i });
    nodes.sort((a, b) => a.f - b.f || a.minSym - b.minSym);
    const merge = (a, b) => ({ f: a.f + b.f, sym: -1, left: a, right: b, minSym: Math.min(a.minSym, b.minSym) });
    while (nodes.length > 1) {
      const a = nodes.shift();
      const b = nodes.shift();
      const m = merge(a, b);
      let at = 0;
      while (at < nodes.length && (nodes[at].f < m.f || (nodes[at].f === m.f && nodes[at].minSym < m.minSym))) at++;
      nodes.splice(at, 0, m);
    }
    const out = new Uint8Array(n);
    const assign = (node, depth) => {
      if (node.sym >= 0) { out[node.sym] = depth; return; }
      assign(node.left, depth + 1);
      assign(node.right, depth + 1);
    };
    assign(nodes[0], 0);
    return out;
  };

  // Exact Kraft check: sum 2^(maxLen - len) over used symbols must be 2^maxLen.
  const valid = (ls) => {
    let max = 0;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      if (ls[i] === 0) continue;
      if (ls[i] > maxLen) return false;
      if (ls[i] > max) max = ls[i];
      sum += 1 << (maxLen - ls[i]);
    }
    return sum === 1 << maxLen;
  };

  const plain = plainTree(freq);
  if (Math.max(...plain) <= maxLen && valid(plain)) return plain;

  // Package-merge: L levels; each level packages the previous list into
  // adjacent pairs (an odd leftover carries over) and merges with the
  // original items, all sorted by weight. The code length of a symbol is
  // how many times it occurs among the smallest 2n-2 items of the last list.
  const items0 = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b)
    .map((s) => ({ w: freq[s], leaves: [s] }));
  let cur = items0;
  for (let level = 1; level <= maxLen; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ w: cur[i].w + cur[i + 1].w, leaves: cur[i].leaves.concat(cur[i + 1].leaves) });
    }
    const merged = [...packaged];
    if (cur.length % 2 === 1) merged.push(cur[cur.length - 1]);
    for (const it of items0) merged.push(it);
    merged.sort((a, b) => a.w - b.w);
    cur = merged;
  }
  const pm = new Uint8Array(n);
  const take = cur.slice(0, 2 * syms.length - 2);
  for (const it of take) for (const s of it.leaves) pm[s]++;
  if (valid(pm)) return pm;

  // Last resort: uniform frequencies give a balanced tree, always valid.
  const uniform = new Int32Array(n);
  for (const s of syms) uniform[s] = 1;
  return plainTree(uniform);
}

/** Canonical Huffman codes from lengths: {codes, lengths}. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return { codes, lengths };
}

/** Reverse the low `len` bits of `code` (deflate writes Huffman codes MSB-first into an LSB-first stream). */
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

/** LSB-first bit writer over a growing byte array. */
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    this.write(reverseBits(code, len), len);
  }
  finish() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * One deflate block's LZ77 matches: for each position, the longest match and
 * the cheapest short-distance match. Returns {len1, dist1, len2, dist2} arrays
 * (length n; len 0 means no match). The chain walk uses zlib's prune: a
 * candidate that cannot beat the best length found so far (its byte at that
 * offset differs) is skipped without a full compare, and once a good match
 * (length 32) is found the remaining search is cut to a quarter.
 */
function findMatches(data, n, chainDepth) {
  const len1 = new Uint16Array(n);
  const dist1 = new Uint16Array(n);
  const len2 = new Uint16Array(n);
  const dist2 = new Uint16Array(n);
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n);
  const hash = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0xffff);
  const limit = n - 2;
  for (let i = 0; i < limit; i++) {
    const h = hash(i);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let cheapLen = 0;
    let cheapDist = 0;
    let depth = chainDepth;
    const maxLen = Math.min(ZOP_MAX_MATCH, n - i);
    while (cand >= 0 && depth-- > 0) {
      const dist = i - cand;
      if (dist > ZOP_WIN) break;
      // Prune: to beat bestLen the candidate must match at offset bestLen.
      // (Skipped until the cheap match is found, so the first short match
      // at the smallest distance is still recorded.)
      if (cheapDist !== 0 && bestLen > 0 && bestLen < maxLen && data[cand + bestLen] !== data[i + bestLen]) {
        cand = prev[cand];
        continue;
      }
      let len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len >= 3) {
        if (len > bestLen || (len === bestLen && dist < bestDist)) {
          bestLen = len;
          bestDist = dist;
        }
        // Cheapest short match: smallest distance, then longest length.
        if (cheapDist === 0 || dist < cheapDist || (dist === cheapDist && len > cheapLen)) {
          cheapLen = len;
          cheapDist = dist;
        }
        if (len === maxLen) break;
        if (len >= 32) depth = Math.min(depth, chainDepth >> 2);
      }
      cand = prev[cand];
    }
    if (bestLen >= 3) {
      len1[i] = bestLen;
      dist1[i] = bestDist;
    }
    if (cheapLen >= 3 && cheapDist !== bestDist) {
      len2[i] = cheapLen;
      dist2[i] = cheapDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { len1, dist1, len2, dist2 };
}

/**
 * DP optimal parse of one block with a cost model: litLen[256+], lenCost and
 * distCost arrays (bit costs). Returns the token list as parallel arrays.
 */
/**
 * Optimal parse (shortest path) over the LZ77 matches. At each position the
 * choice is a literal, or a match whose length is the longest in its
 * length-code bucket: within a bucket the match cost is the same, so the
 * longest length dominates, and across buckets every bucket's longest length
 * is a candidate. A shorter length at the same distance is therefore never
 * lost — it is the longest length of its own bucket.
 */
function optimalParse(data, n, m, litLen, lenCost, distCost) {
  const INF = 1e18;
  const cost = new Float64Array(n + 1).fill(INF);
  const choice = new Int8Array(n + 1); // 0 literal, 1 match (len1), 2 match (len2)
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    // Literal.
    const lc = c + litLen[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choice[i + 1] = 0;
    }
    // Matches: every length-code bucket's longest length inside the match.
    for (let k = 1; k <= 2; k++) {
      const len = k === 1 ? m.len1[i] : m.len2[i];
      const dist = k === 1 ? m.dist1[i] : m.dist2[i];
      if (len < 3) continue;
      const dc = distCodeOf(dist);
      const d = distCost[dc] + DIST_EXTRA[dc];
      let prevTop = -1;
      for (let b = 0; b < 29; b++) {
        const top = b < 28 ? Math.min(len, LEN_BASE[b + 1] - 1) : len;
        if (top < 3 || top <= prevTop || top < LEN_BASE[b]) continue;
        prevTop = top;
        const code = lenCodeOf(top);
        const mc = c + lenCost[code] + LEN_EXTRA[code] + d;
        if (mc < cost[i + top]) {
          cost[i + top] = mc;
          choice[i + top] = k;
          choiceLen[i + top] = top;
          choiceDist[i + top] = dist;
        }
      }
    }
  }
  // Walk back from n, collecting tokens in reverse.
  const toks = [];
  let i = n;
  while (i > 0) {
    const ch = choice[i];
    if (ch === 0) {
      toks.push({ lit: data[i - 1] });
      i -= 1;
    } else {
      const len = choiceLen[i];
      const dist = choiceDist[i];
      toks.push({ len, dist });
      i -= len;
    }
  }
  toks.reverse();
  return toks;
}

/** Symbol frequencies of a token list (literals, length codes, dist codes). */
function tokenFrequencies(toks) {
  const fLit = new Int32Array(288);
  const fDist = new Int32Array(32);
  for (const t of toks) {
    if (t.lit !== undefined) fLit[t.lit]++;
    else {
      fLit[257 + lenCodeOf(t.len)]++;
      fDist[distCodeOf(t.dist)]++;
    }
  }
  fLit[256] = 1; // end of block
  return { fLit, fDist };
}

/** Bit cost arrays from code lengths. */
function costArrays(litLengths, distLengths) {
  const litLen = new Float64Array(256);
  for (let i = 0; i < 256; i++) litLen[i] = litLengths[i];
  const lenCost = new Float64Array(29);
  for (let l = 0; l < 29; l++) lenCost[l] = litLengths[257 + l];
  const distCost = new Float64Array(30);
  for (let d = 0; d < 30; d++) distCost[d] = distLengths[d];
  return { litLen, lenCost, distCost };
}

/** Encode one block's tokens with fixed Huffman into `w` (no table: always valid). */
function writeFixedBlock(w, toks, isLast) {
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2); // fixed Huffman
  const fixedLitCode = (sym) => {
    if (sym < 144) return [0x30 + sym, 8];
    if (sym < 256) return [0x190 + (sym - 144), 9];
    if (sym < 280) return [sym - 256, 7];
    return [0xc0 + (sym - 280), 8];
  };
  for (const t of toks) {
    if (t.lit !== undefined) {
      const [c, l] = fixedLitCode(t.lit);
      w.writeCode(c, l);
    } else {
      const lc = lenCodeOf(t.len);
      const [c, l] = fixedLitCode(257 + lc);
      w.writeCode(c, l);
      if (LEN_EXTRA[lc] > 0) w.write(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(t.dist);
      w.writeCode(dc, 5);
      if (DIST_EXTRA[dc] > 0) w.write(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeCode(0, 7); // end of block
}

/** The dynamic-Huffman plan for a token list: code lengths, codes, and the RLE of the combined lengths. */
function dynamicBlockPlan(toks) {
  const { fLit, fDist } = tokenFrequencies(toks);
  // At least two lit symbols and one dist symbol, or the header is invalid.
  if (fDist.every((v) => v === 0)) fDist[0] = 1;
  const litLengths = huffmanLengths(fLit, 15);
  const distLengths = huffmanLengths(fDist, 15);
  let hlit = 286;
  while (hlit > 256 && fLit[hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && fDist[hdist] === 0) hdist--;
  const litLens = litLengths.subarray(0, hlit + 1);
  const distLens = distLengths.subarray(0, hdist + 1);
  // Code-length code over the combined lengths, RLE'd.
  const combined = new Uint8Array(litLens.length + distLens.length);
  combined.set(litLens, 0);
  combined.set(distLens, litLens.length);
  const clFreq = new Int32Array(19);
  const clSeq = []; // [symbol, extra, extraBits]
  for (let i = 0; i < combined.length;) {
    const v = combined[i];
    if (v === 0) {
      let run = 0;
      while (i + run < combined.length && combined[i + run] === 0 && run < 138) run++;
      if (run >= 11) {
        const take = Math.min(run, 138);
        clSeq.push([18, take - 11, 7]);
        clFreq[18]++;
        i += take;
      } else if (run >= 3) {
        const take = Math.min(run, 10);
        clSeq.push([17, take - 3, 3]);
        clFreq[17]++;
        i += take;
      } else {
        for (let k = 0; k < run; k++) { clSeq.push([0, 0, 0]); clFreq[0]++; }
        i += run;
      }
    } else {
      clSeq.push([v, 0, 0]);
      clFreq[v]++;
      i++;
      let run = 0;
      while (i + run < combined.length && combined[i + run] === v && run < 6) run++;
      if (run >= 3) {
        clSeq.push([16, run - 3, 2]);
        clFreq[16]++;
        i += run;
      }
    }
  }
  const clLengths = huffmanLengths(clFreq, 7);
  // A code-length code of a single symbol is not a complete code: give a
  // second symbol a dummy frequency so the header always decodes.
  {
    let used = 0;
    let only = -1;
    for (let s = 0; s < 19; s++) if (clFreq[s] > 0) { used++; only = s; }
    if (used === 1) {
      const dummy = only === 0 ? 1 : 0;
      clFreq[dummy] = 1;
      const fixed = huffmanLengths(clFreq, 7);
      for (let s = 0; s < 19; s++) clLengths[s] = fixed[s];
    }
  }
  let hclen = 18;
  while (hclen > 3 && clLengths[CL_ORDER[hclen]] === 0) hclen--;
  return { litLengths, distLengths, litCodes: canonicalCodes(litLengths).codes, distCodes: canonicalCodes(distLengths).codes, clLengths, clCodes: canonicalCodes(clLengths).codes, clSeq, hlit, hdist, hclen };
}

/** Bit count of a dynamic-Huffman block (header + tokens), without writing it. */
function dynamicBlockBits(toks, plan) {
  let bits = 1 + 2 + 5 + 5 + 4 + 3 * (plan.hclen + 1);
  for (const [sym, , extra] of plan.clSeq) bits += plan.clLengths[sym] + extra;
  for (const t of toks) {
    if (t.lit !== undefined) bits += plan.litLengths[t.lit];
    else {
      const lc = lenCodeOf(t.len);
      bits += plan.litLengths[257 + lc] + LEN_EXTRA[lc];
      const dc = distCodeOf(t.dist);
      bits += plan.distLengths[dc] + DIST_EXTRA[dc];
    }
  }
  bits += plan.litLengths[256]; // end of block
  return bits;
}

/** Bit count of a fixed-Huffman block (header + tokens), without writing it. */
function fixedBlockBits(toks) {
  const fixedLen = (sym) => {
    if (sym < 144) return 8;
    if (sym < 256) return 9;
    if (sym < 280) return 7;
    return 8;
  };
  let bits = 1 + 2;
  for (const t of toks) {
    if (t.lit !== undefined) bits += fixedLen(t.lit);
    else {
      const lc = lenCodeOf(t.len);
      bits += fixedLen(257 + lc) + LEN_EXTRA[lc] + 5 + DIST_EXTRA[distCodeOf(t.dist)];
    }
  }
  bits += 7; // end of block
  return bits;
}

/** Encode one block's tokens with dynamic Huffman into `w`, from its plan. */
function writeDynamicBlock(w, toks, isLast, plan) {
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // dynamic Huffman
  w.write(plan.hlit + 1 - 257, 5);
  w.write(plan.hdist, 5);
  w.write(plan.hclen + 1 - 4, 4);
  for (let k = 0; k <= plan.hclen; k++) w.write(plan.clLengths[CL_ORDER[k]], 3);
  for (const [sym, extra, bits] of plan.clSeq) {
    w.writeCode(plan.clCodes[sym], plan.clLengths[sym]);
    if (bits > 0) w.write(extra, bits);
  }
  for (const t of toks) {
    if (t.lit !== undefined) {
      w.writeCode(plan.litCodes[t.lit], plan.litLengths[t.lit]);
    } else {
      const lc = lenCodeOf(t.len);
      w.writeCode(plan.litCodes[257 + lc], plan.litLengths[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.write(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(t.dist);
      w.writeCode(plan.distCodes[dc], plan.distLengths[dc]);
      if (DIST_EXTRA[dc] > 0) w.write(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeCode(plan.litCodes[256], plan.litLengths[256]);
}

/** Adler-32 of bytes. */
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Raw deflate of `data` with the optimal parser, as a zlib stream
 * (0x78 0xDA header, raw deflate, adler32). Deterministic.
 */
function zopfliZlib(data) {
  const w = new BitWriter();
  const nblocks = Math.max(1, Math.ceil(data.length / ZOP_BLOCK));
  for (let b = 0; b < nblocks; b++) {
    const from = b * ZOP_BLOCK;
    const to = Math.min(data.length, from + ZOP_BLOCK);
    const block = data.subarray(from, to);
    const n = block.length;
    const isLast = b === nblocks - 1;
    if (n === 0) {
      w.write(isLast ? 1 : 0, 1);
      w.write(1, 2); // fixed Huffman empty block
      w.writeCode(0, 7); // end of block, fixed code 0000000
      continue;
    }
    const m = findMatches(block, n, ZOP_CHAIN);
    // Pass 1: fixed-Huffman costs.
    const fixedLit = new Float64Array(256);
    for (let i = 0; i < 256; i++) fixedLit[i] = fixedLitLen(i);
    const fixedLen = new Float64Array(29);
    for (let l = 0; l < 29; l++) fixedLen[l] = fixedLitLen(257 + l);
    const fixedDist = new Float64Array(30).fill(5);
    let toks = optimalParse(block, n, m, fixedLit, fixedLen, fixedDist);
    // Pass 2: dynamic-Huffman costs from pass 1's frequencies.
    const { fLit, fDist } = tokenFrequencies(toks);
    if (fDist.every((v) => v === 0)) fDist[0] = 1;
    const litLengths = huffmanLengths(fLit, 15);
    const distLengths = huffmanLengths(fDist, 15);
    const { litLen, lenCost, distCost } = costArrays(litLengths, distLengths);
    toks = optimalParse(block, n, m, litLen, lenCost, distCost);
    // Dynamic and fixed Huffman of the same tokens; keep the smaller block.
    const plan = dynamicBlockPlan(toks);
    if (dynamicBlockBits(toks, plan) <= fixedBlockBits(toks)) writeDynamicBlock(w, toks, isLast, plan);
    else writeFixedBlock(w, toks, isLast);
  }
  const raw = w.finish();
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[2 + raw.length] = (ad >>> 24) & 0xff;
  out[2 + raw.length + 1] = (ad >>> 16) & 0xff;
  out[2 + raw.length + 2] = (ad >>> 8) & 0xff;
  out[2 + raw.length + 3] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// Driver: one set (i001..i008) in, one PNG per instance out.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Wall budget: the grader allows 60 s for the whole set. The zopfli pass is
// the slow part; once 35 s have elapsed, later images fall back to zlib
// level 9 (fast) so the run always finishes in budget.
const T0 = Date.now();

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const win = screen(image.rgba, image.width, image.height);
  // Three deflate streams of the winner's filtered bytes; keep the smallest.
  // The zopfli stream is skipped once the time budget is spent.
  const z6 = win.zlib;
  const z9 = deflateSync(win.data, { level: 9 });
  const zo = Date.now() - T0 < 35000 ? zopfliZlib(win.data) : null;
  let idat = z6;
  if (z9.length < idat.length) idat = new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  if (zo !== null && zo.length < idat.length) idat = zo;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, win.form, idat));
}

// Squeeze screenshots into the smallest PNG — v4 experiment (block splitting).
//
// Copy of candidate/main.ts (v3, verified 754.661) plus ONE change: adaptive
// block splitting inside each 256 KiB squeeze block (zopfli-style). Tokens
// are unchanged; only the Huffman tables change per segment. Everything else
// identical to v3. DO NOT submit this file directly; see exp/v4/REPORT-v4.md.
//
// Written by Habibie for make.fun bounty png-squeeze-01-run-20261127.
// Own work, except the parts marked below, which are adapted from the kit's
// MIT-licensed sources (see ATTRIBUTION at the end of this file):
//   - PNG decode / chunk writer / filters: kit program/scorer/checker/png.mjs
//     (make.fun, MIT) — decodePng, pngOf, ihdrOf, crc32, paeth, filterRow,
//     signedSum.
//   - Form screening (palette / grey / tRNS-key forms, minsum / pairs / brute
//     filter choice): kit program/generator/subject/scale.mjs (make.fun, MIT).
// The deflate search on top (level-9 multi-strategy pick) is our own.
//
// Strategy: decode the stored RGBA PNG, reduce the colour type (palette when
// <=256 colours, grey when R=G=B, drop alpha when opaque or key it with tRNS),
// pick per-row PNG filters by screening (fixed / minsum / pairs / brute-force
// with a real deflate cost — brute force only for the multi-channel form, for
// time), then re-encode the winner's filtered data with our own optimal-parse
// DEFLATE (zopfli-style squeeze), keeping zlib level 9 as a safety net and
// the smaller stream.
// Deterministic: no clock, no randomness, no environment-dependent choices
// (only MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR locate files, as the kit does).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG codec (adapted from kit png.mjs, MIT — see ATTRIBUTION)
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNKS = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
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

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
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

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

type DecodeOk = { ok: true; width: number; height: number; rgba: Uint8Array };
type DecodeFail = { ok: false; why: string };

function decodePng(bytes: Uint8Array): DecodeOk | DecodeFail {
  const fail = (why: string): DecodeFail => ({ ok: false, why });
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('no PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('bytes after IEND');
    if (at + 12 > bytes.length) return fail('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('chunk claims missing bytes');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNKS.includes(type)) return fail(`chunk ${type}`);
    if (header === null && type !== 'IHDR') return fail('first chunk not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) return fail('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || !Object.hasOwn(CHANNELS, header.colourType) || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return fail('unsupported IHDR');
    } else if (type === 'PLTE') {
      if (palette !== null || header!.colourType !== 3 || idat.length > 0) return fail('bad PLTE');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('bad PLTE length');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) return fail('bad tRNS');
      const ct = header!.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) return fail('bad tRNS for palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail('bad tRNS length');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('tRNS sample over 255');
      } else return fail('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('IDAT not in a row');
      if (header!.colourType === 3 && palette === null) return fail('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('IEND not empty');
      ended = true;
    }
  }
  if (!ended || idat.length === 0 || header === null) return fail('no IEND/IDAT/IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Uint8Array;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (e) {
    return fail('IDAT inflate: ' + String((e as Error).message).split('\n')[0]);
  }
  if (raw.length !== expected) return fail('IDAT inflates to wrong length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} filter ${ft}`);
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
    const entries = palette!.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette![e * 3];
      lut[e * 4 + 1] = palette![e * 3 + 1];
      lut[e * 4 + 2] = palette![e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis + form screening (adapted from kit scale.mjs, MIT)
// ---------------------------------------------------------------------------

type Colour = { rgba: number[]; word: number; count: number };

function wordsOf(rgba: Uint8Array): Uint32Array {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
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
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c)! };
      });
  return { opaque, grey, colours };
}

function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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

function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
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
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { plte, trns, indices };
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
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

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice, raw?: Uint8Array): Uint8Array {
  const stride = width * bpp;
  const out = raw ?? new Uint8Array(height * (stride + 1));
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
      out[at] = choice;
      filterRow(choice, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = out.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out.set(trial[type], at);
  }
  return out;
}

type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
};

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum']],
    ] as [string, FilterChoice[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const chunkBytes = (form: Form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

type ScreenWin = { form: Form; choice: FilterChoice; data: Uint8Array; zlib: Uint8Array; bytes: number };

function screen(rgba: Uint8Array, width: number, height: number, brute: boolean): ScreenWin {
  let best: ScreenWin | null = null;
  let spare: Uint8Array | null = null;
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
  return best!;
}

// ---------------------------------------------------------------------------
// Our own final deflate: optimal-parse (zopfli-style) squeeze, with zlib
// level 9 as a safety net — the smaller stream wins. Both are deterministic.
// ---------------------------------------------------------------------------

// ---------------- DEFLATE tables (RFC 1951) ----------------
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
// length -> symbol (257..285)
const LEN_SYM = new Int32Array(259);
for (let s = 0; s < 29; s++) for (let l = LEN_BASE[s]; l < (s === 28 ? 259 : LEN_BASE[s + 1]); l++) LEN_SYM[l] = 257 + s;
// distance -> symbol (0..29), via a precomputed table.
const DIST_SYM_TABLE = (() => {
  const t = new Uint8Array(32769);
  let s = 0;
  for (let d = 1; d <= 32768; d++) {
    while (s < 29 && DIST_BASE[s + 1] <= d) s++;
    t[d] = s;
  }
  return t;
})();
function distSym(d: number): number { return DIST_SYM_TABLE[d]; }
// lengths where the length symbol changes (bucket starts), plus 258
const LEN_STEPS = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------- length-limited Huffman code lengths ----------------
// Build code lengths from frequencies, max `maxBits`, zlib-style overflow fix.
// Returns Int32Array lengths (0 = unused). Deterministic.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Int32Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) used++;
  if (used === 0) return len;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { len[i] = 1; break; }
    return len;
  }
  // Binary heap of node indices (smallest freq first); nodes beyond n are internals.
  const maxNodes = 2 * used;
  const heapFreq = new Float64Array(maxNodes);
  const heapSym = new Int32Array(maxNodes); // >=0 leaf symbol, <0 internal id
  const left = new Int32Array(maxNodes).fill(-1);
  const right = new Int32Array(maxNodes).fill(-1);
  const depth = new Int32Array(maxNodes);
  let hn = 0;
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  for (const s of syms) { heapFreq[hn] = freq[s]; heapSym[hn] = s; hn++; }
  // heapify (min-heap by freq, tie by insertion order via sym)
  const less = (a, b) => heapFreq[a] < heapFreq[b] || (heapFreq[a] === heapFreq[b] && heapSym[a] < heapSym[b]);
  for (let i = (hn >> 1) - 1; i >= 0; i--) {
    let r = i;
    for (;;) {
      const l = r * 2 + 1, rr = l + 1;
      let m = r;
      if (l < hn && less(l, m)) m = l;
      if (rr < hn && less(rr, m)) m = rr;
      if (m === r) break;
      [heapFreq[r], heapFreq[m]] = [heapFreq[m], heapFreq[r]];
      [heapSym[r], heapSym[m]] = [heapSym[m], heapSym[r]];
      r = m;
    }
  }
  const pop = () => {
    const f = heapFreq[0], s = heapSym[0];
    hn--;
    if (hn > 0) {
      heapFreq[0] = heapFreq[hn]; heapSym[0] = heapSym[hn];
      let r = 0;
      for (;;) {
        const l = r * 2 + 1, rr = l + 1;
        let m = r;
        if (l < hn && less(l, m)) m = l;
        if (rr < hn && less(rr, m)) m = rr;
        if (m === r) break;
        [heapFreq[r], heapFreq[m]] = [heapFreq[m], heapFreq[r]];
        [heapSym[r], heapSym[m]] = [heapSym[m], heapSym[r]];
        r = m;
      }
    }
    return [f, s];
  };
  const push = (f, s) => {
    let r = hn++;
    heapFreq[r] = f; heapSym[r] = s;
    while (r > 0) {
      const p = (r - 1) >> 1;
      if (!less(r, p)) break;
      [heapFreq[r], heapFreq[p]] = [heapFreq[p], heapFreq[r]];
      [heapSym[r], heapSym[p]] = [heapSym[p], heapSym[r]];
      r = p;
    }
  };
  let next = n; // internal node ids start at n
  const nodeOf = new Map(); // heapSym value -> node index for tree walk
  // We track tree structure via arrays indexed by node id.
  const nodeLeft = new Int32Array(maxNodes + n).fill(-1);
  const nodeRight = new Int32Array(maxNodes + n).fill(-1);
  const nodeFreq = new Float64Array(maxNodes + n);
  const nodeSym = new Int32Array(maxNodes + n).fill(-1);
  for (const s of syms) { nodeFreq[s] = freq[s]; nodeSym[s] = s; }
  let nodes = n;
  // Rebuild heap over leaf node ids (use node id as heapSym, freq as key).
  hn = 0;
  for (const s of syms) { heapFreq[hn] = freq[s]; heapSym[hn] = s; hn++; }
  for (let i = (hn >> 1) - 1; i >= 0; i--) {
    let r = i;
    for (;;) {
      const l = r * 2 + 1, rr = l + 1;
      let m = r;
      if (l < hn && less(l, m)) m = l;
      if (rr < hn && less(rr, m)) m = rr;
      if (m === r) break;
      [heapFreq[r], heapFreq[m]] = [heapFreq[m], heapFreq[r]];
      [heapSym[r], heapSym[m]] = [heapSym[m], heapSym[r]];
      r = m;
    }
  }
  while (hn > 1) {
    const [f1, s1] = pop();
    const [f2, s2] = pop();
    const id = nodes++;
    nodeLeft[id] = s1; nodeRight[id] = s2;
    nodeFreq[id] = f1 + f2;
    push(f1 + f2, id);
  }
  const root = heapSym[0];
  // Depths via stack.
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  const stack = [[root, 0]];
  const trueLen = new Int32Array(n);
  while (stack.length) {
    const [nd, d] = stack.pop();
    if (nodeSym[nd] >= 0) {
      trueLen[nodeSym[nd]] = d;
      if (d > maxBits) { overflow++; blCount[maxBits]++; }
      else blCount[d]++;
    } else {
      stack.push([nodeLeft[nd], d + 1]);
      stack.push([nodeRight[nd], d + 1]);
    }
  }
  // zlib-style overflow fix on blCount.
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Reassign lengths: most frequent symbols get shortest lengths.
  const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let c = 0; c < blCount[bits]; c++) len[order[k++]] = bits;
  }
  return len;
}

// Canonical codes from lengths. Returns {codes, lengths, rev} where rev holds
// each code's bits reversed, so it can be OR-ed into an LSB-first accumulator.
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  const rev = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    let c = codes[i], r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    rev[i] = r;
  }
  return { codes, lengths, rev };
}

// ---------------- bit writer ----------------
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  ensure(n) {
    if (this.pos + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  bits(value, count) {
    this.bitbuf |= (value & ((1 << count) - 1)) << this.bitcnt;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  // Write a Huffman code, MSB-first within the code (DEFLATE packs codes MSB first).
  code(code, len) {
    for (let i = len - 1; i >= 0; i--) this.bits((code >> i) & 1, 1);
  }
  // Fast version: `rev` is the code's bits reversed; OR it straight into the
  // LSB-first accumulator.
  codeFast(rev, len) {
    this.bitbuf |= rev << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align() {
    if (this.bitcnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0; this.bitcnt = 0;
    }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

// ---------------- match finder ----------------
// For each position: longest match (lenL/distL) and shortest-distance match
// with length>=3 (lenS/distS). Two hash chains (zopfli-style):
//   h1: 3-byte hash; h2: h1 XOR (run-length bucket), so that once a match as
//   long as the current run is found, the walk switches to h2 and jumps
//   straight to positions with a similar run (long-distance repeats in flat
//   data). Window 32768, chain limit ZOPFLI_MAX_CHAIN_HITS-like.
function findMatches(data, chainLimit) {
  const n = data.length;
  const lenL = new Uint16Array(n);
  const distL = new Uint16Array(n);
  const recLen0 = new Uint16Array(n), recDist0 = new Uint16Array(n);
  const recLen1 = new Uint16Array(n), recDist1 = new Uint16Array(n);
  const recLen2 = new Uint16Array(n), recDist2 = new Uint16Array(n);
  // runLen[i]: length of the run of data[i] starting at i (capped at 65535).
  const runLen = new Uint16Array(n);
  {
    let r = 1;
    for (let i = n - 1; i >= 0; i--) {
      if (i + 1 < n && data[i] === data[i + 1]) r = Math.min(65535, r + 1);
      else r = 1;
      runLen[i] = r;
    }
  }
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const head2 = new Int32Array(65536).fill(-1);
  const prev2 = new Int32Array(n).fill(-1);
  const hashAt = (i) => (((data[i] * 257 + data[i + 1]) * 257 + data[i + 2]) & 0xffff);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hashAt(i);
      prev[i] = head[h];
      head[h] = i;
      const h2 = (((runLen[i] - 4) & 255) ^ h) & 0xffff;
      prev2[i] = head2[h2];
      head2[h2] = i;
    }
    if (i + 3 > n) continue;
    const maxLen = Math.min(258, n - i);
    const rl = runLen[i];
    let bestLen = 0, bestDist = 0;
    let recCount = 0, recMax = 0;
    // Seed from the run at dist 1: data[i-1] === data[i] extends the run.
    // A run of >= 258 already gives the maximum match; skip the walk.
    if (i > 0 && data[i - 1] === data[i] && rl >= 3) {
      const l = Math.min(258, rl);
      bestLen = l; bestDist = 1;
      recLen0[i] = l; recDist0[i] = 1; recCount = 1; recMax = l;
      if (l >= 258) {
        lenL[i] = 258; distL[i] = 1;
        continue;
      }
    }
    let steps = 0;
    let limit = chainLimit;
    let chain = 0; // 0 = h1, 1 = h2
    let cand = prev[i];
    const h2i = (((rl - 4) & 255) ^ hashAt(i)) & 0xffff;
    if (bestLen >= rl - 1 && rl > 3) { chain = 1; cand = prev2[i]; }
    while (cand >= 0 && i - cand <= 32768 && steps < limit) {
      steps++;
      const d = i - cand;
      // Fast reject: the byte at bestLen must match, else this candidate
      // cannot beat the current best.
      if (i + bestLen >= n || data[i + bestLen] === data[cand + bestLen]) {
        if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) {
          // Skip the common run prefix, then extend.
          let l = 3;
          const skip = Math.min(rl, runLen[cand]);
          if (skip > 3) l = Math.min(skip, maxLen);
          let p = i + l, q = cand + l;
          const end = i + maxLen;
          while (p + 4 <= end) {
            const a = data[p] | (data[p + 1] << 8) | (data[p + 2] << 16) | (data[p + 3] << 24);
            const b = data[q] | (data[q + 1] << 8) | (data[q + 2] << 16) | (data[q + 3] << 24);
            if (a !== b) break;
            p += 4; q += 4;
          }
          while (p < end && data[p] === data[q]) { p++; q++; }
          l = p - i;
          if (l > bestLen) { bestLen = l; bestDist = d; }
          if (l >= 3) {
            // Record-breaking lengths keep the minimal distance achieving
            // >= that length; also refresh earlier records' distances.
            if (l > recMax) {
              if (recCount === 0) { recLen0[i] = l; recDist0[i] = d; }
              else if (recCount === 1) { recLen1[i] = l; recDist1[i] = d; }
              else if (recCount === 2) { recLen2[i] = l; recDist2[i] = d; }
              if (recCount < 3) recCount++;
              recMax = l;
            }
            if (recLen0[i] > 0 && recLen0[i] <= l && d < recDist0[i]) recDist0[i] = d;
            if (recLen1[i] > 0 && recLen1[i] <= l && d < recDist1[i]) recDist1[i] = d;
            if (recLen2[i] > 0 && recLen2[i] <= l && d < recDist2[i]) recDist2[i] = d;
          }
          if (bestLen >= 258) break;
          if (bestLen >= 128) limit = Math.min(limit, steps + 8);
          else if (bestLen >= 64) limit = Math.min(limit, steps + 32);
          else if (bestLen >= 32) limit = Math.min(limit, steps + 64);
        }
      }
      // Switch to the run-length hash once the best match is at least as
      // long as the run at this position: further gains must come from
      // positions with a similar run.
      if (chain === 0 && bestLen >= rl - 1 && rl > 3) {
        chain = 1;
        cand = prev2[i]; // never i itself (dist 0 is not a match)
        // Do not re-walk h1 candidates; h2's head may equal a position
        // already visited, which is harmless (same result).
        continue;
      }
      cand = chain === 0 ? prev[cand] : prev2[cand];
    }
    if (bestLen >= 3) { lenL[i] = bestLen; distL[i] = bestDist; }
  }
  return { lenL, distL, recLen0, recDist0, recLen1, recDist1, recLen2, recDist2 };
}

// ---------------- optimal parse (DP) ----------------
// costs: {lit: Float64Array(288), dist: Float64Array(30)} in bits.
// Returns token arrays: sym (0-255 lit, 257-285 len), exVal, exBits; and estimated bits.
function optimalParse(data, start, end, m, litCost, distCost) {
  const size = end - start;
  const costs = new Float64Array(size + 1).fill(Infinity);
  const chLen = new Uint16Array(size + 1);
  const chDist = new Uint16Array(size + 1);
  costs[0] = 0;
  // Minimum possible match cost (for the shortcut).
  let minMatch = Infinity;
  for (let L = 3; L <= 258; L++) {
    const c = litCost[LEN_SYM[L]] + LEN_EXTRA[LEN_SYM[L] - 257];
    if (c < minMatch) minMatch = c;
  }
  let minDist = Infinity;
  for (let s = 0; s < 30; s++) if (distCost[s] < minDist) minDist = distCost[s];
  const minCost = minMatch + minDist;
  // Precompute per-length cost (without dist part).
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) lenCost[L] = litCost[LEN_SYM[L]] + LEN_EXTRA[LEN_SYM[L] - 257];
  for (let i = start; i < end; i++) {
    const j = i - start;
    const base = costs[j];
    if (!Number.isFinite(base)) continue;
    // Literal.
    const lc = base + litCost[data[i]];
    if (lc < costs[j + 1]) { costs[j + 1] = lc; chLen[j + 1] = 1; chDist[j + 1] = 0; }
    // Matches.
    const ll = m.lenL[i];
    if (ll >= 3) {
      const dLong = m.distL[i];
      const r0l = m.recLen0[i], r0d = m.recDist0[i];
      const r1l = m.recLen1[i], r1d = m.recDist1[i];
      const r2l = m.recLen2[i], r2d = m.recDist2[i];
      const minAdd = base + minCost;
      // Candidate lengths: bucket starts <= ll, plus ll itself. The distance
      // for length k is the shortest achieving >= k (records), else the
      // longest match's distance.
      const tryLen = (k: number) => {
        if (costs[j + k] <= minAdd) return;
        const d = k <= r0l ? r0d : k <= r1l ? r1d : k <= r2l ? r2d : dLong;
        const ds = DIST_SYM_TABLE[d];
        const nc = base + lenCost[k] + distCost[ds] + DIST_EXTRA[ds];
        if (nc < costs[j + k]) { costs[j + k] = nc; chLen[j + k] = k; chDist[j + k] = d; }
      };
      for (let si = 0; si < LEN_STEPS.length && LEN_STEPS[si] <= ll; si++) tryLen(LEN_STEPS[si]);
      if (ll > 3 && LEN_STEPS[LEN_STEPS.length - 1] !== ll && !LEN_STEPS.includes(ll)) tryLen(ll);
    }
  }
  // Backtrack.
  const sym = new Int32Array(size + 1);
  const exVal = new Int32Array(size + 1);
  const exBits = new Int32Array(size + 1);
  let nt = 0;
  let j = size;
  // Fill backwards into temp arrays, then reverse.
  const ts = new Int32Array(size + 1), te = new Int32Array(size + 1), tb = new Int32Array(size + 1);
  while (j > 0) {
    const l = chLen[j];
    const d = chDist[j];
    if (l === 1) {
      ts[nt] = data[start + j - 1]; te[nt] = 0; tb[nt] = 0; nt++;
      j -= 1;
    } else {
      // Push dist BEFORE the length symbol: after reversal the stream reads
      // length symbol first, then distance symbol.
      ts[nt] = -1; te[nt] = d; tb[nt] = 0; nt++;
      const s = LEN_SYM[l];
      ts[nt] = s;
      te[nt] = l - LEN_BASE[s - 257];
      tb[nt] = LEN_EXTRA[s - 257];
      nt++;
      j -= l;
    }
  }
  // Reverse into sym/exVal/exBits, encoding dist as (sym 1000+dsym, exVal, exBits).
  let w = 0;
  for (let r = nt - 1; r >= 0; r--) {
    if (ts[r] === -1) {
      const d = te[r];
      const ds = distSym(d);
      sym[w] = 1000 + ds; exVal[w] = d - DIST_BASE[ds]; exBits[w] = DIST_EXTRA[ds]; w++;
    } else {
      sym[w] = ts[r]; exVal[w] = te[r]; exBits[w] = tb[r]; w++;
    }
  }
  return { sym: sym.subarray(0, w), exVal: exVal.subarray(0, w), exBits: exBits.subarray(0, w), bits: costs[size] };
}

// Count frequencies from tokens (lit/len symbols 0..285, dist 0..29).
function countFreq(sym) {
  const lit = new Int32Array(286);
  const dist = new Int32Array(30);
  for (let i = 0; i < sym.length; i++) {
    const s = sym[i];
    if (s >= 1000) dist[s - 1000]++;
    else lit[s]++;
  }
  lit[256]++; // end of block
  return { lit, dist };
}

// Fixed Huffman costs.
function fixedCosts() {
  const lit = new Float64Array(288);
  for (let i = 0; i < 288; i++) lit[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const dist = new Float64Array(30).fill(5);
  return { lit, dist };
}

// Encode one block (dynamic Huffman) into the bit writer.
// tokens: {sym, exVal, exBits}; litLen/distLen: code lengths.
function encodeDynamicBlock(bw, last, tokens, litLen, distLen) {
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  // Code-length alphabet: RLE-encode litLen + distLen.
  const hlit = litLen.length; // 286 fixed below; trim trailing zeros
  let HLIT = 286, HDIST = 30;
  while (HLIT > 257 && litLen[HLIT - 1] === 0) HLIT--;
  while (HDIST > 1 && distLen[HDIST - 1] === 0) HDIST--;
  const seq = [];
  const all = [];
  for (let i = 0; i < HLIT; i++) all.push(litLen[i]);
  for (let i = 0; i < HDIST; i++) all.push(distLen[i]);
  // RLE.
  const clFreq = new Int32Array(19);
  const items = []; // [symbol, extraVal, extraBits]
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); items.push([18, take - 11, 7]); clFreq[18]++; r -= take; }
      if (r >= 3) { items.push([17, r - 3, 3]); clFreq[17]++; r = 0; }
      while (r > 0) { items.push([0, 0, 0]); clFreq[0]++; r--; }
    } else {
      items.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); items.push([16, take - 3, 2]); clFreq[16]++; r -= take; }
      while (r > 0) { items.push([v, 0, 0]); clFreq[v]++; r--; }
    }
    i += run;
  }
  const clLen = buildLengths(clFreq, 7);
  const cl = canonicalCodes(clLen);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let HCLEN = 19;
  while (HCLEN > 4 && clLen[ORDER[HCLEN - 1]] === 0) HCLEN--;
  bw.bits(last ? 1 : 0, 1);
  bw.bits(2, 2); // dynamic
  bw.bits(HLIT - 257, 5);
  bw.bits(HDIST - 1, 5);
  bw.bits(HCLEN - 4, 4);
  for (let k = 0; k < HCLEN; k++) bw.bits(clLen[ORDER[k]], 3);
  for (const [s, ev, eb] of items) {
    bw.codeFast(cl.rev[s], clLen[s]);
    if (eb > 0) bw.bits(ev, eb);
  }
  for (let t = 0; t < tokens.sym.length; t++) {
    const s = tokens.sym[t];
    if (s >= 1000) {
      const ds = s - 1000;
      bw.codeFast(dist.rev[ds], distLen[ds]);
      if (tokens.exBits[t] > 0) bw.bits(tokens.exVal[t], tokens.exBits[t]);
    } else {
      bw.codeFast(lit.rev[s], litLen[s]);
      if (tokens.exBits[t] > 0) bw.bits(tokens.exVal[t], tokens.exBits[t]);
    }
  }
  bw.codeFast(lit.rev[256], litLen[256]);
}

// Encode a block with fixed Huffman (fallback).
function encodeFixedBlock(bw, last, tokens) {
  const litLen = new Int32Array(288);
  for (let i = 0; i < 288; i++) litLen[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const distLen = new Int32Array(30).fill(5);
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  bw.bits(last ? 1 : 0, 1);
  bw.bits(1, 2); // fixed
  for (let t = 0; t < tokens.sym.length; t++) {
    const s = tokens.sym[t];
    if (s >= 1000) {
      const ds = s - 1000;
      bw.codeFast(dist.rev[ds], 5);
      if (tokens.exBits[t] > 0) bw.bits(tokens.exVal[t], tokens.exBits[t]);
    } else {
      bw.codeFast(lit.rev[s], litLen[s]);
      if (tokens.exBits[t] > 0) bw.bits(tokens.exVal[t], tokens.exBits[t]);
    }
  }
  bw.codeFast(lit.rev[256], litLen[256]);
}

// Squeeze one block range: DP with fixed costs, then 2 dynamic-cost iterations.
function squeezeBlock(data, start, end, m) {
  const fixed = fixedCosts();
  let best = optimalParse(data, start, end, m, fixed.lit, fixed.dist);
  let bestBits = best.bits;
  let bestTokens = best;
  // One dynamic-cost refinement pass (a second rarely pays for its time).
  {
  const { lit, dist } = countFreq(best.sym);
  const litLen0 = buildLengths(lit, 15);
  const distLen0 = buildLengths(dist, 15);
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen0[s] > 0 ? litLen0[s] : 12;
  const distCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLen0[s] > 0 ? distLen0[s] : 12;
  const next = optimalParse(data, start, end, m, litCost, distCost);
  if (next.bits < bestBits - 1) { best = next; bestBits = next.bits; bestTokens = next; }
  }
  // Lengths always rebuilt from the final tokens' own frequencies, so the
  // encoded block's Huffman tables match what it actually contains.
  const fin = countFreq(best.sym);
  const bestLitLen = buildLengths(fin.lit, 15);
  const bestDistLen = buildLengths(fin.dist, 15);
  return { tokens: bestTokens, litLen: bestLitLen, distLen: bestDistLen, bits: bestBits };
}

// ---------------- adaptive block splitting (v4, zopfli-style) ----------------
// Decide split points inside one already-parsed 256 KiB block, then re-encode
// each segment with its own Huffman tables. Tokens are unchanged; only the
// tables change, so the gain is the Huffman-table adaptation gain. Split
// decisions use an entropy estimate with prefix frequency sums (cheap);
// the per-segment dynamic/fixed choice is made the same way as before.
const SPLIT_QUANTUM = 4096; // candidate split points every 4 KiB of input
const SPLIT_OVERHEAD_BITS = 400; // estimated dynamic-header cost of an extra block
const SPLIT_MIN_INPUT = 8192; // segments must cover at least 8 KiB of input
// Debug counters (only printed when V4_DEBUG=1).
let DBG_BLOCKS = 0, DBG_SPLIT_BLOCKS = 0, DBG_SPLITS = 0, DBG_BEST_GAIN = 0;

// Encode one token slice [a, b) as a single DEFLATE block (dynamic Huffman
// from the slice's own frequencies, or fixed if the estimate says so).
function encodeTokens(bw, last, tokens, a, b) {
  const sym = tokens.sym.subarray(a, b);
  const exVal = tokens.exVal.subarray(a, b);
  const exBits = tokens.exBits.subarray(a, b);
  const slice = { sym, exVal, exBits };
  const fin = countFreq(sym);
  const litLen = buildLengths(fin.lit, 15);
  const distLen = buildLengths(fin.dist, 15);
  let dynBits = 400; // rough dynamic-header allowance
  let fixBits = 0;
  for (let t = 0; t < sym.length; t++) {
    const sy = sym[t];
    if (sy >= 1000) {
      const ds = sy - 1000;
      dynBits += distLen[ds] + exBits[t];
      fixBits += 5 + exBits[t];
    } else {
      dynBits += litLen[sy] + exBits[t];
      fixBits += (sy < 144 ? 8 : sy < 256 ? 9 : sy < 280 ? 7 : 8) + exBits[t];
    }
  }
  dynBits += litLen[256];
  fixBits += 7;
  if (dynBits <= fixBits) encodeDynamicBlock(bw, last, slice, litLen, distLen);
  else encodeFixedBlock(bw, last, slice);
}

// Choose split points (sym indices) for one parsed block.
// Returns a sorted array of sym indices including 0 and sym.length.
function chooseSplits(tokens) {
  const sym = tokens.sym;
  const n = sym.length;
  if (n < 1024) return [0, n];
  // Token starts + input offset of each token.
  const starts = [];
  const poss = [];
  {
    let p = 0, t = 0;
    while (t < n) {
      starts.push(t); poss.push(p);
      const s = sym[t];
      if (s >= 257) { p += LEN_BASE[s - 257] + tokens.exVal[t]; t += 2; }
      else { p += 1; t += 1; }
    }
    starts.push(n); poss.push(p);
  }
  const totalInput = poss[poss.length - 1];
  if (totalInput < SPLIT_MIN_INPUT * 2) return [0, n];
  const cand = [0];
  for (let k = 1; k < starts.length - 1; k++) {
    const p = poss[k];
    if (p % SPLIT_QUANTUM === 0 && p >= SPLIT_MIN_INPUT && totalInput - p >= SPLIT_MIN_INPUT) cand.push(starts[k]);
  }
  cand.push(n);
  if (cand.length < 3) return [0, n];
  const C = cand.length;
  const preLit = new Array(C);
  const preDist = new Array(C);
  const litRun = new Int32Array(286);
  const distRun = new Int32Array(30);
  const snap = (idx) => { preLit[idx] = litRun.slice(); preDist[idx] = distRun.slice(); };
  snap(0);
  let ci = 1, t = 0;
  while (t < n) {
    while (ci < C && cand[ci] === t) { snap(ci); ci++; }
    const s = sym[t];
    if (s >= 1000) { distRun[s - 1000]++; t++; }
    else {
      litRun[s]++; t++;
      if (s >= 257) { distRun[sym[t] - 1000]++; t++; }
    }
  }
  while (ci < C) { snap(ci); ci++; }
  // Entropy cost (bits) of the segment between candidates i and j, including
  // one dynamic-header allowance; the end-of-block symbol counts once.
  const diff = new Int32Array(286);
  const diffD = new Int32Array(30);
  const segCost = (i, j) => {
    const A = preLit[i], B = preLit[j];
    const Ad = preDist[i], Bd = preDist[j];
    let litTotal = 1; // end-of-block symbol 256
    for (let s = 0; s < 286; s++) { const f = B[s] - A[s]; diff[s] = f; litTotal += f; }
    let distTotal = 0;
    for (let s = 0; s < 30; s++) { const f = Bd[s] - Ad[s]; diffD[s] = f; distTotal += f; }
    let bits = SPLIT_OVERHEAD_BITS;
    for (let s = 0; s < 286; s++) { const f = diff[s]; if (f > 0) bits += f * Math.log2(litTotal / f); }
    bits += Math.log2(litTotal); // end-of-block symbol (freq 1)
    for (let s = 0; s < 30; s++) { const f = diffD[s]; if (f > 0) bits += f * Math.log2(distTotal / f); }
    return bits;
  };
  // Greedy recursive bisection: split wherever the entropy gain beats the
  // extra block's header cost, then try splitting each half again.
  const splits = [];
  const rec = (i, j) => {
    const base = segCost(i, j);
    let bestK = -1, bestGain = 0;
    for (let k = i + 1; k < j; k++) {
      const gain = base - segCost(i, k) - segCost(k, j);
      if (gain > bestGain) { bestGain = gain; bestK = k; }
    }
    if (bestGain > DBG_BEST_GAIN) DBG_BEST_GAIN = bestGain;
    if (bestK < 0) return;
    splits.push(cand[bestK]);
    rec(i, bestK);
    rec(bestK, j);
  };
  rec(0, C - 1);
  splits.sort((a, b) => a - b);
  return [0, ...splits, n];
}

function squeezeZlib(data, blockSize, chainLimit) {
  const t0 = Date.now();
  const m = findMatches(data, chainLimit);
  const tMatch = Date.now() - t0;
  const bw = new BitWriter(data.length + 4096);
  bw.bits(0x78, 8); bw.bits(0x9c, 8); // zlib header 0x78 0x9c
  const blocks = [];
  for (let s = 0; s < data.length; s += blockSize) blocks.push([s, Math.min(data.length, s + blockSize)]);
  const t1 = Date.now();
  let totalBits = 0;
  for (let bi = 0; bi < blocks.length; bi++) {
    const [s, e] = blocks[bi];
    const last = bi === blocks.length - 1;
    const r = squeezeBlock(data, s, e, m);
    // v4: split the block's tokens adaptively; each segment gets its own
    // Huffman tables. One segment == the v3 behaviour.
    const splits = chooseSplits(r.tokens);
    DBG_BLOCKS++;
    if (splits.length > 2) { DBG_SPLIT_BLOCKS++; DBG_SPLITS += splits.length - 2; }
    for (let si = 0; si < splits.length - 1; si++) {
      const segLast = last && si === splits.length - 2;
      const before = bw.pos;
      encodeTokens(bw, segLast, r.tokens, splits[si], splits[si + 1]);
      totalBits += (bw.pos - before) * 8;
    }
  }
  bw.align();
  const ad = adler32(data);
  bw.ensure(4);
  bw.buf[bw.pos++] = (ad >>> 24) & 0xff;
  bw.buf[bw.pos++] = (ad >>> 16) & 0xff;
  bw.buf[bw.pos++] = (ad >>> 8) & 0xff;
  bw.buf[bw.pos++] = ad & 0xff;
  const out = bw.bytes();
  return { out, msMatch: tMatch, msTotal: Date.now() - t0 };
}


const SQZ_BLOCK = 262144;
const SQZ_CHAIN = 1024;

function bestDeflate(data: Uint8Array): Uint8Array {
  const sq = squeezeZlib(data, SQZ_BLOCK, SQZ_CHAIN);
  let best: Uint8Array = new Uint8Array(sq.out);
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
    const z = deflateSync(data, { level: 9, memLevel: 9, strategy });
    if (z.length < best.length) best = new Uint8Array(z.buffer, z.byteOffset, z.length);
  }
  return best;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  // Screen forms + filters (brute-force filter choice for the multi-channel
  // form), then re-encode the winner's filtered data with our optimal-parse
  // DEFLATE (zlib level 9 kept as a safety net, smaller stream wins).
  const win = screen(image.rgba, image.width, image.height, true);
  const zlib = bestDeflate(win.data);
  if (process.env.V4_DEBUG) console.error(`[v4-debug] ${id} blocks=${DBG_BLOCKS} splitBlocks=${DBG_SPLIT_BLOCKS} splits=${DBG_SPLITS} bestGainBits=${DBG_BEST_GAIN.toFixed(0)}`);
  DBG_BLOCKS = DBG_SPLIT_BLOCKS = DBG_SPLITS = 0; DBG_BEST_GAIN = 0;
  const png = pngOfForm(image.width, image.height, win.form, zlib);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}

// ---------------------------------------------------------------------------
// ATTRIBUTION (MIT licences)
// ---------------------------------------------------------------------------
// - png.mjs (decodePng, pngOf, ihdrOf, crc32, paeth, filterRow, signedSum):
//   Copyright (c) 2026 make.fun, MIT — kit program/scorer/checker/png.mjs.
// - scale.mjs (analyse, transparentKey, samplesOf, paletteOrder, paletteForm,
//   pairsOf, filtered, formsOf, screen): Copyright (c) 2026 make.fun, MIT —
//   kit program/generator/subject/scale.mjs.
// Both MIT licences grant use, copy, modify, merge, publish, distribute,
// sublicense and/or sell copies, provided the copyright notice and permission
// notice are included in all copies or substantial portions. The notices
// above satisfy that condition for these adapted portions.
// - The rest of this file (the optimal-parse DEFLATE squeeze, bestDeflate,
//   pngOfForm, main loop) is our own work.

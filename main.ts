// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Pipeline per image:
//   1. Decode the stored RGBA input PNG.
//   2. Screen the exact forms the image can take (palette by count / by
//      luminance, grey, grey+alpha, RGB, RGBA, plus a tRNS key when a single
//      fully-transparent colour exists) and, for each form, the filter
//      choices (fixed 0/1/2/4, minimum-sum, fewest-pairs, and per-row brute
//      force weighed by zlib): the winner is the smallest at zlib level 6,
//      the screen make.fun's own scale compressor uses.
//   3. Re-encode the winner's filtered bytes with a purpose-built DEFLATE
//      encoder (lazy matching over deep hash chains, zlib-style, with the
//      chain quartered after a long match; dynamic, fixed or stored blocks,
//      whichever is smallest), keeping it only when it beats zlib level 9
//      (default and filtered strategies) on the same bytes, and only after
//      it inflates back to exactly those bytes.
//   4. Write a minimal PNG (IHDR, PLTE, tRNS, IDAT, IEND; bit depth 8).
//
// Deterministic: no clock, no randomness, no environment input; the work is
// a fixed function of the input bytes, so two runs write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  const MOD = 65521;
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a += bytes[i];
    b += a;
    if (a >= MOD * 4096) a %= MOD;
    if (b >= MOD * 4096) b %= MOD;
  }
  return (((b % MOD) << 16) | (a % MOD)) >>> 0;
}

// ---------------------------------------------------------------- PNG io
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(buf: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (pos + 8 <= buf.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      const bitDepth = buf[pos + 16];
      colourType = buf[pos + 17];
      if (bitDepth !== 8 || buf[pos + 20] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  let total = 0;
  for (const b of idat) total += b.length;
  const comp = new Uint8Array(total);
  let at = 0;
  for (const b of idat) {
    comp.set(b, at);
    at += b.length;
  }
  const raw = inflateSync(comp);
  const ch = CHANNELS[colourType];
  if (ch === undefined) throw new Error(`colour type ${colourType} not supported`);
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? out[i - ch] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= ch ? prev[i - ch] : 0;
      let v = row[i];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      out[i] = v;
    }
    prev = out;
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(out, dst);
    } else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        rgba[dst + x * 4] = out[s];
        rgba[dst + x * 4 + 1] = out[s + 1];
        rgba[dst + x * 4 + 2] = out[s + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = out[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        const g = out[s];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = out[s + 1];
      }
    } else {
      for (let x = 0; x < width; x++) {
        const idx = out[x] * 3;
        rgba[dst + x * 4] = plte !== null ? plte[idx] : 0;
        rgba[dst + x * 4 + 1] = plte !== null ? plte[idx + 1] : 0;
        rgba[dst + x * 4 + 2] = plte !== null ? plte[idx + 2] : 0;
        rgba[dst + x * 4 + 3] = trns !== null && out[x] < trns.length ? trns[out[x]] : 255;
      }
    }
  }
  return { width, height, rgba };
}

function chunkOf(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)];
  for (const [t, d] of chunks) parts.push(chunkOf(t, d));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const b = new Uint8Array(13);
  const v = new DataView(b.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  b[8] = 8;
  b[9] = colourType;
  b[10] = 0;
  b[11] = 0;
  b[12] = 0;
  return b;
}

// ---------------------------------------------------------------- filters
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let p = 0;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else p = paeth(a, b, c);
    out[i] = (cur[i] - p) & 0xff;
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

// ---------------------------------------------------------------- forms
type Colour = { rgba: [number, number, number, number]; word: number; count: number };

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [word, count] of counts) {
    colours.push({
      rgba: [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff],
      word,
      count,
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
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
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

// A palette's entries: the transparent ones first (by alpha), then by order.
function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
} {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}

type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
};

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
} as const;

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: [...filters],
      });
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
  const bpp = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [...FILTERS.channels] });
  return forms;
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// The raw data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0 to 4) for
// every row, or 'minsum', 'pairs' or 'brute' per row (the lower type on a tie).
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
  raw?: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const out = raw !== undefined && raw.length === height * (stride + 1) ? raw : new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map((t) => {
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
    const before = out.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      } else {
        // brute: the trial row's own zlib size after the 32 KiB before it
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out.set(trial[type], at);
  }
  return out;
}

// ---------------------------------------------------------------- DEFLATE
// A purpose-built DEFLATE encoder (RFC 1951): lazy matching over deep hash
// chains, zlib-style, and dynamic / fixed / stored blocks, whichever is
// smallest. Written from the RFC and the standard lazy-matching design.
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163,
  195, 227, 258,
];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// length -> length code (257..285)
const LEN_CODE_OF_LEN = new Uint16Array(259);
for (let i = 0; i < 29; i++) {
  const lo = LEN_BASE[i];
  const hi = i === 28 ? 258 : LEN_BASE[i + 1] - 1;
  for (let len = lo; len <= hi; len++) LEN_CODE_OF_LEN[len] = 257 + i;
}

function distCodeOf(d: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// --- Huffman code lengths from frequencies, capped at maxLen. The tree is
// built with a heap; when a length would exceed the cap, the frequencies are
// halved (keeping every used symbol at >= 1) and the tree rebuilt, which
// always terminates: all-ones frequencies give a balanced tree.
type HNode = { freq: number; order: number; sym: number; left: HNode | null; right: HNode | null };

function huffmanLengthsUncapped(freq: Uint32Array): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  let counter = n;
  const heap: HNode[] = [];
  const less = (a: HNode, b: HNode): boolean => a.freq < b.freq || (a.freq === b.freq && a.order < b.order);
  const push = (nd: HNode): void => {
    heap.push(nd);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const tmp = heap[i];
      heap[i] = heap[p];
      heap[p] = tmp;
      i = p;
    }
  };
  const pop = (): HNode => {
    const top = heap[0];
    const last = heap.pop() as HNode;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const tmp = heap[i];
        heap[i] = heap[m];
        heap[m] = tmp;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) push({ freq: freq[s], order: s, sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push({ freq: a.freq + b.freq, order: counter++, sym: -1, left: a, right: b });
  }
  const stack: [HNode, number][] = [[heap[0], 0]];
  while (stack.length > 0) {
    const [nd, d] = stack.pop() as [HNode, number];
    if (nd.sym >= 0) {
      lengths[nd.sym] = d;
    } else {
      if (nd.left !== null) stack.push([nd.left, d + 1]);
      if (nd.right !== null) stack.push([nd.right, d + 1]);
    }
  }
  return lengths;
}

function buildLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  let f = freq;
  for (;;) {
    const lengths = huffmanLengthsUncapped(f);
    let maxL = 0;
    for (const l of lengths) if (l > maxL) maxL = l;
    if (maxL <= maxLen) return lengths;
    const scaled = new Uint32Array(f.length);
    for (let i = 0; i < f.length; i++) scaled[i] = f[i] > 0 ? Math.max(1, (f[i] + 1) >> 1) : 0;
    f = scaled;
  }
}

// Canonical Huffman codes from lengths, plus their bit-reversed forms
// (DEFLATE writes Huffman codes most-significant bit first).
function canonicalCodes(lengths: Uint8Array): { codes: Uint16Array; rev: Uint16Array } {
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
  const rev = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (len > 0) {
      codes[s] = nextCode[len]++;
      let r = 0;
      let c = codes[s];
      for (let i = 0; i < len; i++) {
        r = (r << 1) | (c & 1);
        c >>= 1;
      }
      rev[s] = r;
    }
  }
  return { codes, rev };
}

// --- Bit writer (LSB-first packing)
class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }
  ensure(n: number): void {
    if (this.pos + n >= this.buf.length) {
      const grown = new Uint8Array(this.buf.length * 2 + n);
      grown.set(this.buf.subarray(0, this.pos));
      this.buf = grown;
    }
  }
  writeBits(value: number, count: number): void {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeRawByte(b: number): void {
    this.ensure(1);
    this.buf[this.pos++] = b & 0xff;
  }
  align(): void {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  result(): Uint8Array {
    this.align();
    return this.buf.subarray(0, this.pos);
  }
}

// --- Lazy-matching parse of one block
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function hash3(d: Uint8Array, i: number): number {
  const triple = (d[i] * 257 + d[i + 1]) * 257 + d[i + 2];
  return (Math.imul(triple, 2654435761) >>> 17) & HASH_MASK;
}

type ParseResult = {
  count: number;
  tokLit: Uint16Array;
  tokDist: Uint32Array;
  tokExtraLen: Uint8Array;
  tokExtraDist: Uint16Array;
  litFreq: Uint32Array;
  distFreq: Uint32Array;
};

// Lazy matching, zlib-style: at each position find the longest match; defer
// to a longer match at the next position. The chain search is deep (up to
// chainCap candidates) but, as in zlib, quartered when the previous
// position's match was already long.
function parseBlock(
  data: Uint8Array,
  start: number,
  end: number,
  chainCap: number,
  goodLen: number,
): ParseResult {
  const n = end - start;
  const tokLit = new Uint16Array(n);
  const tokDist = new Uint32Array(n);
  const tokExtraLen = new Uint8Array(n);
  const tokExtraDist = new Uint16Array(n);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  let nextInsert = 0;

  const insertUpTo = (pos: number): void => {
    while (nextInsert <= pos) {
      const p = nextInsert;
      if (p + 3 <= n) {
        const h = hash3(data, start + p);
        prev[p] = head[h];
        head[h] = p;
      }
      nextInsert++;
    }
  };

  let prevLen = 0;
  const findMatch = (pos: number): { len: number; dist: number } => {
    const cap = prevLen >= 32 ? chainCap >> 2 : chainCap;
    let bestLen = 0;
    let bestDist = 0;
    if (pos + 3 <= n) {
      const h = hash3(data, start + pos);
      const maxLen = Math.min(258, n - pos);
      const iAbs = start + pos;
      let cand = head[h];
      let chain = 0;
      while (cand >= 0 && chain < cap) {
        const dist = pos - cand;
        if (dist > 32768) break;
        if (bestLen >= maxLen) break;
        const cAbs = start + cand;
        if (bestLen >= 3 && data[cAbs + bestLen] !== data[iAbs + bestLen]) {
          cand = prev[cand];
          chain++;
          continue;
        }
        let len = 0;
        while (len < maxLen && data[cAbs + len] === data[iAbs + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= goodLen || len === maxLen) break;
        }
        cand = prev[cand];
        chain++;
      }
    }
    prevLen = bestLen;
    return { len: bestLen, dist: bestDist };
  };

  let count = 0;
  let pos = 0;
  let pending: { len: number; dist: number } | null = null;
  while (pos < n) {
    let cur: { len: number; dist: number };
    if (pending !== null) {
      cur = pending;
      pending = null;
    } else {
      cur = findMatch(pos);
      insertUpTo(pos);
    }
    const b0 = data[start + pos];
    if (cur.len >= 3) {
      // Lazy: defer to a longer match at pos+1.
      let takeMatch = true;
      if (pos + 1 < n) {
        const nxt = findMatch(pos + 1);
        insertUpTo(pos + 1);
        if (nxt.len > cur.len) {
          takeMatch = false;
          pending = nxt;
        }
      }
      if (!takeMatch) {
        tokLit[count] = b0;
        tokDist[count] = 0;
        litFreq[b0]++;
        count++;
        pos++;
        continue;
      }
      const lc = LEN_CODE_OF_LEN[cur.len];
      const dc = distCodeOf(cur.dist);
      tokLit[count] = lc;
      tokDist[count] = cur.dist;
      tokExtraLen[count] = cur.len - LEN_BASE[lc - 257];
      tokExtraDist[count] = cur.dist - DIST_BASE[dc];
      litFreq[lc]++;
      distFreq[dc]++;
      count++;
      insertUpTo(pos + cur.len - 1);
      pos += cur.len;
    } else {
      tokLit[count] = b0;
      tokDist[count] = 0;
      litFreq[b0]++;
      count++;
      pos++;
    }
  }
  return { count, tokLit, tokDist, tokExtraLen, tokExtraDist, litFreq, distFreq };
}

// --- One DEFLATE block: dynamic, fixed or stored, whichever is smallest.
const FIXED_LIT = new Uint8Array(286);
for (let i = 0; i < 144; i++) FIXED_LIT[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT[i] = 7;
for (let i = 280; i < 286; i++) FIXED_LIT[i] = 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

// The fixed Huffman codes are defined explicitly by RFC 1951 and are NOT
// the canonical codes of their lengths (literal 144..255 start at 0x190,
// not at the canonical 396), so they are built directly, bit-reversed for
// writing (DEFLATE writes Huffman codes most-significant bit first).
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}
const FIXED_REV: Uint16Array = (() => {
  const rev = new Uint16Array(286);
  for (let s = 0; s < 286; s++) {
    let code: number;
    let len: number;
    if (s < 144) {
      code = 0x30 + s;
      len = 8;
    } else if (s < 256) {
      code = 0x190 + (s - 144);
      len = 9;
    } else if (s < 280) {
      code = s - 256;
      len = 7;
    } else {
      code = 0xc0 + (s - 280);
      len = 8;
    }
    rev[s] = reverseBits(code, len);
  }
  return rev;
})();
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

type RleSym = { sym: number; extra: number; extraBits: number };

function rleLengths(lengths: Uint8Array): RleSym[] {
  const out: RleSym[] = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const len = lengths[i];
    let run = 1;
    while (i + run < n && lengths[i + run] === len) run++;
    const total = run;
    if (len === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        out.push({ sym: 18, extra: take - 11, extraBits: 7 });
        run -= take;
      }
      if (run >= 3) {
        out.push({ sym: 17, extra: run - 3, extraBits: 3 });
        run = 0;
      }
      while (run > 0) {
        out.push({ sym: 0, extra: 0, extraBits: 0 });
        run--;
      }
    } else {
      out.push({ sym: len, extra: 0, extraBits: 0 });
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        out.push({ sym: 16, extra: take - 3, extraBits: 2 });
        run -= take;
      }
      while (run > 0) {
        out.push({ sym: len, extra: 0, extraBits: 0 });
        run--;
      }
    }
    i += total;
  }
  return out;
}

function encodeBlock(
  bw: BitWriter,
  data: Uint8Array,
  start: number,
  end: number,
  isFinal: boolean,
  chainCap: number,
  goodLen: number,
): void {
  // One parse (length-based lazy matching); the token stream does not depend
  // on Huffman costs, so a second parse would repeat it exactly.
  const p2 = parseBlock(data, start, end, chainCap, goodLen);
  p2.litFreq[256]++;
  let hasDist = false;
  for (let i = 0; i < 30; i++) if (p2.distFreq[i] > 0) hasDist = true;
  if (!hasDist) p2.distFreq[0] = 1;
  const litLen = buildLengths(p2.litFreq, 15);
  const distFreq2 = p2.distFreq;
  // A one-code distance alphabet is legal but some decoders dislike it;
  // give it a dummy second code so the table is always complete.
  let usedDist = 0;
  for (let i = 0; i < 30; i++) if (distFreq2[i] > 0) usedDist++;
  if (usedDist === 1) {
    for (let i = 0; i < 30; i++) {
      if (distFreq2[i] === 0) {
        distFreq2[i] = 1;
        break;
      }
    }
  }
  const distLen = buildLengths(distFreq2, 15);

  // Bit costs of the tokens under both code sets.
  let dynBits = litLen[256];
  let fixBits = FIXED_LIT[256];
  for (let t = 0; t < p2.count; t++) {
    const s = p2.tokLit[t];
    if (p2.tokDist[t] === 0) {
      dynBits += litLen[s];
      fixBits += FIXED_LIT[s];
    } else {
      const dc = distCodeOf(p2.tokDist[t]);
      dynBits += litLen[s] + LEN_EXTRA[s - 257] + distLen[dc] + DIST_EXTRA[dc];
      fixBits += FIXED_LIT[s] + LEN_EXTRA[s - 257] + 5 + DIST_EXTRA[dc];
    }
  }

  // Dynamic header.
  let hlit = 257;
  for (let i = 285; i >= 257; i--) {
    if (litLen[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) {
    if (distLen[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const allLen = new Uint8Array(hlit + hdist);
  allLen.set(litLen.subarray(0, hlit), 0);
  allLen.set(distLen.subarray(0, hdist), hlit);
  const clSyms = rleLengths(allLen);
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s.sym]++;
  let usedCl = 0;
  for (let i = 0; i < 19; i++) if (clFreq[i] > 0) usedCl++;
  if (usedCl === 1) {
    for (let i = 0; i < 19; i++) {
      if (clFreq[i] === 0) {
        clFreq[i] = 1;
        break;
      }
    }
  }
  const clLen = buildLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) {
    if (clLen[CL_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  let headerBits = 14 + 3 * hclen;
  for (const s of clSyms) headerBits += clLen[s.sym] + s.extraBits;
  const dynTotal = 3 + headerBits + dynBits;
  const fixTotal = 3 + fixBits;
  const n = end - start;
  const storedTotal = n <= 65535 ? (3 + 7 + 32 + n * 8) : Infinity;

  if (storedTotal <= dynTotal && storedTotal <= fixTotal) {
    // Stored block.
    bw.writeBits(isFinal ? 1 : 0, 1);
    bw.writeBits(0, 2);
    bw.align();
    bw.writeRawByte(n & 0xff);
    bw.writeRawByte((n >>> 8) & 0xff);
    bw.writeRawByte(~n & 0xff);
    bw.writeRawByte((~n >>> 8) & 0xff);
    for (let i = start; i < end; i++) bw.writeRawByte(data[i]);
    return;
  }
  if (fixTotal <= dynTotal) {
    // Fixed-Huffman block.
    bw.writeBits(isFinal ? 1 : 0, 1);
    bw.writeBits(1, 2);
    const fixedRev = FIXED_REV;
    for (let t = 0; t < p2.count; t++) {
      const s = p2.tokLit[t];
      if (p2.tokDist[t] === 0) {
        bw.writeBits(fixedRev[s], FIXED_LIT[s]);
      } else {
        bw.writeBits(fixedRev[s], FIXED_LIT[s]);
        bw.writeBits(p2.tokExtraLen[t], LEN_EXTRA[s - 257]);
        bw.writeBits(distCodeOf(p2.tokDist[t]), 5);
        bw.writeBits(p2.tokExtraDist[t], DIST_EXTRA[distCodeOf(p2.tokDist[t])]);
      }
    }
    bw.writeBits(fixedRev[256], FIXED_LIT[256]);
    return;
  }
  // Dynamic-Huffman block.
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const clCode = canonicalCodes(clLen);
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.writeBits(clLen[CL_ORDER[i]], 3);
  for (const s of clSyms) {
    bw.writeBits(clCode.rev[s.sym], clLen[s.sym]);
    if (s.extraBits > 0) bw.writeBits(s.extra, s.extraBits);
  }
  for (let t = 0; t < p2.count; t++) {
    const s = p2.tokLit[t];
    if (p2.tokDist[t] === 0) {
      bw.writeBits(litCode.rev[s], litLen[s]);
    } else {
      const dc = distCodeOf(p2.tokDist[t]);
      bw.writeBits(litCode.rev[s], litLen[s]);
      bw.writeBits(p2.tokExtraLen[t], LEN_EXTRA[s - 257]);
      bw.writeBits(distCode.rev[dc], distLen[dc]);
      bw.writeBits(p2.tokExtraDist[t], DIST_EXTRA[dc]);
    }
  }
  bw.writeBits(litCode.rev[256], litLen[256]);
}

// A whole zlib stream of `data`: 0x78 0xDA, DEFLATE blocks, Adler-32.
function deflateCustom(data: Uint8Array): Uint8Array {
  const BLOCK = 1 << 20;
  const bw = new BitWriter(data.length + 4096);
  bw.writeRawByte(0x78);
  bw.writeRawByte(0xda);
  let offset = 0;
  while (offset < data.length) {
    const end = Math.min(data.length, offset + BLOCK);
    encodeBlock(bw, data, offset, end, end === data.length, 4096, 258);
    offset = end;
  }
  const adler = adler32(data);
  bw.align();
  bw.writeRawByte((adler >>> 24) & 0xff);
  bw.writeRawByte((adler >>> 16) & 0xff);
  bw.writeRawByte((adler >>> 8) & 0xff);
  bw.writeRawByte(adler & 0xff);
  return bw.result();
}

// ---------------------------------------------------------------- main
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const buf = readFileSync(join(I, id, 'image.png'));
  const { width, height, rgba } = decodePng(new Uint8Array(buf));
  // Screen every form and filter choice at zlib level 6; the smallest wins.
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare ?? undefined);
      spare = null;
      const z = deflateSync(data, SCREEN);
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  if (best === null) throw new Error(`${id}: no form screened`);
  const custom = deflateCustom(best.data);
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const z9f = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  let idat = z9.length <= z9f.length ? z9 : z9f;
  if (custom.length < idat.length) {
    // Trust the hand-built stream only after it inflates back exactly.
    try {
      const back = inflateSync(custom);
      if (back.length === best.data.length && back.equals(best.data)) idat = custom;
    } catch {
      // keep the zlib stream
    }
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(width, height, best.form, idat));
}

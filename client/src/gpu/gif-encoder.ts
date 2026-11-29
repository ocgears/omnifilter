// Pure TypeScript animated GIF89a encoder with zero external dependencies:
// median-cut color quantization (global or per-frame palette), optional 4x4
// Bayer ordered dithering, lazy 5-bit RGB lookup cache, and variable-width
// LZW compression (up to 12-bit codes with Clear code resets at 4096).

export interface GifFrame {
  width: number;
  height: number;
  rgba: Uint8ClampedArray | Uint8Array;
  delayMs: number;
}

export interface GifEncodeOptions {
  dither?: boolean;
  palette?: 'global' | 'frame';
  maxColors?: number;
  loop?: number;
}

// 4x4 Bayer ordered dithering matrix scaled to symmetric offsets in [-8, +8]
// (zero mean, peak-to-peak 16) so smooth gradients dither cleanly across
// adjacent palette levels without adding visible speckle to flat regions.
const BAYER_4X4_OFFSET = new Int8Array([-8, 1, -6, 3, 5, -4, 7, -2, -5, 4, -7, 2, 8, -1, 6, -3]);

// 5-bit per channel RGB lookup / histogram table size (32 * 32 * 32).
const LUT_SIZE = 32768;
// Target number of sampled pixels when building a palette across many frames.
const MAX_PALETTE_SAMPLES = 300_000;
// LZW open-addressed hash table size (power of 2, >= 2x max 4096 codes).
const LZW_TABLE_SIZE = 8192;
const LZW_TABLE_MASK = LZW_TABLE_SIZE - 1;
const LZW_MAX_CODE = 4096;

interface Palette {
  // Padded to tableLen * 3 bytes for writing to the GIF color table.
  rgb: Uint8Array;
  // Actual quantized color count (1..maxColors, <= tableLen).
  count: number;
  // Power-of-2 GIF table length (2..256).
  tableLen: number;
  // Packed GIF table size field (0..7), where tableLen = 1 << (sizeCode + 1).
  sizeCode: number;
  // GIF LZW Minimum Code Size: Math.max(2, sizeCode + 1), always in [2..8].
  minCodeSize: number;
  // Populated when all pixels in the sampled frame(s) fit in <= maxColors exact RGB values.
  exact: Map<number, number> | null;
}

interface ColorBox {
  start: number;
  end: number;
  count: number;
  minR: number;
  maxR: number;
  minG: number;
  maxG: number;
  minB: number;
  maxB: number;
  priority: number;
}

class ByteWriter {
  private buf: Uint8Array<ArrayBuffer>;
  private pos = 0;

  constructor(initialCapacity: number) {
    this.buf = new Uint8Array(Math.max(256, initialCapacity));
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < needed) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  byte(b: number): void {
    this.ensure(1);
    this.buf[this.pos++] = b & 0xff;
  }

  u16(v: number): void {
    this.ensure(2);
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
  }

  bytes(data: ArrayLike<number>, length = data.length): void {
    this.ensure(length);
    for (let i = 0; i < length; i++) {
      this.buf[this.pos + i] = data[i] & 0xff;
    }
    this.pos += length;
  }

  copyFrom(data: Uint8Array, length = data.length): void {
    this.ensure(length);
    this.buf.set(length === data.length ? data : data.subarray(0, length), this.pos);
    this.pos += length;
  }

  toUint8Array(): Uint8Array<ArrayBuffer> {
    return this.buf.slice(0, this.pos);
  }
}

interface QuantizerScratch {
  histCount: Uint32Array;
  histR: Uint32Array;
  histG: Uint32Array;
  histB: Uint32Array;
  sortCounts: Int32Array;
}

function createQuantizerScratch(): QuantizerScratch {
  return {
    histCount: new Uint32Array(LUT_SIZE),
    histR: new Uint32Array(LUT_SIZE),
    histG: new Uint32Array(LUT_SIZE),
    histB: new Uint32Array(LUT_SIZE),
    sortCounts: new Int32Array(256),
  };
}

function colorTableMetrics(colorCount: number): {
  tableLen: number;
  sizeCode: number;
  minCodeSize: number;
} {
  let bits = 1;
  while (1 << bits < Math.max(2, colorCount) && bits < 8) bits++;
  return {
    tableLen: 1 << bits,
    sizeCode: bits - 1,
    minCodeSize: Math.max(2, bits),
  };
}

function buildPalette(
  frames: readonly GifFrame[],
  maxColors: number,
  scratch: QuantizerScratch,
): Palette {
  let totalPixels = 0;
  for (let i = 0; i < frames.length; i++) {
    totalPixels += frames[i].width * frames[i].height;
  }
  const stride =
    totalPixels > MAX_PALETTE_SAMPLES ? Math.floor(totalPixels / MAX_PALETTE_SAMPLES) : 1;

  const { histCount, histR, histG, histB, sortCounts } = scratch;
  histCount.fill(0);
  histR.fill(0);
  histG.fill(0);
  histB.fill(0);

  let exactOverflow = stride > 1;
  const exactMap = new Map<number, number>();
  const exactColors: number[] = [];

  for (let fi = 0; fi < frames.length; fi++) {
    const { rgba, width, height } = frames[fi];
    const end = width * height * 4;
    const start = stride > 1 ? ((fi * 7) % stride) * 4 : 0;
    const step = stride * 4;

    for (let p = start; p < end; p += step) {
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];

      if (!exactOverflow) {
        const key24 = (r << 16) | (g << 8) | b;
        if (!exactMap.has(key24)) {
          if (exactColors.length < maxColors) {
            exactMap.set(key24, exactColors.length);
            exactColors.push(key24);
          } else {
            exactOverflow = true;
          }
        }
      }

      const bucket = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      histCount[bucket]++;
      histR[bucket] += r;
      histG[bucket] += g;
      histB[bucket] += b;
    }
  }

  // Exact fast path: every pixel's exact RGB color fits in the palette with zero error.
  if (!exactOverflow && exactColors.length > 0) {
    const count = exactColors.length;
    const { tableLen, sizeCode, minCodeSize } = colorTableMetrics(count);
    const rgb = new Uint8Array(tableLen * 3);
    for (let i = 0; i < count; i++) {
      const c = exactColors[i];
      const o = i * 3;
      rgb[o] = (c >>> 16) & 0xff;
      rgb[o + 1] = (c >>> 8) & 0xff;
      rgb[o + 2] = c & 0xff;
    }
    return { rgb, count, tableLen, sizeCode, minCodeSize, exact: exactMap };
  }

  // Gather non-empty 5-bit histogram buckets with their exact summed RGB channels.
  let bucketCount = 0;
  for (let i = 0; i < LUT_SIZE; i++) {
    if (histCount[i] > 0) bucketCount++;
  }

  const entryR = new Uint8Array(bucketCount);
  const entryG = new Uint8Array(bucketCount);
  const entryB = new Uint8Array(bucketCount);
  const entryCount = new Uint32Array(bucketCount);
  const entrySumR = new Uint32Array(bucketCount);
  const entrySumG = new Uint32Array(bucketCount);
  const entrySumB = new Uint32Array(bucketCount);

  let idx = 0;
  for (let i = 0; i < LUT_SIZE; i++) {
    const c = histCount[i];
    if (c === 0) continue;
    entryCount[idx] = c;
    entrySumR[idx] = histR[i];
    entrySumG[idx] = histG[i];
    entrySumB[idx] = histB[i];
    entryR[idx] = Math.round(histR[i] / c);
    entryG[idx] = Math.round(histG[i] / c);
    entryB[idx] = Math.round(histB[i] / c);
    idx++;
  }

  if (bucketCount <= maxColors) {
    const count = Math.max(1, bucketCount);
    const { tableLen, sizeCode, minCodeSize } = colorTableMetrics(count);
    const rgb = new Uint8Array(tableLen * 3);
    for (let i = 0; i < bucketCount; i++) {
      const o = i * 3;
      rgb[o] = entryR[i];
      rgb[o + 1] = entryG[i];
      rgb[o + 2] = entryB[i];
    }
    return { rgb, count, tableLen, sizeCode, minCodeSize, exact: null };
  }

  // Median-cut splitting on the compact histogram entries.
  const order = new Int32Array(bucketCount);
  for (let i = 0; i < bucketCount; i++) order[i] = i;
  const sortTmp = new Int32Array(bucketCount);

  const makeBox = (start: number, end: number): ColorBox => {
    let minR = 255;
    let maxR = 0;
    let minG = 255;
    let maxG = 0;
    let minB = 255;
    let maxB = 0;
    let count = 0;
    for (let i = start; i < end; i++) {
      const e = order[i];
      const r = entryR[e];
      const g = entryG[e];
      const b = entryB[e];
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (g < minG) minG = g;
      if (g > maxG) maxG = g;
      if (b < minB) minB = b;
      if (b > maxB) maxB = b;
      count += entryCount[e];
    }
    const maxRange = Math.max(maxR - minR, maxG - minG, maxB - minB);
    const priority = end - start > 1 && maxRange > 0 ? maxRange * Math.sqrt(count) : 0;
    return { start, end, count, minR, maxR, minG, maxG, minB, maxB, priority };
  };

  const boxes: ColorBox[] = [makeBox(0, bucketCount)];

  while (boxes.length < maxColors) {
    let bestIdx = -1;
    let bestPriority = 0;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].priority > bestPriority) {
        bestPriority = boxes[i].priority;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;

    const box = boxes[bestIdx];
    const rangeR = box.maxR - box.minR;
    const rangeG = box.maxG - box.minG;
    const rangeB = box.maxB - box.minB;

    let channel: Uint8Array;
    let minC: number;
    let maxC: number;
    if (rangeG >= rangeR && rangeG >= rangeB) {
      channel = entryG;
      minC = box.minG;
      maxC = box.maxG;
    } else if (rangeR >= rangeB) {
      channel = entryR;
      minC = box.minR;
      maxC = box.maxR;
    } else {
      channel = entryB;
      minC = box.minB;
      maxC = box.maxB;
    }

    // O(len + range) counting sort on the selected 8-bit channel.
    for (let c = minC; c <= maxC; c++) sortCounts[c] = 0;
    for (let i = box.start; i < box.end; i++) {
      sortCounts[channel[order[i]]]++;
    }
    let offset = 0;
    for (let c = minC; c <= maxC; c++) {
      const n = sortCounts[c];
      sortCounts[c] = offset;
      offset += n;
    }
    for (let i = box.start; i < box.end; i++) {
      const e = order[i];
      sortTmp[sortCounts[channel[e]]++] = e;
    }
    const len = box.end - box.start;
    for (let i = 0; i < len; i++) {
      order[box.start + i] = sortTmp[i];
    }

    // Split at weighted pixel-count median, keeping both halves non-empty.
    const half = box.count / 2;
    let acc = 0;
    let mid = box.start + 1;
    for (let i = box.start; i < box.end - 1; i++) {
      acc += entryCount[order[i]];
      mid = i + 1;
      if (acc >= half) break;
    }

    boxes[bestIdx] = makeBox(box.start, mid);
    boxes.push(makeBox(mid, box.end));
  }

  const count = boxes.length;
  const { tableLen, sizeCode, minCodeSize } = colorTableMetrics(count);
  const rgb = new Uint8Array(tableLen * 3);

  for (let i = 0; i < count; i++) {
    const box = boxes[i];
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let total = 0;
    for (let j = box.start; j < box.end; j++) {
      const e = order[j];
      sumR += entrySumR[e];
      sumG += entrySumG[e];
      sumB += entrySumB[e];
      total += entryCount[e];
    }
    const o = i * 3;
    rgb[o] = Math.round(sumR / total);
    rgb[o + 1] = Math.round(sumG / total);
    rgb[o + 2] = Math.round(sumB / total);
  }

  return { rgb, count, tableLen, sizeCode, minCodeSize, exact: null };
}

// Fast O(1) nearest-color mapper backed by a lazy 5-bit RGB LUT cache (32*32*32).
// Cells containing 2+ palette colors are flagged ambiguous (-2) and resolved
// with exact squared Euclidean RGB distance so close colors stay distinct.
class PaletteMapper {
  private readonly lut = new Int16Array(LUT_SIZE);
  private rgb: Uint8Array = new Uint8Array(0);
  private count = 0;
  private exact: Map<number, number> | null = null;

  bind(palette: Palette): void {
    this.rgb = palette.rgb;
    this.count = palette.count;
    this.exact = palette.exact;
    this.lut.fill(-1);

    if (this.count > 1) {
      const rgb = this.rgb;
      const lut = this.lut;
      for (let i = 0; i < this.count; i++) {
        const o = i * 3;
        const cell = ((rgb[o] >> 3) << 10) | ((rgb[o + 1] >> 3) << 5) | (rgb[o + 2] >> 3);
        lut[cell] = lut[cell] === -1 ? -3 : -2;
      }
      for (let i = 0; i < this.count; i++) {
        const o = i * 3;
        const cell = ((rgb[o] >> 3) << 10) | ((rgb[o + 1] >> 3) << 5) | (rgb[o + 2] >> 3);
        if (lut[cell] === -3) lut[cell] = -1;
      }
    }
  }

  private nearest(r: number, g: number, b: number): number {
    const rgb = this.rgb;
    const count = this.count;
    let best = 0;
    let bestDist = 0x7fffffff;
    for (let i = 0; i < count; i++) {
      const o = i * 3;
      const dr = r - rgb[o];
      const dg = g - rgb[o + 1];
      const db = b - rgb[o + 2];
      const dist = dr * dr + dg * dg + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
        if (dist === 0) break;
      }
    }
    return best;
  }

  mapFrame(frame: GifFrame, dither: boolean, out: Uint8Array): void {
    const { width, height, rgba } = frame;
    const pixelCount = width * height;

    if (this.count <= 1) {
      out.fill(0, 0, pixelCount);
      return;
    }

    if (!dither && this.exact !== null) {
      const exact = this.exact;
      for (let pi = 0, p = 0; pi < pixelCount; pi++, p += 4) {
        const r = rgba[p];
        const g = rgba[p + 1];
        const b = rgba[p + 2];
        const found = exact.get((r << 16) | (g << 8) | b);
        out[pi] = found !== undefined ? found : this.nearest(r, g, b);
      }
      return;
    }

    const lut = this.lut;

    if (!dither) {
      for (let pi = 0, p = 0; pi < pixelCount; pi++, p += 4) {
        const r = rgba[p];
        const g = rgba[p + 1];
        const b = rgba[p + 2];
        const r5 = r >> 3;
        const g5 = g >> 3;
        const b5 = b >> 3;
        const key = (r5 << 10) | (g5 << 5) | b5;
        let idx = lut[key];
        if (idx === -1) {
          idx = this.nearest((r5 << 3) | 4, (g5 << 3) | 4, (b5 << 3) | 4);
          lut[key] = idx;
        } else if (idx === -2) {
          idx = this.nearest(r, g, b);
        }
        out[pi] = idx;
      }
      return;
    }

    // 4x4 Bayer ordered dithering.
    let pi = 0;
    let p = 0;
    for (let y = 0; y < height; y++) {
      const rowOffset = (y & 3) << 2;
      for (let x = 0; x < width; x++) {
        const d = BAYER_4X4_OFFSET[rowOffset | (x & 3)];
        let r = rgba[p] + d;
        let g = rgba[p + 1] + d;
        let b = rgba[p + 2] + d;
        if (r < 0) r = 0;
        else if (r > 255) r = 255;
        if (g < 0) g = 0;
        else if (g > 255) g = 255;
        if (b < 0) b = 0;
        else if (b > 255) b = 255;

        const r5 = r >> 3;
        const g5 = g >> 3;
        const b5 = b >> 3;
        const key = (r5 << 10) | (g5 << 5) | b5;
        let idx = lut[key];
        if (idx === -1) {
          idx = this.nearest((r5 << 3) | 4, (g5 << 3) | 4, (b5 << 3) | 4);
          lut[key] = idx;
        } else if (idx === -2) {
          idx = this.nearest(r, g, b);
        }
        out[pi++] = idx;
        p += 4;
      }
    }
  }
}

interface LzwScratch {
  keys: Int32Array;
  vals: Int16Array;
  subBlock: Uint8Array;
}

function createLzwScratch(): LzwScratch {
  return {
    keys: new Int32Array(LZW_TABLE_SIZE),
    vals: new Int16Array(LZW_TABLE_SIZE),
    subBlock: new Uint8Array(256),
  };
}

// Standard GIF89a variable-width LZW encoder (2..8 bit minimum code size, up
// to 12-bit codes, emitting Clear codes when the dictionary reaches 4096).
function encodeLzw(
  indices: Uint8Array,
  pixelCount: number,
  minCodeSize: number,
  out: ByteWriter,
  scratch: LzwScratch,
): void {
  const { keys, vals, subBlock } = scratch;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  out.byte(minCodeSize);

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let codeLimit = 1 << codeSize;

  let bitBuf = 0;
  let bitCount = 0;
  let subLen = 0;

  const flushSubBlock = (): void => {
    if (subLen === 0) return;
    subBlock[0] = subLen;
    out.copyFrom(subBlock, subLen + 1);
    subLen = 0;
  };

  const emitCode = (code: number, width: number): void => {
    bitBuf |= code << bitCount;
    bitCount += width;
    while (bitCount >= 8) {
      subBlock[++subLen] = bitBuf & 0xff;
      bitBuf >>>= 8;
      bitCount -= 8;
      if (subLen === 255) flushSubBlock();
    }
  };

  keys.fill(-1);
  emitCode(clearCode, codeSize);

  if (pixelCount > 0) {
    let prefix = indices[0];

    for (let i = 1; i < pixelCount; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      let slot = Math.imul(key, 2654435761) >>> 19;
      let found = -1;

      while (true) {
        const existing = keys[slot];
        if (existing === -1) break;
        if (existing === key) {
          found = vals[slot];
          break;
        }
        slot = (slot + 1) & LZW_TABLE_MASK;
      }

      if (found !== -1) {
        prefix = found;
        continue;
      }

      emitCode(prefix, codeSize);

      if (nextCode < LZW_MAX_CODE) {
        keys[slot] = key;
        vals[slot] = nextCode;
        if (nextCode === codeLimit && codeSize < 12) {
          codeSize++;
          codeLimit = 1 << codeSize;
        }
        nextCode++;
      } else {
        emitCode(clearCode, codeSize);
        keys.fill(-1);
        codeSize = minCodeSize + 1;
        nextCode = eoiCode + 1;
        codeLimit = 1 << codeSize;
      }

      prefix = k;
    }

    // Emit the final prefix; if the decoder will advance past the current bit
    // width upon inserting the entry triggered by this code, bump before EOI.
    emitCode(prefix, codeSize);
    if (nextCode === codeLimit && codeSize < 12) {
      codeSize++;
    }
  }

  emitCode(eoiCode, codeSize);

  if (bitCount > 0) {
    subBlock[++subLen] = bitBuf & 0xff;
  }
  flushSubBlock();
  // Sub-block terminator.
  out.byte(0x00);
}

// GIF89a ASCII header + NETSCAPE2.0 application extension identifier.
const GIF89A_HEADER = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]; // "GIF89a"
const NETSCAPE_ID = 'NETSCAPE2.0';

export function encodeGif(
  frames: readonly GifFrame[],
  options?: GifEncodeOptions,
): Uint8Array<ArrayBuffer> {
  if (frames.length === 0) {
    throw new Error('Cannot encode a GIF with no frames.');
  }

  let screenWidth = 0;
  let screenHeight = 0;
  let maxFramePixels = 0;
  let totalPixels = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (
      !Number.isInteger(f.width) ||
      !Number.isInteger(f.height) ||
      f.width <= 0 ||
      f.height <= 0 ||
      f.width > 0xffff ||
      f.height > 0xffff
    ) {
      throw new Error(`Invalid GIF frame dimensions: ${f.width}x${f.height}`);
    }
    const pixels = f.width * f.height;
    if (f.rgba.length < pixels * 4) {
      throw new Error(
        `Frame ${i} RGBA buffer is too small: expected at least ${pixels * 4} bytes, got ${f.rgba.length}.`,
      );
    }
    if (f.width > screenWidth) screenWidth = f.width;
    if (f.height > screenHeight) screenHeight = f.height;
    if (pixels > maxFramePixels) maxFramePixels = pixels;
    totalPixels += pixels;
  }

  const maxColors = Math.max(2, Math.min(256, Math.floor(options?.maxColors ?? 256)));
  const dither = options?.dither ?? true;
  const paletteMode = options?.palette ?? 'global';
  const loop = options?.loop ?? 0;

  const quantScratch = createQuantizerScratch();
  const lzwScratch = createLzwScratch();
  const mapper = new PaletteMapper();
  const indices = new Uint8Array(maxFramePixels);

  const globalPalette =
    paletteMode === 'global' ? buildPalette(frames, maxColors, quantScratch) : null;
  if (globalPalette) mapper.bind(globalPalette);

  const out = new ByteWriter(Math.min(4_000_000, Math.max(1024, Math.floor(totalPixels / 2))));

  // 1. Header ("GIF89a")
  out.bytes(GIF89A_HEADER);

  // 2. Logical Screen Descriptor
  out.u16(screenWidth);
  out.u16(screenHeight);
  // Global color table flag + 8-bit color resolution (0x70) + table size code
  out.byte(globalPalette ? 0xf0 | globalPalette.sizeCode : 0x70);
  out.byte(0x00); // background color index
  out.byte(0x00); // pixel aspect ratio

  // 3. Global Color Table (if using global palette)
  if (globalPalette) {
    out.copyFrom(globalPalette.rgb);
  }

  // 4. NETSCAPE2.0 Application Extension for looping (0 = infinite; < 0 disables)
  if (Number.isFinite(loop) && loop >= 0) {
    const loopCount = Math.min(0xffff, Math.floor(loop));
    out.byte(0x21);
    out.byte(0xff);
    out.byte(NETSCAPE_ID.length);
    for (let i = 0; i < NETSCAPE_ID.length; i++) out.byte(NETSCAPE_ID.charCodeAt(i));
    out.byte(0x03);
    out.byte(0x01);
    out.u16(loopCount);
    out.byte(0x00);
  }

  // 5. Frames: Graphic Control Extension + Image Descriptor + [LCT] + LZW Image Data
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    const delayCs = Math.min(0xffff, Math.max(2, Math.round(frame.delayMs / 10)));

    // Graphic Control Extension
    out.byte(0x21);
    out.byte(0xf9);
    out.byte(0x04); // block size
    out.byte(0x04); // disposal = 1 (do not dispose), no user input, no transparency
    out.u16(delayCs);
    out.byte(0x00); // transparent color index
    out.byte(0x00); // block terminator

    let framePalette: Palette;
    let hasLocalTable = false;
    if (globalPalette) {
      framePalette = globalPalette;
    } else {
      framePalette = buildPalette([frame], maxColors, quantScratch);
      mapper.bind(framePalette);
      hasLocalTable = true;
    }

    // Image Descriptor
    out.byte(0x2c);
    out.u16(0); // left
    out.u16(0); // top
    out.u16(frame.width);
    out.u16(frame.height);
    out.byte(hasLocalTable ? 0x80 | framePalette.sizeCode : 0x00);

    // Local Color Table (if per-frame palette mode)
    if (hasLocalTable) {
      out.copyFrom(framePalette.rgb);
    }

    // Map RGBA pixels to palette indices and LZW-compress
    mapper.mapFrame(frame, dither, indices);
    encodeLzw(indices, frame.width * frame.height, framePalette.minCodeSize, out, lzwScratch);
  }

  // 6. GIF Trailer
  out.byte(0x3b);

  return out.toUint8Array();
}

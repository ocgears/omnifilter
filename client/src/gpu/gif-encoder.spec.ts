import { encodeGif, GifFrame } from './gif-encoder';

// Minimal strict GIF89a + variable-width LZW decoder used by tests to parse
// encoded bytes back into headers, extensions, palettes, indices, and RGB pixels.
interface DecodedFrame {
  left: number;
  top: number;
  width: number;
  height: number;
  delayCs: number;
  disposal: number;
  hasLocalColorTable: boolean;
  palette: Uint8Array;
  minCodeSize: number;
  clearCodeCount: number;
  indices: Uint8Array;
  rgb: Uint8Array;
}

interface DecodedGif {
  header: string;
  width: number;
  height: number;
  hasGlobalColorTable: boolean;
  globalColorTable: Uint8Array | null;
  loopCount: number | null;
  frames: DecodedFrame[];
}

function readSubBlocks(bytes: Uint8Array, offset: number): { data: Uint8Array; next: number } {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let pos = offset;
  while (pos < bytes.length) {
    const len = bytes[pos++];
    if (len === 0) {
      const merged = new Uint8Array(total);
      let cursor = 0;
      for (const chunk of chunks) {
        merged.set(chunk, cursor);
        cursor += chunk.length;
      }
      return { data: merged, next: pos };
    }
    if (pos + len > bytes.length) {
      throw new Error(`Truncated GIF sub-block at offset ${pos - 1}`);
    }
    chunks.push(bytes.subarray(pos, pos + len));
    total += len;
    pos += len;
  }
  throw new Error('Unterminated GIF sub-block sequence');
}

function decodeLzw(
  compressed: Uint8Array,
  minCodeSize: number,
  expectedPixels: number,
): { indices: Uint8Array; clearCodeCount: number } {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let codeLimit = 1 << codeSize;

  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4096);

  const reset = () => {
    for (let i = 0; i < clearCode; i++) {
      prefix[i] = -1;
      suffix[i] = i;
    }
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
    codeLimit = 1 << codeSize;
  };
  reset();

  let bitPos = 0;
  const readCode = (bits: number): number => {
    let value = 0;
    for (let b = 0; b < bits; b++) {
      const byteIdx = bitPos >> 3;
      if (byteIdx >= compressed.length) {
        throw new Error('Unexpected end of LZW bitstream');
      }
      const bit = (compressed[byteIdx] >>> (bitPos & 7)) & 1;
      value |= bit << b;
      bitPos++;
    }
    return value;
  };

  const out = new Uint8Array(expectedPixels);
  let outPos = 0;
  let prevCode = -1;
  let clearCodeCount = 0;

  while (true) {
    const code = readCode(codeSize);
    if (code === clearCode) {
      clearCodeCount++;
      reset();
      prevCode = -1;
      continue;
    }
    if (code === eoiCode) {
      break;
    }

    let inCode = code;
    let sp = 0;

    if (code >= nextCode) {
      if (code !== nextCode || prevCode === -1) {
        throw new Error(`Invalid LZW code ${code} (nextCode=${nextCode})`);
      }
      // KwKwK special case: first symbol of prevCode appended to prevCode string.
      let walk = prevCode;
      while (walk >= clearCode) walk = prefix[walk];
      stack[sp++] = suffix[walk];
      inCode = prevCode;
    }

    while (inCode >= clearCode) {
      stack[sp++] = suffix[inCode];
      inCode = prefix[inCode];
    }
    const firstChar = suffix[inCode];
    stack[sp++] = firstChar;

    while (sp > 0) {
      if (outPos >= expectedPixels) {
        throw new Error(`LZW output exceeded expected ${expectedPixels} pixels`);
      }
      out[outPos++] = stack[--sp];
    }

    if (prevCode !== -1 && nextCode < 4096) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = firstChar;
      nextCode++;
      if (nextCode === codeLimit && codeSize < 12) {
        codeSize++;
        codeLimit = 1 << codeSize;
      }
    }
    prevCode = code;
  }

  if (outPos !== expectedPixels) {
    throw new Error(`LZW decoded ${outPos} pixels, expected ${expectedPixels}`);
  }
  return { indices: out, clearCodeCount };
}

function decodeGif(bytes: Uint8Array): DecodedGif {
  if (bytes.length < 14) throw new Error('GIF too short');
  const header = String.fromCharCode(...bytes.subarray(0, 6));
  const width = bytes[6] | (bytes[7] << 8);
  const height = bytes[8] | (bytes[9] << 8);
  const packed = bytes[10];
  const hasGlobalColorTable = (packed & 0x80) !== 0;
  const gctLen = hasGlobalColorTable ? 1 << ((packed & 0x07) + 1) : 0;

  let pos = 13;
  let globalColorTable: Uint8Array | null = null;
  if (hasGlobalColorTable) {
    globalColorTable = bytes.slice(pos, pos + gctLen * 3);
    pos += gctLen * 3;
  }

  let loopCount: number | null = null;
  let pendingDelayCs = 0;
  let pendingDisposal = 0;
  const frames: DecodedFrame[] = [];

  while (pos < bytes.length) {
    const sentinel = bytes[pos++];
    if (sentinel === 0x3b) {
      if (pos !== bytes.length) {
        throw new Error(`Unexpected ${bytes.length - pos} trailing bytes after GIF trailer`);
      }
      return { header, width, height, hasGlobalColorTable, globalColorTable, loopCount, frames };
    }

    if (sentinel === 0x21) {
      const label = bytes[pos++];
      if (label === 0xf9) {
        const blockSize = bytes[pos++];
        if (blockSize !== 4) throw new Error(`Unexpected GCE block size ${blockSize}`);
        const gcePacked = bytes[pos++];
        pendingDisposal = (gcePacked >>> 2) & 0x07;
        pendingDelayCs = bytes[pos] | (bytes[pos + 1] << 8);
        pos += 2;
        pos++; // transparent color index
        if (bytes[pos++] !== 0) throw new Error('Missing GCE terminator');
      } else if (label === 0xff) {
        const appLen = bytes[pos++];
        const appId = String.fromCharCode(...bytes.subarray(pos, pos + appLen));
        pos += appLen;
        const { data, next } = readSubBlocks(bytes, pos);
        pos = next;
        if (appId === 'NETSCAPE2.0' && data.length >= 3 && data[0] === 1) {
          loopCount = data[1] | (data[2] << 8);
        }
      } else {
        const { next } = readSubBlocks(bytes, pos);
        pos = next;
      }
      continue;
    }

    if (sentinel === 0x2c) {
      const left = bytes[pos] | (bytes[pos + 1] << 8);
      const top = bytes[pos + 2] | (bytes[pos + 3] << 8);
      const fw = bytes[pos + 4] | (bytes[pos + 5] << 8);
      const fh = bytes[pos + 6] | (bytes[pos + 7] << 8);
      const imgPacked = bytes[pos + 8];
      pos += 9;

      const hasLocalColorTable = (imgPacked & 0x80) !== 0;
      let palette: Uint8Array;
      if (hasLocalColorTable) {
        const lctLen = 1 << ((imgPacked & 0x07) + 1);
        palette = bytes.slice(pos, pos + lctLen * 3);
        pos += lctLen * 3;
      } else if (globalColorTable) {
        palette = globalColorTable;
      } else {
        throw new Error('Frame has neither local nor global color table');
      }

      const minCodeSize = bytes[pos++];
      const { data: compressed, next } = readSubBlocks(bytes, pos);
      pos = next;

      const { indices, clearCodeCount } = decodeLzw(compressed, minCodeSize, fw * fh);
      const rgb = new Uint8Array(fw * fh * 3);
      for (let i = 0; i < indices.length; i++) {
        const po = indices[i] * 3;
        const ro = i * 3;
        rgb[ro] = palette[po];
        rgb[ro + 1] = palette[po + 1];
        rgb[ro + 2] = palette[po + 2];
      }

      frames.push({
        left,
        top,
        width: fw,
        height: fh,
        delayCs: pendingDelayCs,
        disposal: pendingDisposal,
        hasLocalColorTable,
        palette,
        minCodeSize,
        clearCodeCount,
        indices,
        rgb,
      });
      pendingDelayCs = 0;
      pendingDisposal = 0;
      continue;
    }

    throw new Error(`Unexpected GIF block introducer 0x${sentinel.toString(16)} at ${pos - 1}`);
  }

  throw new Error('Missing GIF trailer 0x3b');
}

function solidFrame(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  delayMs = 100,
): GifFrame {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = 255;
  }
  return { width, height, rgba, delayMs };
}

function rgbRmse(expectedRgba: Uint8Array | Uint8ClampedArray, decodedRgb: Uint8Array): number {
  const pixels = decodedRgb.length / 3;
  let sumSq = 0;
  for (let i = 0; i < pixels; i++) {
    const dr = expectedRgba[i * 4] - decodedRgb[i * 3];
    const dg = expectedRgba[i * 4 + 1] - decodedRgb[i * 3 + 1];
    const db = expectedRgba[i * 4 + 2] - decodedRgb[i * 3 + 2];
    sumSq += dr * dr + dg * dg + db * db;
  }
  return Math.sqrt(sumSq / (pixels * 3));
}

describe('encodeGif', () => {
  it('encodes a solid-color frame with valid GIF89a structure and exact round-trip pixels', () => {
    const frame = solidFrame(16, 12, 42, 137, 211, 120);
    const bytes = encodeGif([frame]);
    expect(bytes[bytes.length - 1]).toBe(0x3b);

    const gif = decodeGif(bytes);
    expect(gif.header).toBe('GIF89a');
    expect(gif.width).toBe(16);
    expect(gif.height).toBe(12);
    expect(gif.hasGlobalColorTable).toBe(true);
    expect(gif.loopCount).toBe(0);
    expect(gif.frames).toHaveLength(1);

    const decoded = gif.frames[0];
    expect(decoded.delayCs).toBe(12);
    expect(decoded.minCodeSize).toBe(2);
    expect(decoded.indices.every((idx) => idx === 0)).toBe(true);
    for (let i = 0; i < decoded.rgb.length; i += 3) {
      expect([decoded.rgb[i], decoded.rgb[i + 1], decoded.rgb[i + 2]]).toEqual([42, 137, 211]);
    }
  });

  it('preserves exact multi-color images including colors within the same 5-bit RGB cell', () => {
    const colors: [number, number, number][] = [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [255, 255, 0],
      [100, 100, 100],
      [102, 100, 100], // shares 5-bit cell (12, 12, 12) with [100, 100, 100]
      [25, 200, 180],
      [10, 20, 30],
    ];
    const width = 32;
    const height = 16;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const [r, g, b] = colors[(x + y * 3) % colors.length];
        const o = (y * width + x) * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = 255;
      }
    }

    const gif = decodeGif(encodeGif([{ width, height, rgba, delayMs: 80 }], { dither: false }));
    expect(gif.frames).toHaveLength(1);
    const decoded = gif.frames[0].rgb;
    for (let i = 0; i < width * height; i++) {
      expect([decoded[i * 3], decoded[i * 3 + 1], decoded[i * 3 + 2]]).toEqual([
        rgba[i * 4],
        rgba[i * 4 + 1],
        rgba[i * 4 + 2],
      ]);
    }
  });

  it('applies 4x4 Bayer ordered dithering on smooth gradients when enabled', () => {
    const width = 128;
    const height = 32;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const v = Math.round((x / (width - 1)) * 255);
        const o = (y * width + x) * 4;
        rgba[o] = v;
        rgba[o + 1] = v;
        rgba[o + 2] = Math.round(255 - v * 0.5);
        rgba[o + 3] = 255;
      }
    }
    const frame: GifFrame = { width, height, rgba, delayMs: 100 };

    const flat = decodeGif(encodeGif([frame], { dither: false, maxColors: 16 })).frames[0];
    const dithered = decodeGif(encodeGif([frame], { dither: true, maxColors: 16 })).frames[0];

    // Without dithering, every column is uniform across rows (hard banding).
    let flatVerticalDiffs = 0;
    let ditherVerticalDiffs = 0;
    for (let y = 1; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (flat.indices[y * width + x] !== flat.indices[x]) flatVerticalDiffs++;
        if (dithered.indices[y * width + x] !== dithered.indices[x]) ditherVerticalDiffs++;
      }
    }
    expect(flatVerticalDiffs).toBe(0);
    expect(ditherVerticalDiffs).toBeGreaterThan(200);

    // Local 4x4 block average of the dithered output should track the gradient accurately.
    expect(rgbRmse(rgba, flat.rgb)).toBeLessThan(12);
    expect(rgbRmse(rgba, dithered.rgb)).toBeLessThan(14);
    let maxBlockMeanErr = 0;
    for (let by = 0; by < height; by += 4) {
      for (let bx = 0; bx < width; bx += 4) {
        let srcSum = 0;
        let ditSum = 0;
        for (let dy = 0; dy < 4; dy++) {
          for (let dx = 0; dx < 4; dx++) {
            const p = (by + dy) * width + (bx + dx);
            srcSum += rgba[p * 4];
            ditSum += dithered.rgb[p * 3];
          }
        }
        maxBlockMeanErr = Math.max(maxBlockMeanErr, Math.abs(srcSum - ditSum) / 16);
      }
    }
    expect(maxBlockMeanErr).toBeLessThan(16);
  });

  it('handles LZW dictionary overflow (> 4096 codes) with Clear resets across frames', () => {
    // High-entropy deterministic pseudo-random pixels guarantee > 4096 distinct
    // LZW dictionary entries inside a single frame, forcing Clear code resets.
    const width = 128;
    const height = 128;
    const makeNoiseFrame = (seed: number, delayMs: number): GifFrame => {
      const rgba = new Uint8Array(width * height * 4);
      let state = seed >>> 0;
      for (let i = 0; i < width * height; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const o = i * 4;
        rgba[o] = (state >>> 24) & 0xff;
        rgba[o + 1] = (state >>> 16) & 0xff;
        rgba[o + 2] = (state >>> 8) & 0xff;
        rgba[o + 3] = 255;
      }
      return { width, height, rgba, delayMs };
    };

    const frames = [makeNoiseFrame(1, 50), makeNoiseFrame(2, 83), makeNoiseFrame(3, 150)];
    const bytes = encodeGif(frames, { dither: false, maxColors: 256 });
    const gif = decodeGif(bytes);

    expect(gif.frames).toHaveLength(3);
    expect(gif.frames.map((f) => f.delayCs)).toEqual([5, 8, 15]);

    for (let i = 0; i < frames.length; i++) {
      const decoded = gif.frames[i];
      // Initial Clear code plus at least one dictionary-overflow Clear reset.
      expect(decoded.clearCodeCount).toBeGreaterThanOrEqual(2);
      expect(decoded.indices.length).toBe(width * height);
      expect(rgbRmse(frames[i].rgba, decoded.rgb)).toBeLessThan(28);
    }
  });

  it('synchronizes LZW bit-width boundaries cleanly right before EOI', () => {
    // Test every small length from 1 to 64 pixels across 2-color and 4-color
    // patterns so EOF hits exact power-of-2 LZW code-width transitions.
    const palette: [number, number, number][] = [
      [0, 0, 0],
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
    ];
    for (let len = 1; len <= 64; len++) {
      const rgba = new Uint8Array(len * 4);
      for (let i = 0; i < len; i++) {
        const [r, g, b] = palette[(i * 7 + (i >> 2)) & 3];
        rgba[i * 4] = r;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = b;
        rgba[i * 4 + 3] = 255;
      }
      const bytes = encodeGif([{ width: len, height: 1, rgba, delayMs: 20 }], { dither: false });
      const gif = decodeGif(bytes);
      const rgb = gif.frames[0].rgb;
      for (let i = 0; i < len; i++) {
        expect([rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]]).toEqual([
          rgba[i * 4],
          rgba[i * 4 + 1],
          rgba[i * 4 + 2],
        ]);
      }
    }
  });

  it('supports both global and per-frame palettes with dedicated local color tables', () => {
    const width = 32;
    const height = 32;

    // Frame 1 spans rich reds/oranges; Frame 2 spans rich blues/teals.
    const frame1Rgba = new Uint8Array(width * height * 4);
    const frame2Rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        frame1Rgba[o] = 128 + x * 4;
        frame1Rgba[o + 1] = y * 8;
        frame1Rgba[o + 2] = (x + y) * 2;
        frame1Rgba[o + 3] = 255;

        frame2Rgba[o] = (x + y) * 2;
        frame2Rgba[o + 1] = y * 8;
        frame2Rgba[o + 2] = 128 + x * 4;
        frame2Rgba[o + 3] = 255;
      }
    }
    const frames: GifFrame[] = [
      { width, height, rgba: frame1Rgba, delayMs: 100 },
      { width, height, rgba: frame2Rgba, delayMs: 100 },
    ];

    const globalGif = decodeGif(
      encodeGif(frames, { palette: 'global', maxColors: 32, dither: false }),
    );
    const frameGif = decodeGif(
      encodeGif(frames, { palette: 'frame', maxColors: 32, dither: false }),
    );

    expect(globalGif.hasGlobalColorTable).toBe(true);
    expect(globalGif.frames.every((f) => !f.hasLocalColorTable)).toBe(true);

    expect(frameGif.hasGlobalColorTable).toBe(false);
    expect(frameGif.frames.every((f) => f.hasLocalColorTable)).toBe(true);

    // Per-frame local palettes dedicate all 32 entries to each frame's gamut.
    const globalErr =
      rgbRmse(frame1Rgba, globalGif.frames[0].rgb) + rgbRmse(frame2Rgba, globalGif.frames[1].rgb);
    const frameErr =
      rgbRmse(frame1Rgba, frameGif.frames[0].rgb) + rgbRmse(frame2Rgba, frameGif.frames[1].rgb);
    expect(frameErr).toBeLessThan(globalErr);
  });

  it('respects loop count and minimum 20ms (2cs) frame delay clamping', () => {
    const f1 = solidFrame(4, 4, 255, 0, 0, 5); // clamps to 2cs
    const f2 = solidFrame(4, 4, 0, 255, 0, 250); // 25cs

    const looped = decodeGif(encodeGif([f1, f2], { loop: 3 }));
    expect(looped.loopCount).toBe(3);
    expect(looped.frames.map((f) => f.delayCs)).toEqual([2, 25]);

    const once = decodeGif(encodeGif([f1], { loop: -1 }));
    expect(once.loopCount).toBeNull();
  });

  it('rejects empty frames and invalid frame inputs', () => {
    expect(() => encodeGif([])).toThrow(/no frames/i);
    expect(() =>
      encodeGif([{ width: 0, height: 10, rgba: new Uint8Array(0), delayMs: 50 }]),
    ).toThrow(/invalid/i);
    expect(() =>
      encodeGif([{ width: 4, height: 4, rgba: new Uint8Array(12), delayMs: 50 }]),
    ).toThrow(/too small/i);
  });

  it('encodes a 480x360 x 30-frame animation into a compact, valid GIF89a', () => {
    const width = 480;
    const height = 360;
    const base = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        base[o] = (x * 255) / width;
        base[o + 1] = (y * 255) / height;
        base[o + 2] = ((x + y) * 128) / (width + height);
        base[o + 3] = 255;
      }
    }
    const frames: GifFrame[] = Array.from({ length: 30 }, (_, i) => {
      const rgba = new Uint8Array(base);
      // Small moving band so each frame differs slightly.
      const row = (i * 10) % height;
      for (let x = 0; x < width; x++) {
        const o = (row * width + x) * 4;
        rgba[o] = 255;
        rgba[o + 1] = 255;
        rgba[o + 2] = 0;
      }
      return { width, height, rgba, delayMs: 83 };
    });

    const bytes = encodeGif(frames, { palette: 'global', dither: true });

    expect(bytes[0]).toBe(0x47); // 'G'
    expect(bytes[bytes.length - 1]).toBe(0x3b);
    // Compressed GIF should be substantially smaller than the raw indexed pixels.
    expect(bytes.length).toBeGreaterThan(1024);
    expect(bytes.length).toBeLessThan(width * height * frames.length);
  });
});

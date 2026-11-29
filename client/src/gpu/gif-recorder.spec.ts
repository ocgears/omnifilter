import { encodeGif, GifEncodeOptions, GifFrame } from './gif-encoder';
import { GifRecorder } from './gif-recorder';

// Creates a fake HTMLCanvasElement tagged with a solid RGB color and installs
// a mock 2D context on newly created scratch canvases so GifRecorder.capture()
// can be tested deterministically in jsdom without a native canvas backend.
interface ColorCanvas extends HTMLCanvasElement {
  __fillColor?: [number, number, number];
}

function colorCanvas(width: number, height: number, rgb: [number, number, number]): ColorCanvas {
  const canvas = document.createElement('canvas') as ColorCanvas;
  canvas.width = width;
  canvas.height = height;
  canvas.__fillColor = rgb;
  return canvas;
}

function mockScratchCanvasContext() {
  const drawCalls: { width: number; height: number; source: ColorCanvas }[] = [];
  const clearCalls: { width: number; height: number }[] = [];
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  let lastColor: [number, number, number] = [0, 0, 0];

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    type: string,
  ) {
    if (type !== '2d') return null;
    const ctx = {
      imageSmoothingQuality: 'low',
      clearRect(_x: number, _y: number, w: number, h: number) {
        clearCalls.push({ width: w, height: h });
      },
      drawImage(source: ColorCanvas, _dx: number, _dy: number, dw: number, dh: number) {
        drawCalls.push({ width: dw, height: dh, source });
        lastColor = source.__fillColor ?? [0, 0, 0];
      },
      getImageData(_sx: number, _sy: number, sw: number, sh: number) {
        const data = new Uint8ClampedArray(sw * sh * 4);
        for (let i = 0; i < data.length; i += 4) {
          data[i] = lastColor[0];
          data[i + 1] = lastColor[1];
          data[i + 2] = lastColor[2];
          data[i + 3] = 255;
        }
        return { data, width: sw, height: sh } as ImageData;
      },
    };
    return ctx as unknown as CanvasRenderingContext2D;
  } as typeof origGetContext);

  return { drawCalls, clearCalls };
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

// Minimal reader for Global Color Table entries and frame count from GIF bytes.
function inspectGifSummary(bytes: Uint8Array): {
  header: string;
  width: number;
  height: number;
  trailer: number;
  gctColors: [number, number, number][];
  frameCount: number;
} {
  const header = String.fromCharCode(...bytes.subarray(0, 6));
  const width = bytes[6] | (bytes[7] << 8);
  const height = bytes[8] | (bytes[9] << 8);
  const packed = bytes[10];
  const gctLen = (packed & 0x80) !== 0 ? 1 << ((packed & 0x07) + 1) : 0;
  const gctColors: [number, number, number][] = [];
  let pos = 13;
  for (let i = 0; i < gctLen; i++) {
    gctColors.push([bytes[pos], bytes[pos + 1], bytes[pos + 2]]);
    pos += 3;
  }

  let frameCount = 0;
  while (pos < bytes.length) {
    const b = bytes[pos++];
    if (b === 0x3b) break;
    if (b === 0x21) {
      const label = bytes[pos++];
      if (label === 0xf9) {
        pos += 6;
      } else {
        const blockLen = bytes[pos++];
        pos += blockLen;
        while (bytes[pos] !== 0) pos += bytes[pos] + 1;
        pos++;
      }
    } else if (b === 0x2c) {
      frameCount++;
      const imgPacked = bytes[pos + 8];
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        const lctLen = 1 << ((imgPacked & 0x07) + 1);
        pos += lctLen * 3;
      }
      pos++; // LZW min code size
      while (bytes[pos] !== 0) pos += bytes[pos] + 1;
      pos++;
    }
  }

  return { header, width, height, trailer: bytes[bytes.length - 1], gctColors, frameCount };
}

describe('GifRecorder', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses sensible defaults and throttles captures to the configured FPS', () => {
    mockScratchCanvasContext();
    const recorder = new GifRecorder({ fps: 10, maxDurationMs: 2000 });
    expect(recorder.maxWidth).toBe(480);
    expect(recorder.maxFrames).toBe(20);

    const canvas = colorCanvas(16, 12, [200, 100, 50]);

    expect(recorder.shouldCapture(0)).toBe(true);
    expect(recorder.capture(canvas, 0)).toBe(true);
    expect(recorder.frameCount).toBe(1);

    // Within 100ms interval -> skipped.
    expect(recorder.shouldCapture(50)).toBe(false);
    expect(recorder.capture(canvas, 50)).toBe(false);
    expect(recorder.capture(canvas, 99)).toBe(false);
    expect(recorder.frameCount).toBe(1);

    // At 100ms -> accepted.
    expect(recorder.shouldCapture(100)).toBe(true);
    expect(recorder.capture(canvas, 100)).toBe(true);
    expect(recorder.frameCount).toBe(2);
    expect(recorder.durationMs).toBe(200);
  });

  it('evicts the oldest frames when the ring buffer reaches capacity', async () => {
    mockScratchCanvasContext();
    const recorder = new GifRecorder({ fps: 10, maxDurationMs: 300, dither: false });
    expect(recorder.maxFrames).toBe(3);

    const palette: [number, number, number][] = [
      [255, 0, 0], // evicted
      [0, 255, 0], // evicted
      [0, 0, 255], // kept
      [255, 255, 0], // kept
      [0, 255, 255], // kept
    ];
    palette.forEach((rgb, i) => {
      expect(recorder.capture(colorCanvas(8, 8, rgb), i * 100)).toBe(true);
    });

    expect(recorder.frameCount).toBe(3);
    expect(recorder.durationMs).toBe(300);

    const result = await recorder.encode();
    expect(result.blob).toBeInstanceOf(Blob);
    expect(result.blob.type).toBe('image/gif');
    expect(result.frameCount).toBe(3);
    expect(result.width).toBe(8);
    expect(result.height).toBe(8);
    expect(result.durationMs).toBe(300);
    expect(result.encodeMs).toBeGreaterThanOrEqual(0);

    const summary = inspectGifSummary(await readBlobBytes(result.blob));
    expect(summary.header).toBe('GIF89a');
    expect(summary.trailer).toBe(0x3b);
    expect(summary.frameCount).toBe(3);
    // Only the last 3 frame colors should appear in the Global Color Table.
    const present = summary.gctColors.map((c) => c.join(','));
    expect(present).not.toContain('255,0,0');
    expect(present).not.toContain('0,255,0');
    expect(present).toContain('0,0,255');
    expect(present).toContain('255,255,0');
    expect(present).toContain('0,255,255');
  });

  it('downscales canvases wider than maxWidth with even aspect-preserved sizes', async () => {
    const { drawCalls } = mockScratchCanvasContext();
    const recorder = new GifRecorder({ maxWidth: 480, fps: 10 });

    const big = colorCanvas(960, 720, [10, 120, 240]);
    expect(recorder.capture(big, 0)).toBe(true);
    expect(drawCalls).toHaveLength(1);
    expect(drawCalls[0].width).toBe(480);
    expect(drawCalls[0].height).toBe(360);

    const result = await recorder.encode();
    expect(result.width).toBe(480);
    expect(result.height).toBe(360);

    // Odd source height scales to an even height close to the aspect ratio.
    const odd = colorCanvas(768, 513, [20, 30, 40]);
    recorder.clear();
    expect(recorder.capture(odd, 0)).toBe(true);
    expect(drawCalls[1].width).toBe(480);
    expect(drawCalls[1].height).toBe(322);
    expect(drawCalls[1].height % 2).toBe(0);
  });

  it('supports direct RGBA capture with downscaling for WebGPU frame readback', async () => {
    const recorder = new GifRecorder({ maxWidth: 8, fps: 10, maxDurationMs: 500, dither: false });
    const src = new Uint8Array(16 * 12 * 4);
    for (let i = 0; i < src.length; i += 4) {
      src[i] = 180;
      src[i + 1] = 60;
      src[i + 2] = 90;
      src[i + 3] = 255;
    }

    expect(recorder.captureRgba(src, 16, 12, 0)).toBe(true);
    expect(recorder.captureRgba(src, 16, 12, 40)).toBe(false); // throttled
    expect(recorder.captureRgba(src, 16, 12, 100)).toBe(true);
    expect(recorder.frameCount).toBe(2);

    const result = await recorder.encode();
    expect(result.width).toBe(8);
    expect(result.height).toBe(6);
    expect(result.blob.type).toBe('image/gif');

    const summary = inspectGifSummary(await readBlobBytes(result.blob));
    expect(summary.width).toBe(8);
    expect(summary.height).toBe(6);
    expect(summary.frameCount).toBe(2);
    expect(summary.gctColors[0]).toEqual([180, 60, 90]);
  });

  it('uses a Web Worker with transferable buffers and falls back on Worker errors', async () => {
    mockScratchCanvasContext();
    const origWorker = globalThis.Worker;

    try {
      // 1. Successful Web Worker path
      const postedTransfers: Transferable[][] = [];
      let terminated = 0;

      class FakeWorker {
        protected listeners = new Map<string, Set<(e: unknown) => void>>();
        addEventListener(type: string, fn: (e: unknown) => void) {
          let set = this.listeners.get(type);
          if (!set) {
            set = new Set();
            this.listeners.set(type, set);
          }
          set.add(fn);
        }
        removeEventListener(type: string, fn: (e: unknown) => void) {
          this.listeners.get(type)?.delete(fn);
        }
        postMessage(
          data: { id: number; frames: GifFrame[]; options?: GifEncodeOptions },
          transfer?: Transferable[],
        ) {
          postedTransfers.push(transfer ?? []);
          const bytes = encodeGif(data.frames, data.options);
          queueMicrotask(() => {
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: { id: data.id, bytes } });
            }
          });
        }
        terminate() {
          terminated++;
        }
      }

      (globalThis as { Worker?: unknown }).Worker = FakeWorker;
      const recorder = new GifRecorder({ fps: 10 });
      recorder.capture(colorCanvas(8, 6, [12, 34, 56]), 0);
      const first = await recorder.encode();
      expect(first.blob.type).toBe('image/gif');
      expect(postedTransfers).toHaveLength(1);
      expect(postedTransfers[0]).toHaveLength(1);

      // Ring buffer stays intact if encoded a second time.
      const second = await recorder.encode({ palette: 'frame' });
      expect(second.frameCount).toBe(1);
      expect(second.blob.size).toBeGreaterThan(0);

      recorder.destroy();
      expect(terminated).toBe(1);

      // 2. Worker emits an error event -> falls back cleanly to in-process encodeGif
      class FailingWorker extends FakeWorker {
        override postMessage() {
          queueMicrotask(() => {
            for (const fn of this.listeners.get('error') ?? []) {
              fn(new Event('error'));
            }
          });
        }
      }

      (globalThis as { Worker?: unknown }).Worker = FailingWorker;
      const fallbackRecorder = new GifRecorder({ fps: 10 });
      fallbackRecorder.capture(colorCanvas(8, 6, [99, 88, 77]), 0);
      const fallbackResult = await fallbackRecorder.encode();
      expect(fallbackResult.blob.type).toBe('image/gif');
      const summary = inspectGifSummary(await readBlobBytes(fallbackResult.blob));
      expect(summary.header).toBe('GIF89a');
      expect(summary.frameCount).toBe(1);
      fallbackRecorder.destroy();
    } finally {
      (globalThis as { Worker?: unknown }).Worker = origWorker;
    }
  });

  it('clears buffered frames, resets on dimension changes, and rejects after destroy', async () => {
    const { clearCalls } = mockScratchCanvasContext();
    const recorder = new GifRecorder({ fps: 10 });

    await expect(recorder.encode()).rejects.toThrow(/no frames/i);

    recorder.capture(colorCanvas(16, 12, [10, 20, 30]), 0);
    expect(recorder.frameCount).toBe(1);
    expect(clearCalls).toEqual([{ width: 16, height: 12 }]);

    // Switching canvas dimensions mid-recording resets cleanly to the new size.
    recorder.capture(colorCanvas(24, 18, [40, 50, 60]), 100);
    expect(recorder.frameCount).toBe(1);
    const res = await recorder.encode();
    expect(res.width).toBe(24);
    expect(res.height).toBe(18);

    recorder.clear();
    expect(recorder.frameCount).toBe(0);
    expect(recorder.durationMs).toBe(0);

    recorder.destroy();
    expect(recorder.capture(colorCanvas(16, 12, [1, 2, 3]), 200)).toBe(false);
    await expect(recorder.encode()).rejects.toThrow(/destroyed/i);
  });
});

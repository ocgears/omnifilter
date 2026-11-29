// Ring-buffer canvas frame recorder that throttles captures to a target FPS,
// downscales frames to a capped width, and encodes an animated GIF89a via
// gif-encoder.worker.ts (falling back to in-process encodeGif where Web
// Workers are unavailable).
import { encodeGif, GifEncodeOptions, GifFrame } from './gif-encoder';

export interface GifRecorderOptions {
  maxWidth?: number;
  fps?: number;
  maxDurationMs?: number;
  dither?: boolean;
  palette?: 'global' | 'frame';
}

export interface GifRecordingResult {
  blob: Blob;
  width: number;
  height: number;
  frameCount: number;
  durationMs: number;
  encodeMs: number;
}

interface BufferedFrame {
  width: number;
  height: number;
  rgba: Uint8Array<ArrayBuffer>;
  timestampMs: number;
  delayMs: number;
}

interface WorkerResponse {
  id: number;
  bytes?: Uint8Array<ArrayBuffer>;
  error?: string;
}

interface PendingJob {
  resolve: (bytes: Uint8Array<ArrayBuffer>) => void;
  reject: (err: Error) => void;
  fallback: () => void;
}

const DEFAULT_MAX_WIDTH = 480;
const DEFAULT_FPS = 12;
const DEFAULT_MAX_DURATION_MS = 4000;
const MIN_FRAME_DELAY_MS = 20;
const MAX_FRAME_DELAY_MS = 2000;

function nowTimestamp(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function scaledDimensions(
  srcWidth: number,
  srcHeight: number,
  maxWidth: number,
): { width: number; height: number } {
  if (srcWidth <= maxWidth) {
    return { width: srcWidth, height: srcHeight };
  }
  const width = maxWidth >= 2 ? maxWidth & ~1 : 1;
  const rawHeight = Math.round((srcHeight * width) / srcWidth);
  const height = rawHeight >= 2 ? Math.max(2, Math.round(rawHeight / 2) * 2) : 1;
  return { width, height };
}

function resampleRgba(
  src: Uint8ClampedArray | Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array<ArrayBuffer> {
  if (srcWidth === dstWidth && srcHeight === dstHeight) {
    const out = new Uint8Array(dstWidth * dstHeight * 4);
    out.set(src.subarray(0, out.length));
    return out;
  }

  const out = new Uint8Array(dstWidth * dstHeight * 4);
  const xRatio = srcWidth / dstWidth;
  const yRatio = srcHeight / dstHeight;

  for (let y = 0; y < dstHeight; y++) {
    const sy = (y + 0.5) * yRatio - 0.5;
    const y0 = Math.max(0, Math.min(srcHeight - 1, Math.floor(sy)));
    const y1 = Math.min(srcHeight - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    const iy = 1 - fy;
    const row0 = y0 * srcWidth * 4;
    const row1 = y1 * srcWidth * 4;

    for (let x = 0; x < dstWidth; x++) {
      const sx = (x + 0.5) * xRatio - 0.5;
      const x0 = Math.max(0, Math.min(srcWidth - 1, Math.floor(sx)));
      const x1 = Math.min(srcWidth - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const ix = 1 - fx;

      const w00 = ix * iy;
      const w10 = fx * iy;
      const w01 = ix * fy;
      const w11 = fx * fy;

      const i00 = row0 + x0 * 4;
      const i10 = row0 + x1 * 4;
      const i01 = row1 + x0 * 4;
      const i11 = row1 + x1 * 4;
      const di = (y * dstWidth + x) * 4;

      out[di] = Math.round(src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11);
      out[di + 1] = Math.round(
        src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11,
      );
      out[di + 2] = Math.round(
        src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11,
      );
      out[di + 3] = Math.round(
        src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11,
      );
    }
  }
  return out;
}

export class GifRecorder {
  readonly maxWidth: number;
  readonly fps: number;
  readonly maxDurationMs: number;
  readonly maxFrames: number;
  private readonly dither: boolean;
  private readonly palette: 'global' | 'frame';
  private readonly frameIntervalMs: number;

  private readonly ring: (BufferedFrame | undefined)[];
  private head = 0;
  private count = 0;
  private lastCaptureMs: number | null = null;

  private scratch: HTMLCanvasElement | OffscreenCanvas | null = null;
  private scratchCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

  private worker: Worker | null = null;
  private workerFailed = false;
  private nextJobId = 1;
  private readonly pending = new Map<number, PendingJob>();
  private destroyed = false;

  constructor(options: GifRecorderOptions = {}) {
    this.maxWidth = Math.max(1, Math.round(options.maxWidth ?? DEFAULT_MAX_WIDTH));
    this.fps = options.fps && options.fps > 0 ? options.fps : DEFAULT_FPS;
    this.maxDurationMs =
      options.maxDurationMs && options.maxDurationMs > 0
        ? options.maxDurationMs
        : DEFAULT_MAX_DURATION_MS;
    this.dither = options.dither ?? true;
    this.palette = options.palette ?? 'global';
    this.frameIntervalMs = 1000 / this.fps;
    this.maxFrames = Math.max(1, Math.round((this.maxDurationMs / 1000) * this.fps));
    this.ring = new Array<BufferedFrame | undefined>(this.maxFrames);
  }

  get frameCount(): number {
    return this.count;
  }

  get durationMs(): number {
    let total = 0;
    for (let i = 0; i < this.count; i++) {
      const frame = this.ring[(this.head + i) % this.maxFrames];
      if (frame) total += frame.delayMs;
    }
    return total;
  }

  // Returns true when enough time has elapsed since the previous capture to
  // accept another frame. Callers reading back from WebGPU can check this first
  // to avoid unnecessary GPU readbacks between captured frames.
  shouldCapture(nowMs?: number): boolean {
    if (this.destroyed) return false;
    if (this.lastCaptureMs === null) return true;
    const now = nowMs ?? nowTimestamp();
    if (now < this.lastCaptureMs) return true;
    return now - this.lastCaptureMs >= this.frameIntervalMs;
  }

  capture(canvas: HTMLCanvasElement, nowMs?: number): boolean {
    if (this.destroyed) return false;
    if (canvas.width <= 0 || canvas.height <= 0) return false;
    const now = nowMs ?? nowTimestamp();
    if (!this.shouldCapture(now)) return false;

    const { width, height } = scaledDimensions(canvas.width, canvas.height, this.maxWidth);
    const ctx = this.ensureScratchContext(width, height);
    if (!ctx) return false;

    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(canvas, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    const rgba = new Uint8Array(width * height * 4);
    rgba.set(imageData.data.subarray(0, rgba.length));

    this.pushFrame(width, height, rgba, now);
    return true;
  }

  // Captures a raw RGBA frame directly (useful on WebGPU where the swapchain
  // canvas clears after commit and frames are read back from the GPU image).
  captureRgba(
    rgba: Uint8ClampedArray | Uint8Array,
    srcWidth: number,
    srcHeight: number,
    nowMs?: number,
  ): boolean {
    if (this.destroyed) return false;
    if (srcWidth <= 0 || srcHeight <= 0 || rgba.length < srcWidth * srcHeight * 4) return false;
    const now = nowMs ?? nowTimestamp();
    if (!this.shouldCapture(now)) return false;

    const { width, height } = scaledDimensions(srcWidth, srcHeight, this.maxWidth);
    const scaled = resampleRgba(rgba, srcWidth, srcHeight, width, height);
    this.pushFrame(width, height, scaled, now);
    return true;
  }

  async encode(options?: GifEncodeOptions): Promise<GifRecordingResult> {
    if (this.destroyed) {
      throw new Error('GIF recorder was destroyed.');
    }
    if (this.count === 0) {
      throw new Error('No frames recorded.');
    }

    const frames = this.snapshotFrames();
    const width = frames[0].width;
    const height = frames[0].height;
    const frameCount = frames.length;
    const durationMs = frames.reduce((sum, f) => sum + f.delayMs, 0);
    const encodeOptions: GifEncodeOptions = {
      dither: this.dither,
      palette: this.palette,
      ...options,
    };

    const started = nowTimestamp();
    const bytes = await this.encodeBytes(frames, encodeOptions);
    const encodeMs = Math.max(0, nowTimestamp() - started);
    const blob = new Blob([bytes], { type: 'image/gif' });

    return { blob, width, height, frameCount, durationMs, encodeMs };
  }

  clear(): void {
    this.ring.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.lastCaptureMs = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    const err = new Error('GIF recorder was destroyed.');
    for (const job of this.pending.values()) {
      job.reject(err);
    }
    this.pending.clear();
    this.terminateWorker();
    this.clear();
    if (this.scratch) {
      this.scratch.width = 0;
      this.scratch.height = 0;
      this.scratch = null;
      this.scratchCtx = null;
    }
  }

  private pushFrame(
    width: number,
    height: number,
    rgba: Uint8Array<ArrayBuffer>,
    now: number,
  ): void {
    // If canvas size changed mid-recording, start fresh so all frames match.
    if (this.count > 0) {
      const latest = this.ring[(this.head + this.count - 1) % this.maxFrames];
      if (latest && (latest.width !== width || latest.height !== height)) {
        this.clear();
      } else if (latest) {
        const dt = now - latest.timestampMs;
        if (dt > 0) {
          const ms = Math.max(MIN_FRAME_DELAY_MS, Math.round(dt));
          latest.delayMs = Math.min(MAX_FRAME_DELAY_MS, ms);
        }
      }
    }

    const defaultDelay = Math.max(MIN_FRAME_DELAY_MS, Math.round(this.frameIntervalMs));
    const entry: BufferedFrame = {
      width,
      height,
      rgba,
      timestampMs: now,
      delayMs: defaultDelay,
    };

    if (this.count < this.maxFrames) {
      this.ring[(this.head + this.count) % this.maxFrames] = entry;
      this.count++;
    } else {
      // Evict the oldest frame at head and advance.
      this.ring[this.head] = entry;
      this.head = (this.head + 1) % this.maxFrames;
    }
    this.lastCaptureMs = now;
  }

  private snapshotFrames(): GifFrame[] {
    const out: GifFrame[] = [];
    for (let i = 0; i < this.count; i++) {
      const f = this.ring[(this.head + i) % this.maxFrames];
      if (f) {
        out.push({
          width: f.width,
          height: f.height,
          rgba: f.rgba,
          delayMs: f.delayMs,
        });
      }
    }
    return out;
  }

  private ensureScratchContext(
    width: number,
    height: number,
  ): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
    if (!this.scratch) {
      if (typeof document !== 'undefined') {
        this.scratch = document.createElement('canvas');
      } else if (typeof OffscreenCanvas !== 'undefined') {
        this.scratch = new OffscreenCanvas(width, height);
      } else {
        return null;
      }
    }
    if (this.scratch.width !== width || this.scratch.height !== height) {
      this.scratch.width = width;
      this.scratch.height = height;
    }
    if (!this.scratchCtx) {
      this.scratchCtx = this.scratch.getContext('2d', {
        willReadFrequently: true,
      }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
      if (this.scratchCtx && 'imageSmoothingQuality' in this.scratchCtx) {
        this.scratchCtx.imageSmoothingQuality = 'high';
      }
    }
    return this.scratchCtx;
  }

  private encodeBytes(
    frames: GifFrame[],
    options: GifEncodeOptions,
  ): Promise<Uint8Array<ArrayBuffer>> {
    if (typeof Worker !== 'undefined' && !this.workerFailed) {
      const worker = this.getOrCreateWorker();
      if (worker) {
        return this.encodeInWorker(worker, frames, options);
      }
    }
    return Promise.resolve(encodeGif(frames, options));
  }

  private getOrCreateWorker(): Worker | null {
    if (this.worker) return this.worker;
    try {
      const worker = new Worker(new URL('./gif-encoder.worker', import.meta.url), {
        type: 'module',
      });
      worker.addEventListener('message', this.onWorkerMessage);
      worker.addEventListener('error', this.onWorkerError);
      this.worker = worker;
      return worker;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  private readonly onWorkerMessage = (event: MessageEvent<WorkerResponse>): void => {
    const data = event.data;
    if (!data || typeof data.id !== 'number') return;
    const job = this.pending.get(data.id);
    if (!job) return;
    this.pending.delete(data.id);
    if (data.bytes) {
      job.resolve(data.bytes);
    } else {
      job.reject(new Error(data.error || 'GIF encoding failed in worker.'));
    }
  };

  private readonly onWorkerError = (): void => {
    this.workerFailed = true;
    this.terminateWorker();
    const jobs = [...this.pending.values()];
    this.pending.clear();
    for (const job of jobs) {
      job.fallback();
    }
  };

  private encodeInWorker(
    worker: Worker,
    frames: GifFrame[],
    options: GifEncodeOptions,
  ): Promise<Uint8Array<ArrayBuffer>> {
    return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      const id = this.nextJobId++;
      // Clone frame buffers for transfer so the ring buffer stays intact if
      // encode() is called again or if the worker fails and falls back.
      const transferFrames: GifFrame[] = [];
      const transfer: Transferable[] = [];
      for (const frame of frames) {
        const copy = new Uint8Array(frame.rgba.length);
        copy.set(frame.rgba);
        transferFrames.push({
          width: frame.width,
          height: frame.height,
          rgba: copy,
          delayMs: frame.delayMs,
        });
        transfer.push(copy.buffer);
      }

      const fallback = () => {
        if (this.destroyed) {
          reject(new Error('GIF recorder was destroyed.'));
          return;
        }
        try {
          resolve(encodeGif(frames, options));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      this.pending.set(id, { resolve, reject, fallback });
      try {
        worker.postMessage({ id, frames: transferFrames, options }, transfer);
      } catch {
        this.pending.delete(id);
        this.workerFailed = true;
        this.terminateWorker();
        fallback();
      }
    });
  }

  private terminateWorker(): void {
    if (!this.worker) return;
    this.worker.removeEventListener('message', this.onWorkerMessage);
    this.worker.removeEventListener('error', this.onWorkerError);
    this.worker.terminate();
    this.worker = null;
  }
}

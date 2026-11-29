// Water ripple animation: a damped 2D discrete wave simulation stepped on the
// GPU, with pointer taps and drags injecting cosine drop impulses that refract
// the photo beneath. Works on both WebGPU and WebGL2 via persistent ping-pong
// float4 state buffers passed in `extras`.
import type { NativePlan, PlanPass } from '../../../server/lib/webgpu/engine';
import type { Animation, Touch } from './animation';
import type { EngineImage, FilterEngine } from './engine-api';

const DEFAULT_DAMPING = 0.985;
const DEFAULT_REFRACTION = 28;
const DEFAULT_STEPS_PER_FRAME = 2;
const DEFAULT_GRID_MAX_SIDE = 384;
const DEFAULT_TOUCH_RADIUS = 0.04;
const MIN_DROP_RADIUS = 1.5;
const DROP_AMPLITUDE = -0.6;
const FLOAT4_BYTES = 16;

export interface RippleAnimationOptions {
  /** Wave amplitude damping per step in [0, 0.999]. Default: 0.985. */
  damping?: number;
  /** Refraction displacement scale in pixels per unit surface gradient. Default: 28. */
  refraction?: number;
  /** Number of wave simulation steps per display frame. Default: 2. */
  stepsPerFrame?: number;
  /** Maximum simulation grid dimension (longer side, in cells). Default: 384. */
  gridMaxSide?: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

// Fits the wave simulation grid to at most `maxSide` cells on the longer side,
// keeping the photo's aspect ratio and never exceeding the photo's size.
export function waveGridSize(
  width: number,
  height: number,
  maxSide = DEFAULT_GRID_MAX_SIDE,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const cap = clamp(Math.round(finiteOr(maxSide, DEFAULT_GRID_MAX_SIDE)), 8, 1024);
  const scale = Math.min(1, cap / Math.max(w, h));
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

export class RippleAnimation implements Animation {
  static readonly KERNELS = ['wave_init', 'wave_seed', 'wave_step', 'wave_render'] as const;
  readonly kernels: readonly string[] = RippleAnimation.KERNELS;

  readonly damping: number;
  readonly refraction: number;
  readonly stepsPerFrame: number;
  readonly gridMaxSide: number;

  // Persistent ping-pong float4 state images on the GPU: stateA always holds
  // the current state between frames; stateB is the scratch ping-pong target.
  private stateA: EngineImage | null = null;
  private stateB: EngineImage | null = null;
  private display: EngineImage | null = null;
  private gridWidth = 0;
  private gridHeight = 0;
  private photoWidth = 0;
  private photoHeight = 0;

  constructor(options: RippleAnimationOptions = {}) {
    this.damping = clamp(finiteOr(options.damping, DEFAULT_DAMPING), 0, 0.999);
    this.refraction = clamp(finiteOr(options.refraction, DEFAULT_REFRACTION), 0, 256);
    this.stepsPerFrame = clamp(
      Math.round(finiteOr(options.stepsPerFrame, DEFAULT_STEPS_PER_FRAME)),
      0,
      16,
    );
    this.gridMaxSide = clamp(
      Math.round(finiteOr(options.gridMaxSide, DEFAULT_GRID_MAX_SIDE)),
      8,
      1024,
    );
  }

  start(engine: FilterEngine, photo: EngineImage): void {
    this.destroy(engine);
    const grid = waveGridSize(photo.width, photo.height, this.gridMaxSide);
    this.gridWidth = grid.width;
    this.gridHeight = grid.height;
    this.photoWidth = photo.width;
    this.photoHeight = photo.height;
    const plan = this.initPlan(grid.width, grid.height);
    const size = { width: grid.width, height: grid.height };
    const a = engine.run(plan, photo, undefined, size);
    try {
      const b = engine.run(plan, photo, undefined, size);
      this.stateA = a;
      this.stateB = b;
    } catch (err) {
      engine.release(a);
      throw err;
    }
  }

  frame(engine: FilterEngine, photo: EngineImage, touches: readonly Touch[]): EngineImage {
    if (
      !this.stateA ||
      !this.stateB ||
      this.photoWidth !== photo.width ||
      this.photoHeight !== photo.height
    ) {
      this.start(engine, photo);
    }

    const gw = this.gridWidth;
    const gh = this.gridHeight;
    const shortGrid = Math.min(gw, gh);
    const passes: PlanPass[] = [];
    let cur: 'a' | 'b' = 'a';
    let next: 'a' | 'b' = 'b';

    for (const touch of touches) {
      if (!Number.isFinite(touch.x) || !Number.isFinite(touch.y)) continue;
      const cx = clamp(touch.x, 0, 1) * gw;
      const cy = clamp(touch.y, 0, 1) * gh;
      const frac = Number.isFinite(touch.radius) ? Math.max(0, touch.radius) : DEFAULT_TOUCH_RADIUS;
      const radius = Math.max(MIN_DROP_RADIUS, frac * shortGrid);
      passes.push({
        kernel: 'wave_seed',
        args: [
          { buf: cur },
          { buf: next },
          { int: gw },
          { int: gh },
          { float: cx },
          { float: cy },
          { float: radius },
          { float: DROP_AMPLITUDE },
        ],
        global: [gw, gh],
      });
      [cur, next] = [next, cur];
    }

    for (let s = 0; s < this.stepsPerFrame; s++) {
      passes.push({
        kernel: 'wave_step',
        args: [{ buf: cur }, { buf: next }, { int: gw }, { int: gh }, { float: this.damping }],
        global: [gw, gh],
      });
      [cur, next] = [next, cur];
    }

    passes.push({
      kernel: 'wave_render',
      args: [
        { img: cur, width: gw, height: gh, format: 'rgba32f' },
        { img: 'src' },
        { buf: 'out' },
        { int: photo.width },
        { int: photo.height },
        { int: gw },
        { int: gh },
        { float: this.refraction },
      ],
    });

    const plan: NativePlan = {
      buffers: [{ name: 'out', bytes: photo.width * photo.height * 4 }],
      passes,
      output: 'out',
    };
    const rendered = engine.run(plan, photo, { a: this.stateA!, b: this.stateB! });
    if (cur === 'b') {
      const tmp = this.stateA;
      this.stateA = this.stateB;
      this.stateB = tmp;
    }
    engine.release(this.display);
    this.display = rendered;
    return rendered;
  }

  reset(engine: FilterEngine, photo: EngineImage): void {
    this.start(engine, photo);
  }

  destroy(engine: FilterEngine): void {
    engine.release(this.stateA);
    engine.release(this.stateB);
    engine.release(this.display);
    this.stateA = null;
    this.stateB = null;
    this.display = null;
  }

  private initPlan(gw: number, gh: number): NativePlan {
    return {
      buffers: [{ name: 'state', bytes: gw * gh * FLOAT4_BYTES }],
      passes: [
        {
          kernel: 'wave_init',
          args: [{ buf: 'state' }, { int: gw }, { int: gh }],
          global: [gw, gh],
        },
      ],
      output: 'state',
    };
  }
}

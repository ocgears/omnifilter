// Live Gray-Scott reaction-diffusion animation on the GPU: reuses the
// reaction_diffusion filter's kernels (rd_init, rd_step, rd_render) plus
// rd_seed for touch seeding, keeping two persistent float4 state grids on
// the GPU and stepping them a few passes per display frame.
import type { Animation, Touch } from './animation';
import type { NativePlan, PlanPass } from './engine';
import type { EngineImage, FilterEngine } from './engine-api';

export type RdStyle = 'coral' | 'maze' | 'spots' | 'worms';
export type RdColour = 'photo' | 'ink';

export interface RdAnimationOptions {
  style?: RdStyle;
  colour?: RdColour;
  stepsPerFrame?: number;
  detail?: number;
  seed?: number;
}

export const RD_KERNELS = ['rd_init', 'rd_seed', 'rd_step', 'rd_render'] as const;

// Same feed/kill constants as reaction_diffusion in server/lib/filters/generative.js.
export const RD_REACTIONS: Record<RdStyle, { readonly feed: number; readonly kill: number }> = {
  coral: { feed: 0.0545, kill: 0.062 },
  maze: { feed: 0.029, kill: 0.057 },
  spots: { feed: 0.035, kill: 0.065 },
  worms: { feed: 0.078, kill: 0.061 },
};

export const RD_DEFAULT_DETAIL = 450;
export const RD_DEFAULT_STEPS_PER_FRAME = 16;
export const RD_DEFAULT_SEED = 7;

const MAX_RD_SIDE = 1024;
const KILL_RANGE = 0.003;
const DIFFUSE_U = 1.0;
const DIFFUSE_V = 0.5;
const DT = 1.0;

// Grid sizing matching server/lib/filters/generative.js's gridSize().
export function rdGridSize(
  width: number,
  height: number,
  detail: number,
): { width: number; height: number } {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  let gw = Math.max(8, Math.min(Math.round(detail), w));
  let gh = Math.max(8, Math.round((gw * h) / w));
  const scale = Math.min(1, MAX_RD_SIDE / Math.max(gw, gh));
  gw = Math.max(8, Math.round(gw * scale));
  gh = Math.max(8, Math.round(gh * scale));
  return { width: gw, height: gh };
}

export class ReactionDiffusionAnimation implements Animation {
  readonly kernels: readonly string[] = RD_KERNELS;
  readonly style: RdStyle;
  readonly colour: RdColour;
  readonly stepsPerFrame: number;
  readonly detail: number;
  readonly seed: number;

  // Persistent ping-pong float4 state grids: stateA always holds the latest
  // state between frames; stateB is its scratch partner.
  private stateA: EngineImage | null = null;
  private stateB: EngineImage | null = null;
  private output: EngineImage | null = null;
  private grid: { width: number; height: number } | null = null;
  private stepCount = 0;

  constructor(options: RdAnimationOptions = {}) {
    this.style = options.style && options.style in RD_REACTIONS ? options.style : 'coral';
    this.colour = options.colour === 'ink' ? 'ink' : 'photo';
    const steps = options.stepsPerFrame;
    this.stepsPerFrame =
      typeof steps === 'number' && Number.isFinite(steps)
        ? Math.max(0, Math.round(steps))
        : RD_DEFAULT_STEPS_PER_FRAME;
    const detail = options.detail;
    this.detail =
      typeof detail === 'number' && Number.isFinite(detail) ? detail : RD_DEFAULT_DETAIL;
    const seed = options.seed;
    this.seed =
      typeof seed === 'number' && Number.isFinite(seed) ? Math.round(seed) : RD_DEFAULT_SEED;
  }

  get gridSize(): { readonly width: number; readonly height: number } | null {
    return this.grid;
  }

  get steps(): number {
    return this.stepCount;
  }

  start(engine: FilterEngine, photo: EngineImage): void {
    this.destroy(engine);
    const grid = rdGridSize(photo.width, photo.height, this.detail);
    try {
      this.stateA = engine.run(
        this.initPlan(photo.width, photo.height, grid),
        photo,
        undefined,
        grid,
      );
      this.stateB = engine.run(this.scratchPlan(grid), photo, undefined, grid);
      this.grid = grid;
      this.stepCount = 0;
    } catch (err) {
      this.destroy(engine);
      throw err;
    }
  }

  frame(engine: FilterEngine, photo: EngineImage, touches: readonly Touch[]): EngineImage {
    if (!this.stateA || !this.stateB || !this.grid) {
      throw new Error('ReactionDiffusionAnimation has not been started');
    }
    const { width: gw, height: gh } = this.grid;
    const { width: w, height: h } = photo;
    const cells = [gw, gh];
    const minSide = Math.min(gw, gh);
    const passes: PlanPass[] = [];
    let cur = 'a';
    let next = 'b';

    for (const touch of touches) {
      if (
        !Number.isFinite(touch.x) ||
        !Number.isFinite(touch.y) ||
        !Number.isFinite(touch.radius) ||
        touch.radius <= 0
      ) {
        continue;
      }
      const cx = touch.x * gw;
      const cy = touch.y * gh;
      const radius = Math.max(1, touch.radius * minSide);
      passes.push({
        kernel: 'rd_seed',
        args: [
          { buf: cur },
          { buf: next },
          { int: gw },
          { int: gh },
          { float: cx },
          { float: cy },
          { float: radius },
        ],
        global: cells,
      });
      [cur, next] = [next, cur];
    }

    for (let n = 0; n < this.stepsPerFrame; n++) {
      passes.push({
        kernel: 'rd_step',
        args: [
          { buf: cur },
          { buf: next },
          { int: gw },
          { int: gh },
          { float: DIFFUSE_U },
          { float: DIFFUSE_V },
          { float: DT },
        ],
        global: cells,
      });
      [cur, next] = [next, cur];
    }

    passes.push({
      kernel: 'rd_render',
      args: [
        { img: cur, width: gw, height: gh, format: 'rgba32f' },
        { img: 'src' },
        { buf: 'out' },
        { int: w },
        { int: h },
        { int: gw },
        { int: gh },
        { int: this.colour === 'ink' ? 0 : 1 },
      ],
    });

    const plan: NativePlan = {
      buffers: [{ name: 'out', bytes: w * h * 4 }],
      passes,
      output: 'out',
    };
    const rendered = engine.run(plan, photo, { a: this.stateA, b: this.stateB });
    if (cur === 'b') {
      [this.stateA, this.stateB] = [this.stateB, this.stateA];
    }
    this.stepCount += this.stepsPerFrame;
    if (this.output) engine.release(this.output);
    this.output = rendered;
    return rendered;
  }

  reset(engine: FilterEngine, photo: EngineImage): void {
    const grid = rdGridSize(photo.width, photo.height, this.detail);
    if (
      !this.stateA ||
      !this.stateB ||
      !this.grid ||
      this.grid.width !== grid.width ||
      this.grid.height !== grid.height
    ) {
      this.start(engine, photo);
      return;
    }
    const fresh = engine.run(
      this.initPlan(photo.width, photo.height, grid),
      photo,
      undefined,
      grid,
    );
    engine.release(this.stateA);
    this.stateA = fresh;
    this.stepCount = 0;
  }

  destroy(engine: FilterEngine): void {
    if (this.stateA) engine.release(this.stateA);
    if (this.stateB) engine.release(this.stateB);
    if (this.output) engine.release(this.output);
    this.stateA = null;
    this.stateB = null;
    this.output = null;
    this.grid = null;
    this.stepCount = 0;
  }

  private initPlan(
    width: number,
    height: number,
    grid: { width: number; height: number },
  ): NativePlan {
    const reaction = RD_REACTIONS[this.style];
    return {
      buffers: [{ name: 'state', bytes: grid.width * grid.height * 16 }],
      passes: [
        {
          kernel: 'rd_init',
          args: [
            { img: 'src' },
            { buf: 'state' },
            { int: grid.width },
            { int: grid.height },
            { int: width },
            { int: height },
            { float: reaction.feed },
            { float: reaction.kill },
            { float: KILL_RANGE },
            { int: this.seed },
          ],
          global: [grid.width, grid.height],
        },
      ],
      output: 'state',
    };
  }

  private scratchPlan(grid: { width: number; height: number }): NativePlan {
    return {
      buffers: [{ name: 'state', bytes: grid.width * grid.height * 16 }],
      passes: [],
      output: 'state',
    };
  }
}

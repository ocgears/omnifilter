import { COMMON } from '../../../server/lib/webgpu/common';
import { KernelArg, makeKernel, parseArgs } from '../../../server/lib/webgpu/kernel';
import KERNELS from '../../../server/lib/webgpu/kernels';
import {
  RD_KERNELS,
  RD_REACTIONS,
  ReactionDiffusionAnimation,
  RdColour,
  RdStyle,
  rdGridSize,
} from './animate-rd';
import { Animator } from './animation';
import { GpuEngine, NativePlan, PlanArg, PlanPass } from './engine';
import type { EngineImage, FilterEngine } from './engine-api';
import { buildPlan } from './filters';
import { GlEngine } from './webgl2/engine';
import { glKernel, glKernelKind } from './webgl2/kernels';

const ALL_KERNELS = KERNELS as Record<string, { args: string; body: string }>;

interface MockImage extends EngineImage {
  id: number;
  bytes: Uint8Array;
  released: boolean;
}

interface RecordedRun {
  plan: NativePlan;
  src: MockImage;
  extras: Record<string, MockImage>;
  outputSize?: { width: number; height: number };
  output: MockImage;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function f32(x: number): number {
  return Math.fround(x);
}

// Mirrors hash3 in server/lib/webgpu/common.js.
function hash3(x: number, y: number, seed: number): number {
  let h =
    (Math.imul(x >>> 0, 374761393) +
      Math.imul(y >>> 0, 668265263) +
      Math.imul(seed >>> 0, 2246822519)) >>>
    0;
  h = Math.imul((h ^ (h >>> 13)) >>> 0, 1274126177) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

type Rgba4 = [number, number, number, number];

function rgbaAt(src: Uint8Array, x: number, y: number, w: number, h: number): Rgba4 {
  const cx = clamp(x, 0, w - 1);
  const cy = clamp(y, 0, h - 1);
  const o = (cy * w + cx) * 4;
  return [src[o] / 255, src[o + 1] / 255, src[o + 2] / 255, src[o + 3] / 255];
}

function sampleRgba(src: Uint8Array, px: number, py: number, w: number, h: number): Rgba4 {
  const qx = px - 0.5;
  const qy = py - 0.5;
  const x0 = Math.floor(qx);
  const y0 = Math.floor(qy);
  const tx = qx - x0;
  const ty = qy - y0;
  const premul = (x: number, y: number) => {
    const [r, g, b, a] = rgbaAt(src, x, y, w, h);
    return [r * a, g * a, b * a, a];
  };
  const a = premul(x0, y0);
  const b = premul(x0 + 1, y0);
  const d = premul(x0, y0 + 1);
  const e = premul(x0 + 1, y0 + 1);
  const m = [0, 1, 2, 3].map((k) => {
    const top = a[k] + (b[k] - a[k]) * tx;
    const bot = d[k] + (e[k] - d[k]) * tx;
    return top + (bot - top) * ty;
  });
  return m[3] > 0 ? [m[0] / m[3], m[1] / m[3], m[2] / m[3], m[3]] : [0, 0, 0, 0];
}

function luma(r: number, g: number, b: number): number {
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function linearState(state: Float32Array, px: number, py: number, gw: number, gh: number): Rgba4 {
  const qx = px - 0.5;
  const qy = py - 0.5;
  const x0 = Math.floor(qx);
  const y0 = Math.floor(qy);
  const tx = qx - x0;
  const ty = qy - y0;
  const at = (x: number, y: number) => {
    const o = (clamp(y, 0, gh - 1) * gw + clamp(x, 0, gw - 1)) * 4;
    return [state[o], state[o + 1], state[o + 2], state[o + 3]];
  };
  const a = at(x0, y0);
  const b = at(x0 + 1, y0);
  const d = at(x0, y0 + 1);
  const e = at(x0 + 1, y0 + 1);
  return [0, 1, 2, 3].map((k) => {
    const top = a[k] + (b[k] - a[k]) * tx;
    const bot = d[k] + (e[k] - d[k]) * tx;
    return top + (bot - top) * ty;
  }) as Rgba4;
}

function scalarVal(arg: PlanArg, kind: 'i32' | 'f32'): number {
  if ('int' in arg) return kind === 'i32' ? Math.round(arg.int) : arg.int;
  if ('float' in arg) return kind === 'i32' ? Math.round(arg.float) : arg.float;
  throw new Error('Expected scalar argument');
}

function bufferName(arg: PlanArg): string {
  if ('buf' in arg) return arg.buf;
  if ('img' in arg) return arg.img;
  throw new Error('Expected buffer or image argument');
}

// Validates a pass against the real WGSL kernel declaration and optionally
// executes the reaction-diffusion kernels on CPU float32 buffers.
function runCpuPass(pass: PlanPass, named: Map<string, Uint8Array>, execute: boolean): void {
  const spec = ALL_KERNELS[pass.kernel];
  if (!spec) throw new Error('Unknown kernel ' + pass.kernel);
  const decls: KernelArg[] = parseArgs(spec.args);
  if (pass.args.length !== decls.length) {
    throw new Error(`${pass.kernel} takes ${decls.length} args, got ${pass.args.length}`);
  }
  const buffers = new Map<string, Uint8Array>();
  const scalars = new Map<string, number>();
  const bufNames = new Map<string, string>();
  pass.args.forEach((arg, idx) => {
    const decl = decls[idx];
    if (decl.kind === 'i32' || decl.kind === 'f32') {
      scalars.set(decl.name, scalarVal(arg, decl.kind));
      return;
    }
    const name = bufferName(arg);
    const bytes = named.get(name);
    if (!bytes) throw new Error(`${pass.kernel}: missing buffer ${name} for ${decl.name}`);
    buffers.set(decl.name, bytes);
    bufNames.set(decl.name, name);
  });

  if (
    (pass.kernel === 'rd_seed' || pass.kernel === 'rd_step') &&
    bufNames.get('cells_in') === bufNames.get('cells_out')
  ) {
    throw new Error(`${pass.kernel} must not read and write the same buffer`);
  }
  if (!execute) return;

  if (pass.kernel === 'rd_init') {
    const src = buffers.get('src')!;
    const out = new Float32Array(buffers.get('state')!.buffer);
    const gw = scalars.get('gw')!;
    const gh = scalars.get('gh')!;
    const w = scalars.get('width')!;
    const h = scalars.get('height')!;
    const feed = f32(scalars.get('feed')!);
    const kill = f32(scalars.get('kill')!);
    const killRange = f32(scalars.get('kill_range')!);
    const seed = scalars.get('seed')!;
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const px = ((x + 0.5) * w) / gw;
        const py = ((y + 0.5) * h) / gh;
        const c = sampleRgba(src, px, py, w, h);
        const l = luma(c[0], c[1], c[2]);
        const hv = hash3(Math.trunc(x / 3), Math.trunc(y / 3), seed);
        const v = (hv & 0xffff) < 65535.0 * 0.08 ? 1.0 : 0.0;
        const o = (y * gw + x) * 4;
        out[o] = f32(1.0 - 0.5 * v);
        out[o + 1] = f32(v);
        out[o + 2] = feed;
        out[o + 3] = f32(kill + (l - 0.5) * killRange);
      }
    }
    return;
  }

  if (pass.kernel === 'rd_seed') {
    const inp = new Float32Array(buffers.get('cells_in')!.buffer);
    const out = new Float32Array(buffers.get('cells_out')!.buffer);
    const gw = scalars.get('gw')!;
    const gh = scalars.get('gh')!;
    const cx = f32(scalars.get('cx')!);
    const cy = f32(scalars.get('cy')!);
    const radius = f32(scalars.get('radius')!);
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const o = (y * gw + x) * 4;
        const dx = f32(x + 0.5 - cx);
        const dy = f32(y + 0.5 - cy);
        const inside = radius > 0 && dx * dx + dy * dy <= radius * radius;
        out[o] = inside ? 0.5 : inp[o];
        out[o + 1] = inside ? 1.0 : inp[o + 1];
        out[o + 2] = inp[o + 2];
        out[o + 3] = inp[o + 3];
      }
    }
    return;
  }

  if (pass.kernel === 'rd_step') {
    const inp = new Float32Array(buffers.get('cells_in')!.buffer);
    const out = new Float32Array(buffers.get('cells_out')!.buffer);
    const gw = scalars.get('gw')!;
    const gh = scalars.get('gh')!;
    const du = f32(scalars.get('du')!);
    const dv = f32(scalars.get('dv')!);
    const dt = f32(scalars.get('dt')!);
    for (let y = 0; y < gh; y++) {
      const yu = Math.max(y - 1, 0);
      const yd = Math.min(y + 1, gh - 1);
      for (let x = 0; x < gw; x++) {
        const xl = Math.max(x - 1, 0);
        const xr = Math.min(x + 1, gw - 1);
        const o = (y * gw + x) * 4;
        const u = inp[o];
        const v = inp[o + 1];
        const f = inp[o + 2];
        const k = inp[o + 3];
        const lapU = f32(
          0.2 *
            (inp[(y * gw + xl) * 4] +
              inp[(y * gw + xr) * 4] +
              inp[(yu * gw + x) * 4] +
              inp[(yd * gw + x) * 4]) +
            0.05 *
              (inp[(yu * gw + xl) * 4] +
                inp[(yu * gw + xr) * 4] +
                inp[(yd * gw + xl) * 4] +
                inp[(yd * gw + xr) * 4]) -
            u,
        );
        const lapV = f32(
          0.2 *
            (inp[(y * gw + xl) * 4 + 1] +
              inp[(y * gw + xr) * 4 + 1] +
              inp[(yu * gw + x) * 4 + 1] +
              inp[(yd * gw + x) * 4 + 1]) +
            0.05 *
              (inp[(yu * gw + xl) * 4 + 1] +
                inp[(yu * gw + xr) * 4 + 1] +
                inp[(yd * gw + xl) * 4 + 1] +
                inp[(yd * gw + xr) * 4 + 1]) -
            v,
        );
        const uvv = f32(u * v * v);
        const nu = f32(u + (du * lapU - uvv + f * (1.0 - u)) * dt);
        const nv = f32(v + (dv * lapV + uvv - (k + f) * v) * dt);
        out[o] = clamp(nu, 0, 1);
        out[o + 1] = clamp(nv, 0, 1);
        out[o + 2] = f;
        out[o + 3] = k;
      }
    }
    return;
  }

  if (pass.kernel === 'rd_render') {
    const state = new Float32Array(buffers.get('state')!.buffer);
    const src = buffers.get('src')!;
    const dst = buffers.get('dst')!;
    const w = scalars.get('width')!;
    const h = scalars.get('height')!;
    const gw = scalars.get('gw')!;
    const gh = scalars.get('gh')!;
    const mode = scalars.get('mode')!;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const gpX = ((x + 0.5) * gw) / w;
        const gpY = ((y + 0.5) * gh) / h;
        const v = linearState(state, gpX, gpY, gw, gh)[1];
        const t = smoothstep(0.15, 0.35, v);
        const i = (y * w + x) * 4;
        const pr = src[i] / 255;
        const pg = src[i + 1] / 255;
        const pb = src[i + 2] / 255;
        let or: number;
        let og: number;
        let ob: number;
        if (mode === 0) {
          or = 0.96 + (0.1 - 0.96) * t;
          og = 0.94 + (0.12 - 0.94) * t;
          ob = 0.88 + (0.2 - 0.88) * t;
        } else {
          const l = luma(pr, pg, pb);
          const vr = clamp(l + (pr - l) * 1.4, 0, 1);
          const vg = clamp(l + (pg - l) * 1.4, 0, 1);
          const vb = clamp(l + (pb - l) * 1.4, 0, 1);
          or = pr * 0.12 + (vr - pr * 0.12) * t;
          og = pg * 0.12 + (vg - pg * 0.12) * t;
          ob = pb * 0.12 + (vb - pb * 0.12) * t;
        }
        dst[i] = Math.round(clamp(or * 255, 0, 255));
        dst[i + 1] = Math.round(clamp(og * 255, 0, 255));
        dst[i + 2] = Math.round(clamp(ob * 255, 0, 255));
        dst[i + 3] = src[i + 3];
      }
    }
    return;
  }

  throw new Error('Unhandled kernel in test engine: ' + pass.kernel);
}

// A faithful CPU FilterEngine implementing GpuEngine/GlEngine's run() contract:
// tracks live images, validates every pass against WGSL kernel declarations,
// executes RD kernels in place on extras, and copies outputs if in inputs.
function makeCpuEngine(options: { execute?: boolean } = {}) {
  const execute = options.execute ?? true;
  let nextId = 1;
  const live = new Set<MockImage>();
  const runs: RecordedRun[] = [];
  const presented: MockImage[] = [];

  const alloc = (width: number, height: number, bytes: Uint8Array): MockImage => {
    const img: MockImage = { id: nextId++, width, height, bytes, released: false };
    live.add(img);
    return img;
  };

  const engine = {
    backend: 'WebGPU' as const,
    lost: false,
    preparePipelines: vi.fn(async () => {}),
    hasPipelines: vi.fn(() => true),
    prepare: vi.fn(async () => {}),
    createImage(width: number, height: number, rgba?: ArrayBufferView): MockImage {
      const bytes = new Uint8Array(width * height * 4);
      if (rgba) {
        const len = Math.min(bytes.length, rgba.byteLength);
        bytes.set(new Uint8Array(rgba.buffer, rgba.byteOffset, len));
      }
      return alloc(width, height, bytes);
    },
    release(image: EngineImage | null | undefined): void {
      if (!image) return;
      const m = image as MockImage;
      if (m.released) throw new Error(`Double release of image ${m.id}`);
      m.released = true;
      live.delete(m);
    },
    run(
      plan: NativePlan,
      srcImage: EngineImage,
      extras?: Record<string, EngineImage>,
      outputSize?: { width: number; height: number },
    ): MockImage {
      const src = srcImage as MockImage;
      if (src.released) throw new Error(`Using released src image ${src.id}`);
      const extraImgs: Record<string, MockImage> = {};
      const named = new Map<string, Uint8Array>([['src', src.bytes]]);
      const inputBytes = new Set<Uint8Array>([src.bytes]);
      for (const [name, img] of Object.entries(extras ?? {})) {
        const m = img as MockImage;
        if (m.released) throw new Error(`Using released extra image ${name} (${m.id})`);
        extraImgs[name] = m;
        named.set(name, m.bytes);
        inputBytes.add(m.bytes);
      }
      for (const b of plan.buffers) {
        const buf = new Uint8Array(b.bytes);
        if (b.init) {
          const len = Math.min(buf.length, b.init.byteLength);
          buf.set(new Uint8Array(b.init.buffer, b.init.byteOffset, len));
        }
        named.set(b.name, buf);
      }
      for (const pass of plan.passes) {
        runCpuPass(pass, named, execute);
      }
      let outBytes = named.get(plan.output);
      if (!outBytes) throw new Error('Plan has no output ' + plan.output);
      if (inputBytes.has(outBytes)) {
        outBytes = outBytes.slice();
      }
      const output = alloc(
        outputSize ? outputSize.width : src.width,
        outputSize ? outputSize.height : src.height,
        outBytes,
      );
      runs.push({ plan, src, extras: extraImgs, outputSize, output });
      return output;
    },
    async readPixels(image: EngineImage): Promise<Uint8Array> {
      const m = image as MockImage;
      return m.bytes.slice(0, m.width * m.height * 4);
    },
    done: vi.fn(async () => {}),
    takeError: vi.fn(() => null),
    present: vi.fn((image: EngineImage) => presented.push(image as MockImage)),
  };

  return {
    engine: engine as unknown as FilterEngine,
    runs,
    presented,
    liveCount: () => live.size,
    liveImages: () => [...live],
  };
}

function makeTestPhoto(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      rgba[i] = Math.floor((x * 255) / Math.max(1, width - 1));
      rgba[i + 1] = Math.floor((y * 255) / Math.max(1, height - 1));
      rgba[i + 2] = Math.floor(((Math.sin(x * 0.4) * Math.cos(y * 0.3) + 1) / 2) * 255);
      rgba[i + 3] = x === 0 && y === 0 ? 128 : 255;
    }
  }
  return rgba;
}

describe('ReactionDiffusionAnimation', () => {
  it('declares its four kernels and all of them exist for WebGPU and WebGL2', () => {
    const anim = new ReactionDiffusionAnimation();
    expect(anim.kernels).toEqual(['rd_init', 'rd_seed', 'rd_step', 'rd_render']);
    expect([...RD_KERNELS]).toEqual(['rd_init', 'rd_seed', 'rd_step', 'rd_render']);
    for (const name of anim.kernels) {
      expect(GpuEngine.hasKernel(name), name).toBe(true);
      expect(GlEngine.hasKernel(name), name).toBe(true);
      expect(glKernelKind(name), name).toBe('gpu');
      const wgsl = makeKernel(name, ALL_KERNELS[name], COMMON);
      expect(wgsl.source, name).toContain('@compute');
      const gl = glKernel(name, 4096);
      expect(gl.source, name).toContain('void _kernel(uvec3 gid) {');
    }
  });

  it('runs start, frame, touch, reset, and destroy with zero leaked GPU images', () => {
    const { engine, runs, liveCount } = makeCpuEngine();
    const photo = engine.createImage(64, 48, makeTestPhoto(64, 48));
    const anim = new ReactionDiffusionAnimation({
      style: 'coral',
      colour: 'photo',
      stepsPerFrame: 4,
      detail: 32,
      seed: 7,
    });

    anim.start(engine, photo);
    expect(anim.gridSize).toEqual({ width: 32, height: 24 });
    expect(anim.steps).toBe(0);
    // photo + stateA + stateB
    expect(liveCount()).toBe(3);
    expect(runs).toHaveLength(2);
    expect(runs[0].plan.passes.map((p) => p.kernel)).toEqual(['rd_init']);
    expect(runs[0].plan.buffers).toEqual([{ name: 'state', bytes: 32 * 24 * 16 }]);
    expect(runs[1].plan.passes).toEqual([]);
    expect(runs[1].plan.buffers).toEqual([{ name: 'state', bytes: 32 * 24 * 16 }]);

    // Frame 1: no touches -> 4 rd_step + 1 rd_render.
    const f1 = anim.frame(engine, photo, []);
    expect(f1.width).toBe(64);
    expect(f1.height).toBe(48);
    expect(anim.steps).toBe(4);
    // photo + stateA + stateB + output
    expect(liveCount()).toBe(4);
    const run1 = runs[2];
    expect(GpuEngine.unsupported(run1.plan)).toBeNull();
    expect(GlEngine.unsupported(run1.plan)).toBeNull();
    expect(run1.plan.passes.map((p) => p.kernel)).toEqual([
      'rd_step',
      'rd_step',
      'rd_step',
      'rd_step',
      'rd_render',
    ]);
    // Must not allocate float4 buffers per frame or output an extras buffer.
    expect(run1.plan.buffers).toEqual([{ name: 'out', bytes: 64 * 48 * 4 }]);
    expect(run1.plan.output).toBe('out');

    // Frame 2: one touch -> odd total passes (1 rd_seed + 4 rd_step = 5), so stateA/stateB swap!
    const stateABefore = run1.extras['a'];
    const stateBBefore = run1.extras['b'];
    const f2 = anim.frame(engine, photo, [
      { x: 0.25, y: 0.5, radius: 0.1 },
      { x: 0.5, y: 0.5, radius: 0 }, // ignored
    ]);
    expect(f2).not.toBe(f1);
    expect(liveCount()).toBe(4);
    expect(anim.steps).toBe(8);
    const run2 = runs[3];
    expect(run2.plan.passes.map((p) => p.kernel)).toEqual([
      'rd_seed',
      'rd_step',
      'rd_step',
      'rd_step',
      'rd_step',
      'rd_render',
    ]);
    expect(run2.plan.passes[0].args.slice(0, 6)).toEqual([
      { buf: 'a' },
      { buf: 'b' },
      { int: 32 },
      { int: 24 },
      { float: 8 },
      { float: 12 },
    ]);
    expect((run2.plan.passes[0].args[6] as { float: number }).float).toBeCloseTo(2.4, 10);
    expect(run2.plan.passes[0].global).toEqual([32, 24]);
    // Final rd_render after 5 ping-pong passes reads 'b'.
    expect(run2.plan.passes[5].args[0]).toEqual({
      img: 'b',
      width: 32,
      height: 24,
      format: 'rgba32f',
    });

    // Frame 3: verify stateA/stateB actually swapped after frame 2's odd pass count!
    anim.frame(engine, photo, []);
    const run3 = runs[4];
    expect(run3.extras['a']).toBe(stateBBefore);
    expect(run3.extras['b']).toBe(stateABefore);
    expect(liveCount()).toBe(4);

    // Reset re-runs rd_init cleanly and releases the old state buffer.
    anim.reset(engine, photo);
    expect(anim.steps).toBe(0);
    expect(liveCount()).toBe(4);
    expect(runs[5].plan.passes.map((p) => p.kernel)).toEqual(['rd_init']);

    // Destroy releases stateA, stateB, and output; only caller's photo remains.
    anim.destroy(engine);
    anim.destroy(engine); // idempotent
    expect(liveCount()).toBe(1);
    expect(() => anim.frame(engine, photo, [])).toThrow(/not been started/);

    engine.release(photo);
    expect(liveCount()).toBe(0);
  });

  it('matches reaction_diffusion plans across all styles and colours', () => {
    const w = 240;
    const h = 160;
    const detail = 180;
    const stepsPerFrame = 25;
    const frames = 8;
    const iterations = stepsPerFrame * frames; // 200 (within reaction_diffusion's [200, 8000])

    const styles: RdStyle[] = ['coral', 'maze', 'spots', 'worms'];
    const colours: RdColour[] = ['photo', 'ink'];

    for (const style of styles) {
      for (const colour of colours) {
        const built = buildPlan('reaction_diffusion', w, h, { style, colour, detail, iterations });
        if (!('plan' in built)) throw new Error(built.reason);
        const filterPlan = built.plan;

        const { engine, runs } = makeCpuEngine({ execute: false });
        const photo = engine.createImage(w, h);
        const anim = new ReactionDiffusionAnimation({
          style,
          colour,
          detail,
          stepsPerFrame,
          seed: 7,
        });
        anim.start(engine, photo);
        for (let f = 0; f < frames; f++) anim.frame(engine, photo, []);

        // Compare rd_init parameters.
        const filterInit = filterPlan.passes[0];
        const animInit = runs[0].plan.passes[0];
        expect(animInit.kernel).toBe('rd_init');
        expect(animInit.global).toEqual(filterInit.global);
        // Scalar args: gw, gh, width, height, feed, kill, kill_range, seed.
        expect(animInit.args.slice(2)).toEqual(filterInit.args.slice(2));
        expect(animInit.args[6]).toEqual({ float: RD_REACTIONS[style].feed });
        expect(animInit.args[7]).toEqual({ float: RD_REACTIONS[style].kill });

        // Compare rd_step count, global size, and scalar args.
        const filterSteps = filterPlan.passes.filter((p) => p.kernel === 'rd_step');
        const animSteps = runs.flatMap((r) => r.plan.passes.filter((p) => p.kernel === 'rd_step'));
        expect(animSteps).toHaveLength(filterSteps.length);
        for (let i = 0; i < animSteps.length; i++) {
          expect(animSteps[i].global).toEqual(filterSteps[i].global);
          expect(animSteps[i].args.slice(2)).toEqual(filterSteps[i].args.slice(2));
        }

        // Compare final rd_render parameters.
        const filterRender = filterPlan.passes[filterPlan.passes.length - 1];
        const animRender = runs[runs.length - 1].plan.passes.at(-1)!;
        expect(animRender.kernel).toBe('rd_render');
        expect(animRender.args.slice(3)).toEqual(filterRender.args.slice(3));

        anim.destroy(engine);
        engine.release(photo);
      }
    }
  });

  it('matches reaction_diffusion pixels for fixed seed and step count', async () => {
    const w = 24;
    const h = 18;
    const rgba = makeTestPhoto(w, h);

    const cases: { style: RdStyle; colour: RdColour; stepsPerFrame: number; frames: number }[] = [
      // Even steps/frame (200 total).
      { style: 'coral', colour: 'photo', stepsPerFrame: 20, frames: 10 },
      // Odd steps/frame (200 total, exercises ping-pong state swapping).
      { style: 'maze', colour: 'ink', stepsPerFrame: 25, frames: 8 },
    ];

    for (const c of cases) {
      const iterations = c.stepsPerFrame * c.frames;
      const built = buildPlan('reaction_diffusion', w, h, {
        style: c.style,
        colour: c.colour,
        detail: 150,
        iterations,
      });
      if (!('plan' in built)) throw new Error(built.reason);

      const refEngine = makeCpuEngine();
      const refSrc = refEngine.engine.createImage(w, h, rgba);
      const refOut = refEngine.engine.run(built.plan, refSrc);
      const expected = await refEngine.engine.readPixels(refOut);
      refEngine.engine.release(refOut);
      refEngine.engine.release(refSrc);
      expect(refEngine.liveCount()).toBe(0);

      const animEngine = makeCpuEngine();
      const animSrc = animEngine.engine.createImage(w, h, rgba);
      const anim = new ReactionDiffusionAnimation({
        style: c.style,
        colour: c.colour,
        detail: 150,
        stepsPerFrame: c.stepsPerFrame,
        seed: 7,
      });
      anim.start(animEngine.engine, animSrc);
      let last: EngineImage | null = null;
      for (let f = 0; f < c.frames; f++) {
        last = anim.frame(animEngine.engine, animSrc, []);
      }
      const actual = await animEngine.engine.readPixels(last!);
      expect(Array.from(actual)).toEqual(Array.from(expected));

      anim.destroy(animEngine.engine);
      animEngine.engine.release(animSrc);
      expect(animEngine.liveCount()).toBe(0);
    }
  });

  it('seeds chemical B in a disc preserving (f, k) and resets cleanly', async () => {
    const w = 32;
    const h = 32;
    const rgba = makeTestPhoto(w, h);

    // Run 1: untouched.
    const e1 = makeCpuEngine();
    const s1 = e1.engine.createImage(w, h, rgba);
    const a1 = new ReactionDiffusionAnimation({
      style: 'spots',
      colour: 'ink',
      detail: 32,
      stepsPerFrame: 6,
      seed: 7,
    });
    a1.start(e1.engine, s1);
    const untouched = await e1.engine.readPixels(a1.frame(e1.engine, s1, []));
    a1.destroy(e1.engine);
    e1.engine.release(s1);

    // Run 2: seeded at center, check state grid directly and verify output changed.
    const e2 = makeCpuEngine();
    const s2 = e2.engine.createImage(w, h, rgba);
    const a2 = new ReactionDiffusionAnimation({
      style: 'spots',
      colour: 'ink',
      detail: 32,
      stepsPerFrame: 0,
      seed: 7,
    });
    a2.start(e2.engine, s2);
    const initialState = new Float32Array(e2.runs[0].output.bytes.slice().buffer);
    a2.frame(e2.engine, s2, [{ x: 0.5, y: 0.5, radius: 0.15 }]);
    // After 1 rd_seed pass (odd), stateA was swapped to runs[2].extras['b'].
    const seededState = new Float32Array(e2.runs[2].extras['b'].bytes.buffer);
    let insideCount = 0;
    let outsideCount = 0;
    const r = 0.15 * 32;
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const o = (y * 32 + x) * 4;
        const dx = x + 0.5 - 16;
        const dy = y + 0.5 - 16;
        // f and k (.zw) must be preserved everywhere.
        expect(seededState[o + 2]).toBe(initialState[o + 2]);
        expect(seededState[o + 3]).toBe(initialState[o + 3]);
        if (dx * dx + dy * dy <= r * r) {
          insideCount++;
          expect(seededState[o]).toBe(0.5);
          expect(seededState[o + 1]).toBe(1.0);
        } else {
          outsideCount++;
          expect(seededState[o]).toBe(initialState[o]);
          expect(seededState[o + 1]).toBe(initialState[o + 1]);
        }
      }
    }
    expect(insideCount).toBeGreaterThan(20);
    expect(outsideCount).toBeGreaterThan(900);
    a2.destroy(e2.engine);
    e2.engine.release(s2);

    // Run 3: seeded with stepping changes pixels, and reset() restores untouched output.
    const e3 = makeCpuEngine();
    const s3 = e3.engine.createImage(w, h, rgba);
    const a3 = new ReactionDiffusionAnimation({
      style: 'spots',
      colour: 'ink',
      detail: 32,
      stepsPerFrame: 6,
      seed: 7,
    });
    a3.start(e3.engine, s3);
    const touched = await e3.engine.readPixels(
      a3.frame(e3.engine, s3, [{ x: 0.5, y: 0.5, radius: 0.15 }]),
    );
    let diffs = 0;
    for (let i = 0; i < touched.length; i++) if (touched[i] !== untouched[i]) diffs++;
    expect(diffs).toBeGreaterThan(0);

    a3.reset(e3.engine, s3);
    const afterReset = await e3.engine.readPixels(a3.frame(e3.engine, s3, []));
    expect(Array.from(afterReset)).toEqual(Array.from(untouched));
    a3.destroy(e3.engine);
    e3.engine.release(s3);
    expect(e3.liveCount()).toBe(0);
  });

  it('caps extreme aspect-ratio grids at 1024 cells per side like reaction_diffusion', () => {
    for (const [w, h] of [
      [100, 20000],
      [20000, 100],
      [1, 5000],
      [4000, 3000],
    ]) {
      const g = rdGridSize(w, h, 1000);
      expect(Math.max(g.width, g.height)).toBeLessThanOrEqual(1024);
      expect(Math.min(g.width, g.height)).toBeGreaterThanOrEqual(8);
    }
  });

  it('integrates with Animator for start, touch, reset, and destroy', async () => {
    const { engine, presented, liveCount } = makeCpuEngine();
    const photo = engine.createImage(24, 16, makeTestPhoto(24, 16));
    const anim = new ReactionDiffusionAnimation({ detail: 16, stepsPerFrame: 2 });
    const pending: (() => void)[] = [];
    const animator = new Animator(engine, anim, photo, {
      canvas: {} as HTMLCanvasElement,
      requestFrame: (cb) => {
        pending.push(cb);
        return pending.length;
      },
      cancelFrame: () => {},
    });

    await animator.start();
    expect(presented).toHaveLength(1);
    expect(anim.steps).toBe(2);

    animator.touch({ x: 0.5, y: 0.5, radius: 0.1 });
    pending.shift()?.();
    for (let n = 0; n < 5; n++) await Promise.resolve();
    expect(presented).toHaveLength(2);
    expect(anim.steps).toBe(4);

    await animator.reset();
    expect(anim.steps).toBe(2);

    animator.destroy();
    engine.release(photo);
    expect(liveCount()).toBe(0);
  });
});

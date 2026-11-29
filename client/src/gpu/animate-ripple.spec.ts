import { COMMON } from '../../../server/lib/webgpu/common';
import type { NativePlan, PlanArg, PlanPass } from '../../../server/lib/webgpu/engine';
import { makeKernel, parseArgs } from '../../../server/lib/webgpu/kernel';
import KERNELS from '../../../server/lib/webgpu/kernels';
import { Animator } from './animation';
import { RippleAnimation, waveGridSize } from './animate-ripple';
import type { EngineImage, FilterEngine } from './engine-api';
import { GlEngine } from './webgl2/engine';
import { glKernel, glKernelKind } from './webgl2/kernels';

interface SoftImage extends EngineImage {
  id: number;
  bytes: Uint8Array;
  released: boolean;
}

interface RecordedRun {
  plan: NativePlan;
  extras: Record<string, SoftImage>;
  outputSize?: { width: number; height: number };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function roundEven(v: number): number {
  const f = Math.floor(v);
  const d = v - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

function satU8(v: number): number {
  return roundEven(clamp(v, 0, 255));
}

function f4At(state: Float32Array, x: number, y: number, w: number, h: number): number {
  const cx = clamp(x, 0, w - 1);
  const cy = clamp(y, 0, h - 1);
  return state[(cy * w + cx) * 4];
}

function linearStateX(state: Float32Array, px: number, py: number, w: number, h: number): number {
  const qx = px - 0.5;
  const qy = py - 0.5;
  const fx = Math.floor(qx);
  const fy = Math.floor(qy);
  const tx = qx - fx;
  const ty = qy - fy;
  const a = f4At(state, fx, fy, w, h);
  const b = f4At(state, fx + 1, fy, w, h);
  const d = f4At(state, fx, fy + 1, w, h);
  const e = f4At(state, fx + 1, fy + 1, w, h);
  const top = a + (b - a) * tx;
  const bot = d + (e - d) * tx;
  return top + (bot - top) * ty;
}

function sampleRgba(
  src: Uint8Array,
  px: number,
  py: number,
  w: number,
  h: number,
): [number, number, number, number] {
  const qx = px - 0.5;
  const qy = py - 0.5;
  const fx = Math.floor(qx);
  const fy = Math.floor(qy);
  const tx = qx - fx;
  const ty = qy - fy;
  const premul = (x: number, y: number): [number, number, number, number] => {
    const cx = clamp(x, 0, w - 1);
    const cy = clamp(y, 0, h - 1);
    const o = (cy * w + cx) * 4;
    const a = src[o + 3] / 255;
    return [(src[o] / 255) * a, (src[o + 1] / 255) * a, (src[o + 2] / 255) * a, a];
  };
  const p00 = premul(fx, fy);
  const p10 = premul(fx + 1, fy);
  const p01 = premul(fx, fy + 1);
  const p11 = premul(fx + 1, fy + 1);
  const m = [0, 1, 2, 3].map((k) => {
    const top = p00[k] + (p10[k] - p00[k]) * tx;
    const bot = p01[k] + (p11[k] - p01[k]) * tx;
    return top + (bot - top) * ty;
  });
  if (m[3] > 0) return [m[0] / m[3], m[1] / m[3], m[2] / m[3], m[3]];
  return [0, 0, 0, 0];
}

function wavePow32(v: number): number {
  const a = v * v;
  const b = a * a;
  const c = b * b;
  const d = c * c;
  return d * d;
}

function argNum(arg: PlanArg): number {
  if ('int' in arg) return Math.round(arg.int);
  if ('float' in arg) return arg.float;
  throw new Error('Expected scalar argument');
}

function argBufName(arg: PlanArg): string {
  if ('buf' in arg) return arg.buf;
  if ('img' in arg) return arg.img;
  throw new Error('Expected buffer argument');
}

// Faithful software reference execution of the four wave_* kernels, matching
// server/lib/webgpu/kernels/wave.js, while tracking GPU image allocations and
// enforcing engine.run() invariants (valid args, no in-place aliasing, no
// extras output).
function createSoftwareEngine(options: { failOnRun?: number } = {}) {
  let nextId = 1;
  let live = 0;
  let runCount = 0;
  const runs: RecordedRun[] = [];
  const presented: SoftImage[] = [];

  const makeImage = (width: number, height: number, bytes: Uint8Array): SoftImage => {
    live++;
    return { id: nextId++, width, height, bytes, released: false };
  };

  const execPass = (pass: PlanPass, buffers: Map<string, Uint8Array>) => {
    const spec = KERNELS[pass.kernel as keyof typeof KERNELS];
    if (!spec) throw new Error('Unknown kernel: ' + pass.kernel);
    const decls = parseArgs(spec.args);
    expect(pass.args.length, pass.kernel + ' arg count').toBe(decls.length);

    const getBuf = (idx: number) => {
      const name = argBufName(pass.args[idx]);
      const buf = buffers.get(name);
      if (!buf) throw new Error(pass.kernel + ': missing buffer ' + name);
      return buf;
    };

    switch (pass.kernel) {
      case 'wave_init': {
        const out = new Float32Array(getBuf(0).buffer);
        const gw = argNum(pass.args[1]);
        const gh = argNum(pass.args[2]);
        expect(out.length).toBeGreaterThanOrEqual(gw * gh * 4);
        out.fill(0);
        break;
      }
      case 'wave_seed': {
        expect(argBufName(pass.args[0])).not.toBe(argBufName(pass.args[1]));
        const input = new Float32Array(getBuf(0).buffer);
        const output = new Float32Array(getBuf(1).buffer);
        const gw = argNum(pass.args[2]);
        const gh = argNum(pass.args[3]);
        const cx = argNum(pass.args[4]);
        const cy = argNum(pass.args[5]);
        const r = Math.max(argNum(pass.args[6]), 0.5);
        const amp = argNum(pass.args[7]);
        for (let y = 0; y < gh; y++) {
          for (let x = 0; x < gw; x++) {
            const idx = (y * gw + x) * 4;
            const dx = x + 0.5 - cx;
            const dy = y + 0.5 - cy;
            const d = Math.hypot(dx, dy);
            let h = input[idx];
            if (d < r) {
              const drop = 0.5 * (1 + Math.cos((Math.PI * d) / r));
              h = clamp(h + amp * drop, -2, 2);
            }
            output[idx] = h;
            output[idx + 1] = input[idx + 1];
            output[idx + 2] = 0;
            output[idx + 3] = 0;
          }
        }
        break;
      }
      case 'wave_step': {
        expect(argBufName(pass.args[0])).not.toBe(argBufName(pass.args[1]));
        const input = new Float32Array(getBuf(0).buffer);
        const output = new Float32Array(getBuf(1).buffer);
        const gw = argNum(pass.args[2]);
        const gh = argNum(pass.args[3]);
        const damping = argNum(pass.args[4]);
        for (let y = 0; y < gh; y++) {
          const yu = Math.max(y - 1, 0);
          const yd = Math.min(y + 1, gh - 1);
          for (let x = 0; x < gw; x++) {
            const xl = Math.max(x - 1, 0);
            const xr = Math.min(x + 1, gw - 1);
            const idx = (y * gw + x) * 4;
            const curr = input[idx];
            const prev = input[idx + 1];
            const left = input[(y * gw + xl) * 4];
            const right = input[(y * gw + xr) * 4];
            const up = input[(yu * gw + x) * 4];
            const down = input[(yd * gw + x) * 4];
            const next = clamp((0.5 * (left + right + up + down) - prev) * damping, -2, 2);
            output[idx] = next;
            output[idx + 1] = curr;
            output[idx + 2] = 0;
            output[idx + 3] = 0;
          }
        }
        break;
      }
      case 'wave_render': {
        const state = new Float32Array(getBuf(0).buffer);
        const src = getBuf(1);
        const dst = getBuf(2);
        const width = argNum(pass.args[3]);
        const height = argNum(pass.args[4]);
        const gw = argNum(pass.args[5]);
        const gh = argNum(pass.args[6]);
        const refraction = argNum(pass.args[7]);
        const lLen = Math.hypot(-0.6, -0.6, 0.8);
        const lx = -0.6 / lLen;
        const ly = -0.6 / lLen;
        const lz = 0.8 / lLen;
        const hLen = Math.hypot(lx, ly, lz + 1);
        const hx = lx / hLen;
        const hy = ly / hLen;
        const hz = (lz + 1) / hLen;
        const baseSpec = wavePow32(Math.max(hz, 0));

        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const gpx = ((x + 0.5) * gw) / width;
            const gpy = ((y + 0.5) * gh) / height;
            const hl = linearStateX(state, gpx - 1, gpy, gw, gh);
            const hr = linearStateX(state, gpx + 1, gpy, gw, gh);
            const hu = linearStateX(state, gpx, gpy - 1, gw, gh);
            const hd = linearStateX(state, gpx, gpy + 1, gw, gh);
            const gx = (hr - hl) * 0.5;
            const gy = (hd - hu) * 0.5;
            const o = (y * width + x) * 4;
            if (gx === 0 && gy === 0) {
              dst[o] = src[o];
              dst[o + 1] = src[o + 1];
              dst[o + 2] = src[o + 2];
              dst[o + 3] = src[o + 3];
            } else {
              const spx = x + 0.5 + gx * refraction;
              const spy = y + 0.5 + gy * refraction;
              const [sr, sg, sb, sa] = sampleRgba(src, spx, spy, width, height);
              const nLen = Math.hypot(-gx * 2.5, -gy * 2.5, 1);
              const nx = (-gx * 2.5) / nLen;
              const ny = (-gy * 2.5) / nLen;
              const nz = 1 / nLen;
              const slope2 = gx * gx + gy * gy;
              const mask = Math.min(slope2 * 10000, 1) * sa;
              const ndh = Math.max(nx * hx + ny * hy + nz * hz, 0);
              const spec = Math.max(wavePow32(ndh) - baseSpec, 0);
              const shade = (nx * lx + ny * ly + nz * lz - lz) * 0.14;
              const highlight = (spec * 0.45 + shade) * mask;
              dst[o] = satU8(clamp(sr + highlight, 0, 1) * 255);
              dst[o + 1] = satU8(clamp(sg + highlight, 0, 1) * 255);
              dst[o + 2] = satU8(clamp(sb + highlight, 0, 1) * 255);
              dst[o + 3] = satU8(sa * 255);
            }
          }
        }
        break;
      }
      default:
        throw new Error('Unsupported kernel in test harness: ' + pass.kernel);
    }
  };

  const engine = {
    backend: 'WebGPU' as const,
    preparePipelines: vi.fn(async () => {}),
    createImage(width: number, height: number, rgba?: ArrayBufferView): SoftImage {
      const bytes = new Uint8Array(width * height * 4);
      if (rgba) bytes.set(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength));
      return makeImage(width, height, bytes);
    },
    run(
      plan: NativePlan,
      src: EngineImage,
      extras: Record<string, EngineImage> = {},
      outputSize?: { width: number; height: number },
    ): SoftImage {
      runCount++;
      if (options.failOnRun === runCount) throw new Error('simulated GPU allocation failure');
      const srcImg = src as SoftImage;
      expect(srcImg.released).toBe(false);
      const extrasMap: Record<string, SoftImage> = {};
      const buffers = new Map<string, Uint8Array>([['src', srcImg.bytes]]);
      for (const [k, v] of Object.entries(extras)) {
        const img = v as SoftImage;
        expect(img.released, 'extra ' + k + ' must be live').toBe(false);
        extrasMap[k] = img;
        buffers.set(k, img.bytes);
      }
      // Enforce that plan.output is always allocated by plan.buffers (never an extras input).
      expect(plan.buffers.some((b) => b.name === plan.output)).toBe(true);
      for (const b of plan.buffers) {
        const bytes = new Uint8Array(b.bytes);
        if (b.init) bytes.set(new Uint8Array(b.init.buffer, b.init.byteOffset, b.init.byteLength));
        buffers.set(b.name, bytes);
      }
      for (const pass of plan.passes) execPass(pass, buffers);
      runs.push({ plan, extras: extrasMap, outputSize });
      const outBytes = buffers.get(plan.output)!;
      return makeImage(
        outputSize ? outputSize.width : srcImg.width,
        outputSize ? outputSize.height : srcImg.height,
        outBytes,
      );
    },
    release(img: EngineImage | null | undefined): void {
      if (!img) return;
      const soft = img as SoftImage;
      expect(soft.released, 'double release on image ' + soft.id).toBe(false);
      soft.released = true;
      live--;
    },
    present: vi.fn((img: EngineImage) => {
      presented.push(img as SoftImage);
    }),
    done: vi.fn(async () => {}),
    takeError: () => null,
  };

  return {
    engine: engine as unknown as FilterEngine,
    runs,
    presented,
    live: () => live,
  };
}

function makeTestPhoto(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      // High-contrast checkerboard + gradient + transparent corner so refraction,
      // calm-water identity, and alpha preservation are all observable.
      const check = ((x >> 2) + (y >> 2)) % 2 === 0 ? 40 : 210;
      rgba[o] = check;
      rgba[o + 1] = Math.round((x / Math.max(width - 1, 1)) * 220) + 20;
      rgba[o + 2] = Math.round((y / Math.max(height - 1, 1)) * 220) + 20;
      if (x < 3 && y < 3) {
        // Hidden RGB under alpha = 0
        rgba[o] = 17;
        rgba[o + 1] = 29;
        rgba[o + 2] = 43;
        rgba[o + 3] = 0;
      } else if (x < 6 && y < 6) {
        rgba[o + 3] = 128;
      } else {
        rgba[o + 3] = 255;
      }
    }
  }
  return rgba;
}

describe('wave kernels (WGSL + WebGL2 compilation)', () => {
  const WAVE_KERNELS = ['wave_init', 'wave_seed', 'wave_step', 'wave_render'] as const;

  it('builds valid WGSL sources for all four wave kernels', () => {
    for (const name of WAVE_KERNELS) {
      const spec = KERNELS[name];
      expect(spec, name).toBeDefined();
      const k = makeKernel(name, spec, COMMON);
      expect(k.source, name).toContain('fn main(');
      expect(k.bindings.length, name).toBeGreaterThan(0);
    }
    const render = makeKernel('wave_render', KERNELS['wave_render'], COMMON);
    expect(render.source).toContain('linear_state(');
    expect(render.source).toContain('sample_rgba_src(');
  });

  it('compiles all four wave kernels to WebGL2 GLSL GPU shaders', () => {
    for (const name of WAVE_KERNELS) {
      expect(glKernelKind(name), name).toBe('gpu');
      expect(GlEngine.hasKernel(name), name).toBe(true);
      const gl = glKernel(name, 4096);
      expect(gl.source, name).toContain('void _kernel(uvec3 gid) {');
      expect(gl.source, name).not.toMatch(/\b(let|fn|vec[234][fiu]|f32|i32|u32)\b/);
    }
    expect(glKernel('wave_init', 4096).perTexel).toBe(1);
    expect(glKernel('wave_seed', 4096).perTexel).toBe(1);
    expect(glKernel('wave_step', 4096).perTexel).toBe(1);
    expect(glKernel('wave_render', 4096).perTexel).toBe(4);
    expect(glKernel('wave_render', 4096).maySkip).toBe(false);
  });
});

describe('waveGridSize', () => {
  it('caps the longer side while preserving aspect ratio and never upscaling', () => {
    expect(waveGridSize(768, 512, 384)).toEqual({ width: 384, height: 256 });
    expect(waveGridSize(512, 768, 384)).toEqual({ width: 256, height: 384 });
    expect(waveGridSize(64, 48, 384)).toEqual({ width: 64, height: 48 });
    expect(waveGridSize(1, 1, 384)).toEqual({ width: 1, height: 1 });
    expect(waveGridSize(4000, 20, 384)).toEqual({ width: 384, height: 2 });
  });
});

describe('RippleAnimation', () => {
  it('declares the four wave kernels in order', () => {
    const anim = new RippleAnimation();
    expect(anim.kernels).toEqual(['wave_init', 'wave_seed', 'wave_step', 'wave_render']);
  });

  it('allocates persistent float4 ping-pong buffers, sequences passes, and cleans up all GPU images', () => {
    const { engine, runs, live } = createSoftwareEngine();
    const photo = engine.createImage(64, 48, makeTestPhoto(64, 48));
    expect(live()).toBe(1);

    const anim = new RippleAnimation({ damping: 0.98, refraction: 20, stepsPerFrame: 2 });
    anim.start(engine, photo);
    expect(live()).toBe(3); // photo + stateA + stateB
    expect(runs.length).toBe(2);
    for (const r of runs) {
      expect(r.plan.buffers).toEqual([{ name: 'state', bytes: 64 * 48 * 16 }]);
      expect(r.plan.passes.map((p) => p.kernel)).toEqual(['wave_init']);
      expect(r.plan.passes[0].global).toEqual([64, 48]);
      expect(r.outputSize).toEqual({ width: 64, height: 48 });
    }

    // Frame with 1 touch -> 1 wave_seed + 2 wave_step (3 total, odd -> swaps stateA/stateB) + wave_render
    const firstStateA = runs[0].plan.output;
    expect(firstStateA).toBe('state');
    const out1 = anim.frame(engine, photo, [{ x: 0.25, y: 0.5, radius: 0.1 }]);
    expect(live()).toBe(4); // photo + stateA + stateB + display
    const frame1 = runs[2];
    expect(frame1.plan.passes.map((p) => p.kernel)).toEqual([
      'wave_seed',
      'wave_step',
      'wave_step',
      'wave_render',
    ]);
    // Normalized (0.25, 0.5) on 64x48 grid -> (16, 24), radius 0.1 * 48 = 4.8.
    const seedArgs = frame1.plan.passes[0].args;
    expect(seedArgs[4]).toEqual({ float: 16 });
    expect(seedArgs[5]).toEqual({ float: 24 });
    expect((seedArgs[6] as { float: number }).float).toBeCloseTo(4.8);
    expect(frame1.plan.passes[0].global).toEqual([64, 48]);
    // Odd number of seed+step passes means wave_render reads 'b' and next frame swaps stateA/stateB.
    expect(frame1.plan.passes[3].args[0]).toEqual({
      img: 'b',
      width: 64,
      height: 48,
      format: 'rgba32f',
    });
    expect(frame1.plan.passes[3].args[7]).toEqual({ float: 20 });

    // Second frame with 0 touches should read the swapped latest state as 'a' and release out1.
    const out2 = anim.frame(engine, photo, []);
    expect(live()).toBe(4);
    expect((out1 as SoftImage).released).toBe(true);
    expect((out2 as SoftImage).released).toBe(false);
    expect(runs[3].extras['a']).toBe(frame1.extras['b']);
    expect(runs[3].extras['b']).toBe(frame1.extras['a']);
    expect(runs[3].plan.passes.map((p) => p.kernel)).toEqual([
      'wave_step',
      'wave_step',
      'wave_render',
    ]);

    // Reset re-runs wave_init and releases previous state and display.
    anim.reset(engine, photo);
    expect(live()).toBe(3);
    expect((out2 as SoftImage).released).toBe(true);
    expect(runs.slice(-2).map((r) => r.plan.passes[0].kernel)).toEqual(['wave_init', 'wave_init']);

    // Destroy releases everything owned by RippleAnimation (leaving only caller's photo).
    anim.destroy(engine);
    anim.destroy(engine); // idempotent
    expect(live()).toBe(1);
    engine.release(photo);
    expect(live()).toBe(0);
  });

  it('releases the first state buffer if allocating the second fails during start()', () => {
    const { engine, live } = createSoftwareEngine({ failOnRun: 2 });
    const photo = engine.createImage(16, 16, makeTestPhoto(16, 16));
    const anim = new RippleAnimation();
    expect(() => anim.start(engine, photo)).toThrow(/simulated GPU allocation failure/);
    expect(live()).toBe(1); // only photo remains live
    engine.release(photo);
    expect(live()).toBe(0);
  });

  it('renders the photo bit-for-bit unchanged on calm water and after reset()', () => {
    const { engine } = createSoftwareEngine();
    const srcBytes = makeTestPhoto(32, 24);
    const photo = engine.createImage(32, 24, srcBytes);
    const anim = new RippleAnimation({ stepsPerFrame: 2 });
    anim.start(engine, photo);

    const calm1 = anim.frame(engine, photo, []) as SoftImage;
    expect(Array.from(calm1.bytes)).toEqual(Array.from(srcBytes));

    const calm2 = anim.frame(engine, photo, []) as SoftImage;
    expect(Array.from(calm2.bytes)).toEqual(Array.from(srcBytes));

    // Stir the water -> pixels change
    const stirred = anim.frame(engine, photo, [{ x: 0.5, y: 0.5, radius: 0.15 }]) as SoftImage;
    let diff = 0;
    for (let i = 0; i < srcBytes.length; i++) diff += Math.abs(stirred.bytes[i] - srcBytes[i]);
    expect(diff).toBeGreaterThan(0);

    // Reset -> calm again, bit-for-bit identical to srcBytes
    anim.reset(engine, photo);
    const afterReset = anim.frame(engine, photo, []) as SoftImage;
    expect(Array.from(afterReset.bytes)).toEqual(Array.from(srcBytes));

    anim.destroy(engine);
    engine.release(photo);
  });

  it('propagates symmetric circular ripples, stays bounded under repeated drags, and damps back to calm', () => {
    const { engine, runs } = createSoftwareEngine();
    const w = 32;
    const h = 32;
    const srcBytes = makeTestPhoto(w, h);
    const photo = engine.createImage(w, h, srcBytes);
    const anim = new RippleAnimation({ damping: 0.96, refraction: 24, stepsPerFrame: 2 });
    anim.start(engine, photo);

    // Drop exactly at the center (0.5, 0.5) on a 32x32 grid.
    anim.frame(engine, photo, [{ x: 0.5, y: 0.5, radius: 0.15 }]);
    // Advance a few frames so the ring expands outward.
    for (let f = 0; f < 4; f++) anim.frame(engine, photo, []);

    const lastRun = runs.at(-1)!;
    const latestState = new Float32Array(lastRun.extras['a'].bytes.buffer);
    // Check 4-way symmetry around center (cells 15 & 16 mirror each other).
    const hLeft = latestState[(15 * w + 10) * 4];
    const hRight = latestState[(15 * w + 21) * 4];
    const hUp = latestState[(10 * w + 15) * 4];
    const hDown = latestState[(21 * w + 15) * 4];
    expect(Math.abs(hLeft)).toBeGreaterThan(0.01);
    expect(hLeft).toBeCloseTo(hRight, 5);
    expect(hLeft).toBeCloseTo(hUp, 5);
    expect(hLeft).toBeCloseTo(hDown, 5);

    const energyAfterDrop = latestState.reduce((acc, v, i) => (i % 4 === 0 ? acc + v * v : acc), 0);
    expect(energyAfterDrop).toBeGreaterThan(0.1);

    // Run 60 calm frames -> damping strictly decays wave energy.
    for (let f = 0; f < 60; f++) anim.frame(engine, photo, []);
    const decayedState = new Float32Array(runs.at(-1)!.extras['a'].bytes.buffer);
    const energyLater = decayedState.reduce((acc, v, i) => (i % 4 === 0 ? acc + v * v : acc), 0);
    expect(energyLater).toBeLessThan(energyAfterDrop * 0.05);

    // Hammer the exact same spot with 50 overlapping touches in one frame:
    // heights must stay cleanly clamped to [-2, 2] with zero NaN/Inf.
    const burst = Array.from({ length: 50 }, () => ({ x: 0.5, y: 0.5, radius: 0.2 }));
    const out = anim.frame(engine, photo, burst) as SoftImage;
    const clampedState = new Float32Array(runs.at(-1)!.extras['a'].bytes.buffer);
    let maxAbs = 0;
    for (let i = 0; i < clampedState.length; i++) {
      expect(Number.isFinite(clampedState[i])).toBe(true);
      maxAbs = Math.max(maxAbs, Math.abs(clampedState[i]));
    }
    expect(maxAbs).toBeLessThanOrEqual(2.0);
    expect(maxAbs).toBeGreaterThan(0.5);
    expect(out.bytes.length).toBe(w * h * 4);

    anim.destroy(engine);
    engine.release(photo);
  });

  it('produces visible specular caustic ripples even on a solid-colour photo and preserves alpha', () => {
    const { engine } = createSoftwareEngine();
    const w = 32;
    const h = 32;
    const solid = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      solid.set([80, 110, 140, 200], i * 4);
    }
    const photo = engine.createImage(w, h, solid);
    const anim = new RippleAnimation({ stepsPerFrame: 2 });
    anim.start(engine, photo);

    const out = anim.frame(engine, photo, [{ x: 0.5, y: 0.5, radius: 0.2 }]) as SoftImage;
    let changedRgb = 0;
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      if (out.bytes[o] !== 80 || out.bytes[o + 1] !== 110 || out.bytes[o + 2] !== 140) {
        changedRgb++;
      }
      // Uniform alpha 200 stays preserved everywhere.
      expect(out.bytes[o + 3]).toBe(200);
    }
    expect(changedRgb).toBeGreaterThan(10);

    anim.destroy(engine);
    engine.release(photo);
  });

  it('runs cleanly inside Animator through start, touch, frame ticks, reset, and destroy', async () => {
    const { engine, presented, live } = createSoftwareEngine();
    const photo = engine.createImage(32, 24, makeTestPhoto(32, 24));
    const anim = new RippleAnimation();
    const pending: (() => void)[] = [];
    const animator = new Animator(engine, anim, photo, {
      canvas: {} as HTMLCanvasElement,
      requestFrame: (fn) => {
        pending.push(fn);
        return pending.length;
      },
      cancelFrame: () => {
        pending.length = 0;
      },
      now: () => 0,
    });

    await animator.start();
    expect(engine.preparePipelines).toHaveBeenCalledWith([
      'wave_init',
      'wave_seed',
      'wave_step',
      'wave_render',
    ]);
    expect(presented.length).toBe(1);

    animator.touch({ x: 0.5, y: 0.5, radius: 0.1 });
    pending.shift()?.();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(presented.length).toBe(2);

    await animator.reset();
    expect(presented.length).toBe(3);

    animator.destroy();
    expect(live()).toBe(1);
    engine.release(photo);
    expect(live()).toBe(0);
  });
});

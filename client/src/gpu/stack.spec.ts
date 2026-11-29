import { GpuEngine as CoreEngine } from '../../../server/lib/webgpu/engine';
import { GpuEngine, GpuImage, NativePlan, PassTiming, PlanArg } from './engine';
import { buildPlan } from './filters';
import { StackLayer, StackRenderer } from './stack';
import { glKernel } from './webgl2/kernels';

interface RecordedRun {
  kernels: string[];
  size: string;
  passes: NativePlan['passes'];
  buffers: NativePlan['buffers'];
  extras: Record<string, GpuImage>;
}

// Stands in for the GPU: records each plan it's asked to run.
function fakeEngine() {
  const runs: RecordedRun[] = [];
  let live = 0;
  let nextId = 1;
  const image = (width: number, height: number): GpuImage => {
    live++;
    return {
      buffer: { id: nextId++, destroy() {} } as unknown as GPUBuffer,
      width,
      height,
    };
  };
  const engine = {
    createImage: (w: number, h: number) => image(w, h),
    run(
      plan: NativePlan,
      src: GpuImage,
      extras: Record<string, GpuImage> = {},
      out?: { width: number; height: number },
    ) {
      runs.push({
        kernels: plan.passes.map((p) => p.kernel),
        size: src.width + 'x' + src.height,
        passes: plan.passes,
        buffers: plan.buffers,
        extras: { ...extras },
      });
      return image(out?.width ?? src.width, out?.height ?? src.height);
    },
    release(img: GpuImage | null) {
      if (img) live--;
    },
  };
  return { engine: engine as unknown as GpuEngine, runs, live: () => live };
}

// Minimal mock GPUDevice for testing server/lib/webgpu/engine.js pass profiling.
function fakeWebGpuDevice() {
  let submits = 0;
  let workDoneCalls = 0;
  let liveBuffers = 0;
  const makeBuffer = (size: number) => {
    liveBuffers++;
    let destroyed = false;
    return {
      size,
      getMappedRange: () => new ArrayBuffer(size),
      unmap: () => undefined,
      destroy() {
        if (!destroyed) {
          destroyed = true;
          liveBuffers--;
        }
      },
    };
  };
  const device = {
    lost: new Promise(() => undefined),
    createBuffer: ({ size }: { size: number }) => makeBuffer(size),
    createBindGroupLayout: () => ({}),
    createShaderModule: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => undefined,
        setBindGroup: () => undefined,
        dispatchWorkgroups: () => undefined,
        end: () => undefined,
      }),
      copyBufferToBuffer: () => undefined,
      finish: () => ({}),
    }),
    queue: {
      writeBuffer: () => undefined,
      submit: () => {
        submits++;
      },
      onSubmittedWorkDone: () => {
        workDoneCalls++;
        return Promise.resolve();
      },
    },
  };
  return {
    device: device as unknown as GPUDevice,
    submits: () => submits,
    workDoneCalls: () => workDoneCalls,
    liveBuffers: () => liveBuffers,
  };
}

const MODES = ['normal', 'multiply', 'screen'];
const layer = (tOption: string, extra: Partial<StackLayer> = {}): StackLayer => ({
  tOption,
  params: {},
  amount: 100,
  blend: 'normal',
  ...extra,
});

const intArg = (arg: PlanArg) => ('int' in arg ? arg.int : NaN);
const floatArg = (arg: PlanArg) => ('float' in arg ? arg.float : NaN);

describe('StackRenderer', () => {
  it('runs each layer once, and reruns only from the layer that changed', () => {
    const { engine, runs } = fakeEngine();
    const r = new StackRenderer(engine, MODES);
    r.setSource(new Uint8Array(40 * 30 * 4), 40, 30);
    const layers = [layer('invert'), layer('sepia'), layer('posterize')];
    expect('image' in r.render(layers)).toBe(true);
    expect(runs.map((x) => x.kernels[0])).toEqual(['color_matrix', 'color_matrix', 'posterize']);

    runs.length = 0;
    r.render(layers);
    expect(runs).toEqual([]);

    r.render([layers[0], layer('sepia', { params: { amount: 40 } }), layers[2]]);
    expect(runs.map((x) => x.kernels[0])).toEqual(['color_matrix', 'posterize']);
  });

  it("blends a layer that isn't at full strength in normal mode", () => {
    const { engine, runs } = fakeEngine();
    const r = new StackRenderer(engine, MODES);
    r.setSource(new Uint8Array(8 * 8 * 4), 8, 8);
    r.render([layer('invert', { blend: 'screen', amount: 50 })]);
    expect(runs.map((x) => x.kernels)).toEqual([['color_matrix'], ['blend_layers']]);
  });

  it("stops at a layer the browser can't run, and says why", () => {
    const { engine } = fakeEngine();
    const r = new StackRenderer(engine, MODES);
    r.setSource(new Uint8Array(8 * 8 * 4), 8, 8);
    expect(r.render([layer('invert'), layer('style_candy')])).toEqual({
      unsupported: 1,
      reason: 'runs on the server only',
    });
  });

  it("runs working-size filters at the size the server would, from the full photo's size", () => {
    const { engine, runs } = fakeEngine();
    const r = new StackRenderer(engine, MODES);
    // A 400 x 300 preview of a 4000 x 3000 photo; bilateral works at 1000 px here.
    r.setSource(new Uint8Array(400 * 300 * 4), 400, 300, 4000, 3000);
    r.render([layer('bilateral', { params: { detail: 1000 } })]);
    expect(runs.map((x) => x.kernels[0] + ' ' + x.size)).toEqual([
      'resize 400x300',
      'bilateral 1000x750',
      'resize 1000x750',
    ]);
  });

  it('can cap the working size, for quick thumbnails', () => {
    const { engine, runs } = fakeEngine();
    const r = new StackRenderer(engine, MODES, 200);
    r.setSource(new Uint8Array(100 * 75 * 4), 100, 75, 4000, 3000);
    r.render([layer('bilateral', { params: { detail: 1000 } })]);
    expect(runs.map((x) => x.kernels[0] + ' ' + x.size)).toEqual([
      'resize 100x75',
      'bilateral 200x150',
      'resize 200x150',
    ]);
  });

  it('frees what it made', () => {
    const { engine, live } = fakeEngine();
    const r = new StackRenderer(engine, MODES);
    r.setSource(new Uint8Array(8 * 8 * 4), 8, 8);
    r.render([layer('invert'), layer('sepia', { blend: 'multiply', amount: 30 })]);
    r.render([layer('posterize')]);
    r.destroy();
    expect(live()).toBe(0);
  });

  describe('draft/settle working-size capping and radius scaling', () => {
    it('caps working-size filters to DEFAULT_DRAFT_SIDE in draft mode and refines on settle', () => {
      expect(StackRenderer.DEFAULT_DRAFT_SIDE).toBe(800);
      const { engine, runs, live } = fakeEngine();
      const r = new StackRenderer(engine, MODES);
      r.setSource(new Uint8Array(400 * 300 * 4), 400, 300, 4000, 3000);
      const stack = [layer('kuwahara', { params: { detail: 2000, radius: 0.8 } })];

      r.render(stack, { draft: true });
      expect(runs.map((x) => x.kernels[0] + ' ' + x.size)).toEqual([
        'resize 400x300',
        'kuwahara 800x600',
        'resize 800x600',
      ]);

      // Settling must not reuse the draft cache: it re-renders at exact server size.
      runs.length = 0;
      r.render(stack, { draft: false });
      expect(runs.map((x) => x.kernels[0] + ' ' + x.size)).toEqual([
        'resize 400x300',
        'kuwahara 2000x1500',
        'resize 2000x1500',
      ]);
      // Settled radius matches buildPlan exactly.
      const serverPlan = buildPlan('kuwahara', 2000, 1500, { detail: 2000, radius: 0.8 });
      expect('plan' in serverPlan).toBe(true);
      if ('plan' in serverPlan) {
        expect(runs[1].passes[0].args.slice(4)).toEqual(serverPlan.plan.passes[0].args.slice(4));
      }

      // Calling draft with a custom cap respects draftMaxWorkingSide.
      runs.length = 0;
      r.render([layer('kuwahara', { params: { detail: 2000, radius: 1.0 } })], {
        draft: true,
        draftMaxWorkingSide: 600,
      });
      expect(runs.map((x) => x.kernels[0] + ' ' + x.size)).toEqual([
        'resize 400x300',
        'kuwahara 600x450',
        'resize 600x450',
      ]);

      r.destroy();
      expect(live()).toBe(0);
    });

    it('scales pixel-space radii in draft mode and matches server on settle', () => {
      const { engine, runs, live } = fakeEngine();
      const r = new StackRenderer(engine, MODES);
      r.setSource(new Uint8Array(400 * 300 * 4), 400, 300, 4000, 3000);

      // Bilateral: radius 5 at detail 2000 -> cap 800 (scale 0.4) => radius 2, sigma_s 1.
      const bil = [layer('bilateral', { params: { detail: 2000, radius: 5, iterations: 2 } })];
      r.render(bil, { draft: true });
      const bilDraftPass = runs[1].passes[0];
      expect(runs[1].size).toBe('800x600');
      expect(intArg(bilDraftPass.args[4])).toBe(2);
      expect(floatArg(bilDraftPass.args[5])).toBe(1);

      // Small bilateral radius 2 at detail 2000 (2 * 0.4 = 0.8) clamps to 1, not slider min 2.
      runs.length = 0;
      r.render([layer('bilateral', { params: { detail: 2000, radius: 2, iterations: 1 } })], {
        draft: true,
      });
      // Reused working copy 800x600, so bilateral is runs[0]!
      expect(runs[0].kernels).toEqual(['bilateral']);
      expect(intArg(runs[0].passes[0].args[4])).toBe(1);
      expect(floatArg(runs[0].passes[0].args[5])).toBe(1);

      // Settling bilateral restores exact server size (2000x1500) and radius 5, sigma_s 2.5.
      runs.length = 0;
      r.render(bil, { draft: false });
      expect(runs[1].size).toBe('2000x1500');
      expect(intArg(runs[1].passes[0].args[4])).toBe(5);
      expect(floatArg(runs[1].passes[0].args[5])).toBe(2.5);

      // Median: radius 3 at detail 1200 -> cap 800 (scale 2/3) => radius 2.
      runs.length = 0;
      const med = [layer('median', { params: { detail: 1200, radius: 3 } })];
      r.render(med, { draft: true });
      expect(runs[1].size).toBe('800x600');
      expect(intArg(runs[1].passes[0].args[4])).toBe(2);

      // Median at detail 4000, radius 3 -> cap 800 (scale 0.2) => radius clamped to 1.
      runs.length = 0;
      r.render([layer('median', { params: { detail: 4000, radius: 3 } })], { draft: true });
      expect(runs[0].kernels).toEqual(['median']);
      expect(intArg(runs[0].passes[0].args[4])).toBe(1);

      // Settling median restores exact detail 1200 and radius 3.
      runs.length = 0;
      r.render(med, { draft: false });
      expect(runs[1].size).toBe('1200x900');
      expect(intArg(runs[1].passes[0].args[4])).toBe(3);

      r.destroy();
      expect(live()).toBe(0);
    });

    it('preserves already-settled upstream layers when drafting a downstream layer', () => {
      const { engine, runs, live } = fakeEngine();
      const r = new StackRenderer(engine, MODES);
      r.setSource(new Uint8Array(400 * 300 * 4), 400, 300, 4000, 3000);

      const paint = layer('oil_paint', { params: { detail: 1600, radius: 1.0 } });
      r.render([paint, layer('sepia', { params: { amount: 40 } })], { draft: false });
      expect(runs.some((x) => x.kernels.includes('anisotropic_kuwahara'))).toBe(true);

      // Dragging sepia's slider in draft mode must NOT downgrade/re-run settled oil_paint.
      runs.length = 0;
      r.render([paint, layer('sepia', { params: { amount: 75 } })], { draft: true });
      expect(runs.map((x) => x.kernels)).toEqual([['color_matrix']]);

      // Settling after sepia drag hits both caches (0 runs).
      runs.length = 0;
      r.render([paint, layer('sepia', { params: { amount: 75 } })], { draft: false });
      expect(runs).toEqual([]);

      // Conversely, a non-working-size layer before a drafted painterly layer stays cached on settle.
      runs.length = 0;
      const inv = layer('invert');
      r.render([inv, paint], { draft: true });
      expect(runs[0].kernels).toEqual(['color_matrix']);
      runs.length = 0;
      r.render([inv, paint], { draft: false });
      expect(runs.some((x) => x.kernels.includes('color_matrix'))).toBe(false);
      expect(runs.some((x) => x.kernels.includes('anisotropic_kuwahara'))).toBe(true);

      r.destroy();
      expect(live()).toBe(0);
    });
  });

  describe('intra-filter intermediate caching', () => {
    it('caches working copy and orient tensor for oil_paint across radius/sharpness moves', () => {
      const { engine, runs, live } = fakeEngine();
      const r = new StackRenderer(engine, MODES);
      r.setSource(new Uint8Array(400 * 300 * 4), 400, 300, 4000, 3000);

      // First render: resize down + 4 tensor passes + anisotropic_kuwahara + resize up.
      r.render([layer('oil_paint', { params: { detail: 1600, radius: 1.0, sharpness: 8 } })], {
        draft: true,
      });
      expect(runs.map((x) => x.kernels)).toEqual([
        ['resize'],
        ['structure_tensor', 'convolve_f4', 'convolve_f4', 'tensor_orientation'],
        ['anisotropic_kuwahara'],
        ['resize'],
      ]);
      expect(runs[1].size).toBe('800x600');
      // Orient buffer must be float4 (16 bytes/pixel) so WebGL2 & WebGPU both allocate full state.
      expect(runs[1].buffers.every((b) => b.bytes === 800 * 600 * 16)).toBe(true);
      const orientImg = runs[2].extras['orient'];
      expect(orientImg).toBeDefined();

      // Dragging radius skips resize down AND all 4 tensor passes!
      runs.length = 0;
      r.render([layer('oil_paint', { params: { detail: 1600, radius: 1.3, sharpness: 8 } })], {
        draft: true,
      });
      expect(runs.map((x) => x.kernels)).toEqual([['anisotropic_kuwahara'], ['resize']]);
      expect(runs[0].size).toBe('800x600');
      expect(runs[0].extras['orient']).toBe(orientImg);

      // Dragging sharpness also hits both caches.
      runs.length = 0;
      r.render([layer('oil_paint', { params: { detail: 1600, radius: 1.3, sharpness: 14 } })], {
        draft: true,
      });
      expect(runs.map((x) => x.kernels)).toEqual([['anisotropic_kuwahara'], ['resize']]);
      expect(runs[0].extras['orient']).toBe(orientImg);

      // Settling to full working size recomputes working copy & orient at 1600x1200 without leaking.
      const liveBeforeSettle = live();
      runs.length = 0;
      r.render([layer('oil_paint', { params: { detail: 1600, radius: 1.3, sharpness: 14 } })], {
        draft: false,
      });
      expect(runs.map((x) => x.kernels)).toEqual([
        ['resize'],
        ['structure_tensor', 'convolve_f4', 'convolve_f4', 'tensor_orientation'],
        ['anisotropic_kuwahara'],
        ['resize'],
      ]);
      expect(runs[1].size).toBe('1600x1200');
      expect(live()).toBe(liveBeforeSettle);

      // Settled split plan passes & scalar args match server buildPlan exactly.
      const server = buildPlan('oil_paint', 1600, 1200, {
        detail: 1600,
        radius: 1.3,
        sharpness: 14,
      });
      expect('plan' in server).toBe(true);
      if ('plan' in server) {
        const splitKernels = [...runs[1].kernels, ...runs[2].kernels];
        expect(splitKernels).toEqual(server.plan.passes.map((p) => p.kernel));
        expect(runs[2].passes[0].args.slice(3)).toEqual(server.plan.passes[4].args.slice(3));
      }

      // clearCache releases layer cache + working copy + orient (only source remains).
      r.clearCache();
      expect(live()).toBe(1);
      r.destroy();
      expect(live()).toBe(0);
    });

    it('caches bilateral+saturation intermediate for cartoon across levels/lines moves', () => {
      const { engine, runs, live } = fakeEngine();
      const r = new StackRenderer(engine, MODES);
      r.setSource(new Uint8Array(400 * 300 * 4), 400, 300, 4000, 3000);

      // Draft cartoon at detail 2400 -> capped 800x600 (scale 1/3 => bilateral radius 1).
      r.render(
        [layer('cartoon', { params: { detail: 2400, smoothing: 3, levels: 4, lines: 85 } })],
        { draft: true },
      );
      expect(runs.map((x) => x.kernels)).toEqual([
        ['resize'],
        ['bilateral', 'bilateral', 'bilateral', 'color_matrix'],
        [
          'quantize_luma',
          'convolve',
          'convolve',
          'color_matrix',
          'convolve',
          'convolve',
          'dog_lines',
          'cartoon_combine',
        ],
        ['resize'],
      ]);
      expect(runs[1].size).toBe('800x600');
      expect(intArg(runs[1].passes[0].args[4])).toBe(1);

      // Dragging levels or lines skips resize down AND all bilateral + saturation passes!
      runs.length = 0;
      r.render(
        [layer('cartoon', { params: { detail: 2400, smoothing: 3, levels: 7, lines: 50 } })],
        { draft: true },
      );
      expect(runs.map((x) => x.kernels)).toEqual([
        [
          'quantize_luma',
          'convolve',
          'convolve',
          'color_matrix',
          'convolve',
          'convolve',
          'dog_lines',
          'cartoon_combine',
        ],
        ['resize'],
      ]);

      // Changing smoothing reuses the resized working copy (no resize down), recomputes bilateral.
      const liveBeforeSmoothing = live();
      runs.length = 0;
      r.render(
        [layer('cartoon', { params: { detail: 2400, smoothing: 2, levels: 7, lines: 50 } })],
        { draft: true },
      );
      expect(runs.map((x) => x.kernels)).toEqual([
        ['bilateral', 'bilateral', 'color_matrix'],
        [
          'quantize_luma',
          'convolve',
          'convolve',
          'color_matrix',
          'convolve',
          'convolve',
          'dog_lines',
          'cartoon_combine',
        ],
        ['resize'],
      ]);
      expect(live()).toBe(liveBeforeSmoothing);

      // Settling restores exact server size (2400x1800) and bilateral radius 3, sigma_s 1.5.
      runs.length = 0;
      r.render(
        [layer('cartoon', { params: { detail: 2400, smoothing: 2, levels: 7, lines: 50 } })],
        { draft: false },
      );
      expect(runs[1].size).toBe('2400x1800');
      expect(intArg(runs[1].passes[0].args[4])).toBe(3);
      expect(floatArg(runs[1].passes[0].args[5])).toBe(1.5);

      const server = buildPlan('cartoon', 2400, 1800, {
        detail: 2400,
        smoothing: 2,
        levels: 7,
        lines: 50,
      });
      expect('plan' in server).toBe(true);
      if ('plan' in server) {
        const splitKernels = [...runs[1].kernels, ...runs[2].kernels];
        expect(splitKernels).toEqual(server.plan.passes.map((p) => p.kernel));
      }

      r.destroy();
      expect(live()).toBe(0);
    });

    it('releases all cached intermediates on layer removal, filter swap, dropFrom, and apply()', () => {
      const { engine, live } = fakeEngine();
      const r = new StackRenderer(engine, MODES);
      r.setSource(new Uint8Array(400 * 300 * 4), 400, 300, 4000, 3000);
      // source(1) + layer0(cache+work+orient=3) + layer1(cache+work+smooth=3) = 7
      r.render([
        layer('oil_paint', { params: { detail: 1600 } }),
        layer('cartoon', { params: { detail: 1200 } }),
      ]);
      expect(live()).toBe(7);

      // Removing layer 1 releases its cache, working copy, and smooth intermediate.
      r.render([layer('oil_paint', { params: { detail: 1600 } })]);
      expect(live()).toBe(4);

      // Swapping layer 0 to invert releases working copy and orient immediately.
      r.render([layer('invert')]);
      expect(live()).toBe(2); // source + invert output

      // apply() does not retain any intermediate buffers.
      const input = engine.createImage(400, 300);
      const out = r.apply(layer('oil_paint', { params: { detail: 1600 } }), input, 4000, 3000);
      r.engine.release(input);
      r.engine.release(out);
      expect(live()).toBe(2);

      r.destroy();
      expect(live()).toBe(0);
    });
  });

  describe('opt-in per-pass profiling', () => {
    it('adds zero overhead when profiling is disabled', () => {
      const mock = fakeWebGpuDevice();
      const engine = new CoreEngine(mock.device, {
        vendor: '',
        architecture: '',
        description: '',
        fallback: false,
      });
      const built = buildPlan('oil_paint', 32, 24, { radius: 1.0, sharpness: 8 });
      expect('plan' in built).toBe(true);
      if (!('plan' in built)) return;
      const src = engine.createImage(32, 24);
      const out = engine.run(built.plan, src);
      expect(mock.submits()).toBe(1);
      expect(mock.workDoneCalls()).toBe(0);
      expect(engine.lastPassTimings).toBeNull();
      engine.release(src);
      engine.release(out);
      expect(mock.liveBuffers()).toBe(0);
    });

    it('profileRun submits each pass with onSubmittedWorkDone and returns timings', async () => {
      const mock = fakeWebGpuDevice();
      const engine = new CoreEngine(mock.device, {
        vendor: '',
        architecture: '',
        description: '',
        fallback: false,
      });
      const built = buildPlan('oil_paint', 32, 24, { radius: 1.0, sharpness: 8 });
      expect('plan' in built).toBe(true);
      if (!('plan' in built)) return;
      const src = engine.createImage(32, 24);
      const { image, passes } = await engine.profileRun(built.plan, src);
      expect(passes.map((p) => p.kernel)).toEqual([
        'structure_tensor',
        'convolve_f4',
        'convolve_f4',
        'tensor_orientation',
        'anisotropic_kuwahara',
      ]);
      for (const p of passes) expect(p.ms).toBeGreaterThanOrEqual(0);
      expect(mock.submits()).toBe(5);
      // 1 drain before pass 0 + 1 after each of the 5 passes.
      expect(mock.workDoneCalls()).toBe(6);
      expect(engine.lastPassTimings).toEqual(passes);
      engine.release(src);
      engine.release(image);
      expect(mock.liveBuffers()).toBe(0);
    });

    it('profiles run() via profilePasses callback or OMNIFILTER_PROFILE_PASSES', async () => {
      const mock = fakeWebGpuDevice();
      const received: PassTiming[][] = [];
      const engine = new CoreEngine(
        mock.device,
        { vendor: '', architecture: '', description: '', fallback: false },
        { profilePasses: (timings) => received.push(timings) },
      );
      const built = buildPlan('kuwahara', 16, 16, { radius: 0.8 });
      expect('plan' in built).toBe(true);
      if (!('plan' in built)) return;
      const src = engine.createImage(16, 16);
      const out = engine.run(built.plan, src);
      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received[0].map((p) => p.kernel)).toEqual(['kuwahara']);
      expect(engine.lastPassTimings).toEqual(received[0]);
      engine.release(out);

      // Global opt-in flag logs per-pass timings when instance flag is off.
      engine.profilePasses = false;
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const g = globalThis as { OMNIFILTER_PROFILE_PASSES?: boolean };
      g.OMNIFILTER_PROFILE_PASSES = true;
      try {
        const out2 = engine.run(built.plan, src);
        await vi.waitFor(() =>
          expect(logSpy).toHaveBeenCalledWith(
            expect.stringContaining('[omnifilter:passes] kuwahara'),
          ),
        );
        engine.release(out2);
      } finally {
        delete g.OMNIFILTER_PROFILE_PASSES;
        logSpy.mockRestore();
      }
      engine.release(src);
      expect(mock.liveBuffers()).toBe(0);
    });
  });

  describe('optimized painterly kernels', () => {
    it('translates optimized painterly kernels to WebGL2 without maySkip', () => {
      for (const name of ['bilateral', 'kuwahara', 'structure_tensor', 'anisotropic_kuwahara']) {
        const k = glKernel(name, 4096);
        expect(k.maySkip, name).toBe(false);
        expect(k.source, name).not.toMatch(/\b(let|fn|vec[234][fiu]|f32|i32|u32)\b/);
      }
    });

    it('preserves numerical parity for anisotropic_kuwahara quadratic bounds and orient.xy', () => {
      const f = Math.fround;
      const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
      const W = 31;
      const H = 29;
      const img = new Uint8Array(W * H * 4);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          img[i] = Math.floor((x * 255) / (W - 1));
          img[i + 1] = Math.floor((y * 255) / (H - 1));
          img[i + 2] = Math.floor((Math.sin(x * 0.4) * Math.cos(y * 0.3) + 1) * 127);
          const d = Math.hypot(x - W * 0.8, y - H * 0.2);
          img[i + 3] = Math.floor(Math.min(1, Math.max(0, (d - 4) / 3)) * 255);
        }
      }
      const orient = new Float32Array(W * H * 4);
      const rgbAt = (x: number, y: number) => {
        const o = (clamp(y, 0, H - 1) * W + clamp(x, 0, W - 1)) * 4;
        return [f(img[o] / 255), f(img[o + 1] / 255), f(img[o + 2] / 255)];
      };
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const tl = rgbAt(x - 1, y - 1);
          const t = rgbAt(x, y - 1);
          const tr = rgbAt(x + 1, y - 1);
          const l = rgbAt(x - 1, y);
          const r = rgbAt(x + 1, y);
          const bl = rgbAt(x - 1, y + 1);
          const b = rgbAt(x, y + 1);
          const br = rgbAt(x + 1, y + 1);
          const fx = [0, 1, 2].map((c) =>
            f((tr[c] + 2 * r[c] + br[c] - tl[c] - 2 * l[c] - bl[c]) * 0.25),
          );
          const fy = [0, 1, 2].map((c) =>
            f((bl[c] + 2 * b[c] + br[c] - tl[c] - 2 * t[c] - tr[c]) * 0.25),
          );
          const gx = f(fx[0] * fx[0] + fx[1] * fx[1] + fx[2] * fx[2]);
          const gy = f(fx[0] * fy[0] + fx[1] * fy[1] + fx[2] * fy[2]);
          const gz = f(fy[0] * fy[0] + fy[1] * fy[1] + fy[2] * fy[2]);
          const root = f(Math.sqrt(f(f((gx - gz) * (gx - gz)) + f(4 * gy * gy))));
          const l1 = f(0.5 * (gx + gz + root));
          const l2 = f(0.5 * (gx + gz - root));
          const vx = f(l1 - gx);
          const vy = f(-gy);
          const len = f(Math.hypot(vx, vy));
          const tx = len > 0 ? f(vx / len) : 0;
          const ty = len > 0 ? f(vy / len) : 1;
          const o = (y * W + x) * 4;
          orient[o] = tx;
          orient[o + 1] = ty;
          orient[o + 2] = f(-Math.atan2(ty, tx));
          orient[o + 3] = l1 + l2 > 0 ? f((l1 - l2) / (l1 + l2)) : 0;
        }
      }

      const runAK = (radius: number, optimized: boolean) => {
        const out = new Uint8Array(W * H * 4);
        const q = 8;
        const alpha = 1;
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const idx = y * W + x;
            const o0 = orient[idx * 4];
            const o1 = orient[idx * 4 + 1];
            const o2 = orient[idx * 4 + 2];
            const o3 = orient[idx * 4 + 3];
            const a = f(radius * clamp((alpha + o3) / alpha, 0.1, 2.0));
            const b = f(radius * clamp(alpha / (alpha + o3), 0.1, 2.0));
            const cosPhi = optimized ? o0 : f(Math.cos(o2));
            const sinPhi = optimized ? f(-o1) : f(Math.sin(o2));
            const sr0x = f(cosPhi * f(0.5 / a));
            const sr0y = f(sinPhi * f(0.5 / a));
            const sr1x = f(-sinPhi * f(0.5 / b));
            const sr1y = f(cosPhi * f(0.5 / b));
            const maxX = Math.trunc(
              Math.sqrt(f(a * a * cosPhi * cosPhi + b * b * sinPhi * sinPhi)),
            );
            const maxY = Math.trunc(
              Math.sqrt(f(a * a * sinPhi * sinPhi + b * b * cosPhi * cosPhi)),
            );
            const zeta = f(2.0 / radius);
            const zc = f((3 * Math.PI) / 8);
            const eta = optimized
              ? f((zeta + 0.38268343) * 1.17157288)
              : f((zeta + Math.cos(zc)) / Math.sin(zc) ** 2);
            const stride = radius > 4.0 ? 2 : 1;
            const m = Array.from({ length: 8 }, () => [0, 0, 0, 0]);
            const s = Array.from({ length: 8 }, () => [0, 0, 0]);
            const qa = f(sr0x * sr0x + sr1x * sr1x);
            const invQa = f(1 / qa);
            const qbJ = f(sr0x * sr0y + sr1x * sr1y);
            for (let j = -maxY; j <= maxY; j += stride) {
              const vjx = f(sr0y * j);
              const vjy = f(sr1y * j);
              let kLo = -maxX;
              let kHi = maxX;
              if (optimized) {
                const qb = f(qbJ * j);
                const qc = f(vjx * vjx + vjy * vjy - 0.25);
                const disc = f(qb * qb - qa * qc);
                if (disc < -1e-5) continue;
                const root = f(Math.sqrt(Math.max(0, disc)));
                kLo = Math.max(-maxX, Math.trunc(Math.floor(f((-qb - root) * invQa))) - 1);
                if (stride === 2 && ((kLo + maxX) & 1) !== 0) kLo += 1;
                kHi = Math.min(maxX, Math.trunc(Math.ceil(f((-qb + root) * invQa))) + 1);
              }
              for (let k = kLo; k <= kHi; k += stride) {
                const vx = f(vjx + sr0x * k);
                const vy = f(vjy + sr1x * k);
                const vv = f(vx * vx + vy * vy);
                if (vv > 0.25) continue;
                const pOff = (clamp(y + j, 0, H - 1) * W + clamp(x + k, 0, W - 1)) * 4;
                const pa = img[pOff + 3];
                if (pa === 0) continue;
                const c = [f(img[pOff] / 255), f(img[pOff + 1] / 255), f(img[pOff + 2] / 255)];
                const w = new Array<number>(8);
                let vxx = f(zeta - eta * vx * vx);
                let vyy = f(zeta - eta * vy * vy);
                let z = Math.max(0, f(vy + vxx));
                w[0] = f(z * z);
                z = Math.max(0, f(-vx + vyy));
                w[2] = f(z * z);
                z = Math.max(0, f(-vy + vxx));
                w[4] = f(z * z);
                z = Math.max(0, f(vx + vyy));
                w[6] = f(z * z);
                const rvx = f(0.70710678 * f(vx - vy));
                const rvy = f(0.70710678 * f(vx + vy));
                vxx = f(zeta - eta * rvx * rvx);
                vyy = f(zeta - eta * rvy * rvy);
                z = Math.max(0, f(rvy + vxx));
                w[1] = f(z * z);
                z = Math.max(0, f(-rvx + vyy));
                w[3] = f(z * z);
                z = Math.max(0, f(-rvy + vxx));
                w[5] = f(z * z);
                z = Math.max(0, f(rvx + vyy));
                w[7] = f(z * z);
                const sum = f(w.reduce((acc, v) => f(acc + v), 0));
                const g = optimized
                  ? f(f(Math.pow(2, f(-4.508422 * vv)) / sum) * f(pa / 255))
                  : f(f(Math.exp(f(-3.125 * f(rvx * rvx + rvy * rvy))) / sum) * f(pa / 255));
                for (let n = 0; n < 8; n++) {
                  const wk = f(w[n] * g);
                  m[n][0] = f(m[n][0] + f(c[0] * wk));
                  m[n][1] = f(m[n][1] + f(c[1] * wk));
                  m[n][2] = f(m[n][2] + f(c[2] * wk));
                  m[n][3] = f(m[n][3] + wk);
                  s[n][0] = f(s[n][0] + f(f(c[0] * c[0]) * wk));
                  s[n][1] = f(s[n][1] + f(f(c[1] * c[1]) * wk));
                  s[n][2] = f(s[n][2] + f(f(c[2] * c[2]) * wk));
                }
              }
            }
            const oAcc = [0, 0, 0, 0];
            for (let n = 0; n < 8; n++) {
              if (m[n][3] <= 0) continue;
              const mean = [0, 1, 2].map((c) => f(m[n][c] / m[n][3]));
              const vr = [0, 1, 2].map((c) =>
                Math.abs(f(f(s[n][c] / m[n][3]) - f(mean[c] * mean[c]))),
              );
              const sigma2 = f(vr[0] + vr[1] + vr[2]);
              const wn = f(1 / f(1 + Math.pow(f(255 * sigma2), f(0.5 * q))));
              oAcc[0] = f(oAcc[0] + f(mean[0] * wn));
              oAcc[1] = f(oAcc[1] + f(mean[1] * wn));
              oAcc[2] = f(oAcc[2] + f(mean[2] * wn));
              oAcc[3] = f(oAcc[3] + wn);
            }
            const rgb = oAcc[3] > 0 ? [0, 1, 2].map((c) => f(oAcc[c] / oAcc[3])) : [0, 0, 0];
            out[idx * 4] = clamp(Math.round(rgb[0] * 255), 0, 255);
            out[idx * 4 + 1] = clamp(Math.round(rgb[1] * 255), 0, 255);
            out[idx * 4 + 2] = clamp(Math.round(rgb[2] * 255), 0, 255);
            out[idx * 4 + 3] = img[idx * 4 + 3];
          }
        }
        return out;
      };

      for (const radius of [2.0, 3.5, 4.0, 6.0, 12.0]) {
        const orig = runAK(radius, false);
        const opt = runAK(radius, true);
        let maxDiff = 0;
        let overTwo = 0;
        for (let i = 0; i < orig.length; i++) {
          const d = Math.abs(orig[i] - opt[i]);
          if (d > maxDiff) maxDiff = d;
          if (d > 2) overTwo++;
        }
        expect(maxDiff, 'radius ' + radius).toBeLessThanOrEqual(1);
        expect(overTwo, 'radius ' + radius).toBe(0);
      }
    });
  });
});

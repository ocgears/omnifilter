// Runs a stack of filters (server/lib/stack.js) on a photo on the GPU:
// each filter's plan in turn, each result blended over the image it was
// applied to. Keeps the result after each layer, so changing a setting in
// the third layer only reruns the third layer onwards. Also caches per-layer
// working-size copies and parameter-invariant intermediates inside heavy
// painterly filters, and supports fast capped draft renders while sliders move.
import M from '../../../server/lib/filters/matrices.js';
import P from '../../../server/lib/filters/plan.js';
import type { NativePlan } from './engine';
import type { EngineImage, FilterEngine } from './engine-api';
import {
  FilterDef,
  ParamValue,
  buildPlan,
  filterDef,
  normalizeParams,
  workingSize,
} from './filters';

export interface StackLayer {
  tOption: string;
  params: Record<string, unknown>;
  amount: number;
  blend: string;
}

export interface RenderOptions {
  // Cap working-size filters to draftMaxWorkingSide (default 800 px) while a
  // slider moves; omit or pass false once settled for exact server parity.
  draft?: boolean;
  draftMaxWorkingSide?: number;
}

export type StackResult =
  | { image: EngineImage }
  // The first layer the browser can't run, and why.
  | { unsupported: number; reason: string };

interface WorkingTarget {
  width: number;
  height: number;
  // Ratio of capped working size to full working size (1 when uncapped).
  scale: number;
}

interface LayerIntermediates {
  // Resized working copy of this layer's input (only when resized).
  workingInput?: EngineImage;
  workingKey?: string;
  workingImage?: EngineImage;
  // Parameter-invariant filter intermediate (e.g. oil_paint orient, cartoon smooth).
  filterInput?: EngineImage;
  filterKey?: string;
  filterImage?: EngineImage;
}

const pixels = (w: number, h: number) => w * h * 4;

// Filters whose `radius` parameter is in working-size pixels rather than
// percentage of size, so capping working size during drafts must scale it.
const PIXEL_RADIUS_FILTERS = new Set(['bilateral', 'median']);

function oilPaintOrientPlan(w: number, h: number): NativePlan {
  const plan = new P.Plan(w, h);
  const tensor = plan.float4s();
  const orient = plan.float4s();
  plan.apply('structure_tensor', 'src', tensor);
  const g = P.gaussianWeights(2);
  plan.apply('convolve_f4', tensor, orient, P.data(g), P.int(g.length), P.int(1));
  plan.apply('convolve_f4', orient, tensor, P.data(g), P.int(1), P.int(g.length));
  plan.apply('tensor_orientation', tensor, orient);
  plan.current = orient;
  return plan.native();
}

function oilPaintKuwaharaPlan(
  w: number,
  h: number,
  radiusPct: number,
  sharpness: number,
): NativePlan {
  const radius = Math.min(14, Math.max(2, P.px(w, h, radiusPct)));
  const plan = new P.Plan(w, h);
  const out = plan.rgba();
  plan.pass(
    'anisotropic_kuwahara',
    [
      P.buf('src'),
      P.buf('orient'),
      P.buf(out),
      P.int(w),
      P.int(h),
      P.float(radius),
      P.float(sharpness),
      P.float(1),
      P.int(0),
    ],
    { band: 128 },
  );
  plan.current = out;
  return plan.native();
}

function cartoonSmoothPlan(
  w: number,
  h: number,
  smoothing: number,
  bilateralRadius: number,
): NativePlan {
  const plan = new P.Plan(w, h);
  const sigmaS = Math.max(1, bilateralRadius / 2);
  for (let n = 0; n < smoothing; n++) {
    plan
      .step('bilateral', P.int(bilateralRadius), P.float(sigmaS), P.float(0.1), P.int(0))
      .band(256);
  }
  const smooth = plan.rgba();
  plan.apply('color_matrix', plan.current, smooth, P.data(M.saturation(1.3)));
  plan.current = smooth;
  return plan.native();
}

function cartoonFinishPlan(w: number, h: number, levels: number, lines: number): NativePlan {
  const plan = new P.Plan(w, h);
  const colour = plan.rgba();
  plan.apply('quantize_luma', 'src', colour, P.int(levels), P.float(6));
  // Two blurs of the smoothed image for the difference of Gaussians.
  plan.current = 'src';
  P.gaussian(plan, 1.2);
  const narrow = plan.rgba();
  plan.apply('color_matrix', plan.current, narrow, P.data(M.identity()));
  P.gaussian(plan, 1.5);
  const ink = plan.rgba();
  plan.pass('dog_lines', [
    P.buf(narrow),
    P.buf(plan.current),
    P.buf(ink),
    P.int(w),
    P.int(h),
    P.float(0.002 + ((100 - lines) / 100) * 0.02),
    P.float(60),
  ]);
  const out = plan.rgba();
  plan.pass('cartoon_combine', [P.buf(colour), P.buf(ink), P.buf(out), P.int(w), P.int(h)]);
  plan.current = out;
  return plan.native();
}

export class StackRenderer {
  static readonly DEFAULT_DRAFT_SIDE = 800;

  private source: EngineImage | null = null;
  private fullWidth = 0;
  private fullHeight = 0;
  // cache[n] is the image after the first n + 1 layers, for the layers in keys[n].
  private keys: string[] = [];
  private cache: EngineImage[] = [];
  // Per-layer intra-filter intermediates (resized working copy, oil_paint orient,
  // cartoon smooth) kept across slider drags on the same layer input.
  private intermediates: (LayerIntermediates | undefined)[] = [];

  // blendModes: the blend mode names in the server's order (the order of
  // the blend options in GET /presets), which is how blend.cl numbers them.
  // maxWorkingSide caps the size filters with a working size run at, for
  // quick approximations (thumbnails); by default they match the server.
  constructor(
    readonly engine: FilterEngine,
    private blendModes: readonly string[],
    private readonly maxWorkingSide = Infinity,
  ) {}

  setBlendModes(modes: readonly string[]): void {
    if (modes.join() === this.blendModes.join()) return;
    this.blendModes = modes;
    this.clearCache();
  }

  // The photo to filter, as straight-alpha RGBA at the preview's size, and
  // the size of the full photo the server will filter, which sizes filters
  // that run at a working size the way the server does.
  setSource(
    rgba: ArrayBufferView,
    width: number,
    height: number,
    fullWidth = width,
    fullHeight = height,
  ): void {
    this.clearCache();
    this.engine.release(this.source);
    this.source = this.engine.createImage(width, height, rgba);
    this.fullWidth = fullWidth;
    this.fullHeight = fullHeight;
  }

  // The same with an image already on the GPU, which the renderer then owns
  // (camera frames: see GpuEngine.imageFromFrame).
  setSourceImage(image: EngineImage, fullWidth = image.width, fullHeight = image.height): void {
    this.clearCache();
    if (this.source !== image) this.engine.release(this.source);
    this.source = image;
    this.fullWidth = fullWidth;
    this.fullHeight = fullHeight;
  }

  get original(): EngineImage | null {
    return this.source;
  }

  // The kernels a stack runs on the current photo, for
  // GpuEngine.preparePipelines to compile ahead of rendering it.
  kernelsFor(layers: readonly StackLayer[]): string[] {
    const names = new Set<string>(['resize']);
    const width = this.source?.width ?? 16;
    const height = this.source?.height ?? 16;
    for (const layer of layers) {
      const def = filterDef(layer.tOption);
      if (!def || StackRenderer.unsupported(layer)) continue;
      const params = normalizeParams(def, layer.params);
      const size = def.workingSize
        ? workingSize(def, params, this.fullWidth || width, this.fullHeight || height)
        : { width, height };
      const built = buildPlan(layer.tOption, size.width, size.height, layer.params);
      if ('plan' in built) for (const pass of built.plan.passes) names.add(pass.kernel);
      if (!(layer.amount >= 100 && layer.blend === 'normal')) names.add('blend_layers');
    }
    return [...names];
  }

  // Why the browser can't preview a layer, or null if it can.
  static unsupported(layer: StackLayer): string | null {
    const result = buildPlan(layer.tOption, 16, 16, layer.params);
    return 'reason' in result ? result.reason : null;
  }

  render(layers: readonly StackLayer[], options?: RenderOptions): StackResult {
    const src = this.source;
    if (!src) throw new Error('No photo to filter');
    for (let n = 0; n < layers.length; n++) {
      const reason = StackRenderer.unsupported(layers[n]);
      if (reason) return { unsupported: n, reason };
    }

    const draft = Boolean(options?.draft);
    const rawDraftCap = options?.draftMaxWorkingSide ?? StackRenderer.DEFAULT_DRAFT_SIDE;
    const draftCap =
      Number.isFinite(rawDraftCap) && rawDraftCap > 0
        ? Math.max(1, Math.round(rawDraftCap))
        : StackRenderer.DEFAULT_DRAFT_SIDE;
    const activeCap = draft ? Math.min(this.maxWorkingSide, draftCap) : this.maxWorkingSide;

    let image = src;
    let prevKey = '';
    for (let n = 0; n < layers.length; n++) {
      const layer = layers[n];
      const def = filterDef(layer.tOption)!;
      const params = normalizeParams(def, layer.params);
      const settled = this.targetSize(def, params, image, this.maxWorkingSide);
      const active = draft ? this.targetSize(def, params, image, activeCap) : settled;
      const layerSig = JSON.stringify(layer);
      const settledKey = prevKey + '\0' + layerSig + '@' + settled.width + 'x' + settled.height;
      const activeKey = prevKey + '\0' + layerSig + '@' + active.width + 'x' + active.height;

      if (this.keys[n] === settledKey) {
        // Keep an already-settled upstream layer rather than downgrading it to a draft.
        image = this.cache[n];
        prevKey = settledKey;
        continue;
      }
      if (draft && this.keys[n] === activeKey) {
        image = this.cache[n];
        prevKey = activeKey;
        continue;
      }
      // This layer changed (or settled from a draft), so every cached result
      // from here on is stale. Keep slot n's intra-filter intermediates for
      // reuse while layer n's own input hasn't changed.
      this.dropFrom(n, n);
      image = this.layer(layer, image, active, this.slot(n));
      this.keys[n] = activeKey;
      this.cache[n] = image;
      prevKey = activeKey;
    }
    this.dropFrom(layers.length);
    return { image };
  }

  // One layer applied to an image, without the cache: a new image, which
  // the caller owns (input stays the caller's too). fullWidth and fullHeight
  // are the photo's real size, for filters with a working size. For full-size
  // results, where keeping every layer's result would use too much memory.
  apply(layer: StackLayer, input: EngineImage, fullWidth: number, fullHeight: number): EngineImage {
    const reason = StackRenderer.unsupported(layer);
    if (reason) throw new Error(layer.tOption + ' ' + reason);
    this.fullWidth = fullWidth;
    this.fullHeight = fullHeight;
    const def = filterDef(layer.tOption)!;
    const params = normalizeParams(def, layer.params);
    const target = this.targetSize(def, params, input, this.maxWorkingSide);
    return this.layer(layer, input, target);
  }

  private targetSize(
    def: FilterDef,
    params: Record<string, ParamValue>,
    input: EngineImage,
    cap: number,
  ): WorkingTarget {
    if (!def.workingSize) {
      return { width: input.width, height: input.height, scale: 1 };
    }
    const full = workingSize(def, params, this.fullWidth, this.fullHeight);
    const fullLongest = Math.max(full.width, full.height);
    if (fullLongest > cap) {
      const scale = cap / fullLongest;
      return {
        width: Math.max(1, Math.round(full.width * scale)),
        height: Math.max(1, Math.round(full.height * scale)),
        scale,
      };
    }
    return { width: full.width, height: full.height, scale: 1 };
  }

  private slot(n: number): LayerIntermediates {
    let entry = this.intermediates[n];
    if (!entry) {
      entry = {};
      this.intermediates[n] = entry;
    }
    return entry;
  }

  private releaseWorking(entry: LayerIntermediates): void {
    if (entry.workingImage) this.engine.release(entry.workingImage);
    entry.workingImage = undefined;
    entry.workingInput = undefined;
    entry.workingKey = undefined;
  }

  private releaseFilterIntermediate(entry: LayerIntermediates): void {
    if (entry.filterImage) this.engine.release(entry.filterImage);
    entry.filterImage = undefined;
    entry.filterInput = undefined;
    entry.filterKey = undefined;
  }

  private releaseSlot(entry: LayerIntermediates | undefined): void {
    if (!entry) return;
    this.releaseWorking(entry);
    this.releaseFilterIntermediate(entry);
  }

  private layer(
    layer: StackLayer,
    input: EngineImage,
    target: WorkingTarget,
    slot?: LayerIntermediates,
  ): EngineImage {
    const filtered = this.filter(layer, input, target, slot);
    if (layer.amount >= 100 && layer.blend === 'normal') return filtered;
    const mode = Math.max(0, this.blendModes.indexOf(layer.blend));
    const plan: NativePlan = {
      buffers: [{ name: 'out', bytes: pixels(input.width, input.height) }],
      passes: [
        {
          kernel: 'blend_layers',
          args: [
            { buf: 'src' },
            { buf: 'out' },
            { int: input.width },
            { int: input.height },
            { buf: 'base' },
            { int: mode },
            { float: Math.min(100, Math.max(0, layer.amount)) / 100 },
          ],
        },
      ],
      output: 'out',
    };
    const blended = this.engine.run(plan, filtered, { base: input });
    this.engine.release(filtered);
    return blended;
  }

  // One filter, at the size the server would run it at (relative to the
  // full photo), or capped for drafts/thumbnails with pixel radii scaled to
  // match. When a cache slot is given, keeps the resized working copy and
  // parameter-invariant intermediates across slider drags.
  private filter(
    layer: StackLayer,
    input: EngineImage,
    target: WorkingTarget,
    slot?: LayerIntermediates,
  ): EngineImage {
    const def = filterDef(layer.tOption)!;
    const params = normalizeParams(def, layer.params);
    const resized = target.width !== input.width || target.height !== input.height;

    let at: EngineImage;
    if (!resized) {
      if (slot) this.releaseWorking(slot);
      at = input;
    } else if (slot) {
      const workKey = target.width + 'x' + target.height;
      if (slot.workingImage && slot.workingInput === input && slot.workingKey === workKey) {
        at = slot.workingImage;
      } else {
        this.releaseWorking(slot);
        at = this.resize(input, target.width, target.height);
        slot.workingInput = input;
        slot.workingKey = workKey;
        slot.workingImage = at;
      }
    } else {
      at = this.resize(input, target.width, target.height);
    }

    let out: EngineImage;
    try {
      out = this.runFilter(layer, def, params, input, at, target.scale, slot);
    } catch (err) {
      if (resized && !slot) this.engine.release(at);
      throw err;
    }

    if (!resized) return out;
    if (!slot) this.engine.release(at);
    try {
      return this.resize(out, input.width, input.height);
    } finally {
      this.engine.release(out);
    }
  }

  private runFilter(
    layer: StackLayer,
    def: FilterDef,
    params: Record<string, ParamValue>,
    input: EngineImage,
    at: EngineImage,
    scale: number,
    slot?: LayerIntermediates,
  ): EngineImage {
    if (slot && layer.tOption === 'oil_paint') {
      return this.runOilPaintCached(params, input, at, slot);
    }
    if (slot && layer.tOption === 'cartoon') {
      return this.runCartoonCached(params, input, at, scale, slot);
    }
    if (slot) this.releaseFilterIntermediate(slot);

    if (scale < 1 && PIXEL_RADIUS_FILTERS.has(layer.tOption)) {
      const scaledRadius = Math.max(1, Math.round((params['radius'] as number) * scale));
      const plan = def.plan!(at.width, at.height, { ...params, radius: scaledRadius }).native();
      return this.engine.run(plan, at);
    }
    if (scale < 1 && layer.tOption === 'cartoon') {
      const bilateralRadius = Math.max(1, Math.round(3 * scale));
      const smooth = this.engine.run(
        cartoonSmoothPlan(at.width, at.height, params['smoothing'] as number, bilateralRadius),
        at,
      );
      try {
        return this.engine.run(
          cartoonFinishPlan(
            at.width,
            at.height,
            params['levels'] as number,
            params['lines'] as number,
          ),
          smooth,
        );
      } finally {
        this.engine.release(smooth);
      }
    }
    const built = buildPlan(layer.tOption, at.width, at.height, layer.params);
    if (!('plan' in built)) throw new Error(layer.tOption + ' ' + built.reason);
    return this.engine.run(built.plan, at);
  }

  private runOilPaintCached(
    params: Record<string, ParamValue>,
    input: EngineImage,
    at: EngineImage,
    slot: LayerIntermediates,
  ): EngineImage {
    const key = 'oil_paint:' + at.width + 'x' + at.height;
    let orient: EngineImage;
    if (slot.filterImage && slot.filterInput === input && slot.filterKey === key) {
      orient = slot.filterImage;
    } else {
      this.releaseFilterIntermediate(slot);
      orient = this.engine.run(
        oilPaintOrientPlan(at.width, at.height),
        at,
        {},
        {
          width: at.width,
          height: at.height,
        },
      );
      slot.filterInput = input;
      slot.filterKey = key;
      slot.filterImage = orient;
    }
    const akPlan = oilPaintKuwaharaPlan(
      at.width,
      at.height,
      params['radius'] as number,
      params['sharpness'] as number,
    );
    return this.engine.run(akPlan, at, { orient });
  }

  private runCartoonCached(
    params: Record<string, ParamValue>,
    input: EngineImage,
    at: EngineImage,
    scale: number,
    slot: LayerIntermediates,
  ): EngineImage {
    const smoothing = params['smoothing'] as number;
    const bilateralRadius = scale < 1 ? Math.max(1, Math.round(3 * scale)) : 3;
    const key = 'cartoon:' + at.width + 'x' + at.height + ':' + smoothing + ':' + bilateralRadius;
    let smooth: EngineImage;
    if (slot.filterImage && slot.filterInput === input && slot.filterKey === key) {
      smooth = slot.filterImage;
    } else {
      this.releaseFilterIntermediate(slot);
      smooth = this.engine.run(
        cartoonSmoothPlan(at.width, at.height, smoothing, bilateralRadius),
        at,
      );
      slot.filterInput = input;
      slot.filterKey = key;
      slot.filterImage = smooth;
    }
    return this.engine.run(
      cartoonFinishPlan(
        at.width,
        at.height,
        params['levels'] as number,
        params['lines'] as number,
      ),
      smooth,
    );
  }

  resize(image: EngineImage, width: number, height: number): EngineImage {
    const plan: NativePlan = {
      buffers: [{ name: 'out', bytes: pixels(width, height) }],
      passes: [
        {
          kernel: 'resize',
          args: [
            { buf: 'src' },
            { buf: 'out' },
            { int: width },
            { int: height },
            { int: image.width },
            { int: image.height },
          ],
          global: [width, height],
        },
      ],
      output: 'out',
    };
    return this.engine.run(plan, image, {}, { width, height });
  }

  private dropFrom(n: number, keepIntermediatesAt?: number): void {
    for (let k = n; k < this.cache.length; k++) this.engine.release(this.cache[k]);
    this.cache.length = Math.min(this.cache.length, n);
    this.keys.length = Math.min(this.keys.length, n);
    for (let k = n; k < this.intermediates.length; k++) {
      if (k === keepIntermediatesAt) continue;
      this.releaseSlot(this.intermediates[k]);
      this.intermediates[k] = undefined;
    }
    const keepLen = keepIntermediatesAt === n ? n + 1 : n;
    this.intermediates.length = Math.min(this.intermediates.length, keepLen);
  }

  clearCache(): void {
    this.dropFrom(0);
  }

  destroy(): void {
    this.clearCache();
    this.engine.release(this.source);
    this.source = null;
  }
}

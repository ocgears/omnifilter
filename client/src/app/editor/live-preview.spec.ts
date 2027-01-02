import { TestBed } from '@angular/core/testing';
import { LivePreview } from './live-preview';
import { PreviewEngine, clearPreviewCache, stackLayers } from './preview-engine';

describe('LivePreview', () => {
  // Until the preview has asked for the GPU engine (its code loads on
  // demand) and been told there's none.
  async function settle(fixture: {
    whenStable(): Promise<unknown>;
    componentInstance: LivePreview;
  }): Promise<void> {
    await vi.waitFor(() => expect(fixture.componentInstance.mode()).not.toBe('starting'));
    await fixture.whenStable();
  }

  it('shows the photo as it is, and says why, where there is no WebGPU', async () => {
    const fixture = TestBed.createComponent(LivePreview);
    fixture.componentRef.setInput('source', 'data:image/png;base64,AA==');
    fixture.componentRef.setInput('layers', []);
    await settle(fixture);
    const el: HTMLElement = fixture.nativeElement;
    expect(fixture.componentInstance.mode()).toBe('static');
    expect(el.querySelector('#preview')?.hasAttribute('hidden')).toBe(false);
    expect(el.querySelector('canvas')?.hasAttribute('hidden')).toBe(true);
    expect(el.querySelector('.status')?.textContent).toContain('needs a browser with WebGPU');
    expect(el.querySelector('.compare')).toBeNull();
  });

  it('compares while Space or Enter is held', async () => {
    const fixture = TestBed.createComponent(LivePreview);
    fixture.componentRef.setInput('source', 'data:image/png;base64,AA==');
    fixture.componentRef.setInput('layers', []);
    await settle(fixture);
    const preview = fixture.componentInstance;
    preview.mode.set('live');
    await fixture.whenStable();
    const button: HTMLElement = fixture.nativeElement.querySelector('.compare');
    for (const key of [' ', 'Enter']) {
      button.dispatchEvent(new KeyboardEvent('keydown', { key }));
      expect(preview.comparing()).toBe(true);
      button.dispatchEvent(new KeyboardEvent('keyup', { key }));
      expect(preview.comparing()).toBe(false);
    }
  });

  it('says so, and lets go of its cached images, while a full-size photo is made', async () => {
    const fixture = TestBed.createComponent(LivePreview);
    fixture.componentRef.setInput('source', 'data:image/png;base64,AA==');
    fixture.componentRef.setInput('layers', []);
    await settle(fixture);
    const preview = fixture.componentInstance;
    const clearCache = vi.fn();
    (preview as unknown as { renderer: unknown }).renderer = { clearCache, destroy: () => {} };
    preview.mode.set('live');
    preview.comparing.set(true);
    fixture.componentRef.setInput('paused', true);
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.status')?.textContent).toContain('Live preview paused');
    expect(el.querySelector<HTMLButtonElement>('.compare')?.disabled).toBe(true);
    expect(preview.comparing()).toBe(false);
    expect(clearCache).toHaveBeenCalled();

    fixture.componentRef.setInput('paused', false);
    await fixture.whenStable();
    expect(el.querySelector('.status')?.textContent).toContain('Live preview');
    expect(el.querySelector('.status')?.textContent).not.toContain('paused');
    expect(el.querySelector<HTMLButtonElement>('.compare')?.disabled).toBe(false);
  });

  it('sizes the canvas and keeps the photo covering it until the first frame finishes', async () => {
    clearPreviewCache();
    let finishFrame!: () => void;
    const frameDone = new Promise<void>((resolve) => {
      finishFrame = resolve;
    });
    const fakeImage = { width: 96, height: 64, destroy: vi.fn() };
    const fakeEngine = {
      backend: 'WebGPU',
      adapterInfo: { fallback: true },
      device: { lost: new Promise(() => {}) },
      createImage: vi.fn(() => fakeImage),
      hasPipelines: vi.fn(() => true),
      preparePipelines: vi.fn(async () => {}),
      present: vi.fn(),
      done: vi.fn(() => frameDone),
      takeError: vi.fn(() => null),
      release: vi.fn(),
    };
    TestBed.overrideProvider(PreviewEngine, {
      useValue: { get: vi.fn().mockResolvedValue(fakeEngine) },
    });

    const origImage = globalThis.Image;
    const origBitmap = globalThis.createImageBitmap;
    const origOffscreen = globalThis.OffscreenCanvas;
    class FakeImage {
      naturalWidth = 96;
      naturalHeight = 64;
      src = '';
      decode = () => Promise.resolve();
    }
    class FakeOffscreenCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return {
          drawImage: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }),
        };
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image;
    globalThis.createImageBitmap = vi.fn(async () => ({
      close: () => {},
    })) as unknown as typeof createImageBitmap;
    globalThis.OffscreenCanvas = FakeOffscreenCanvas as unknown as typeof OffscreenCanvas;

    try {
      const fixture = TestBed.createComponent(LivePreview);
      fixture.componentRef.setInput('source', 'data:image/jpeg;base64,AA==');
      fixture.componentRef.setInput('layers', []);
      await settle(fixture);

      const el: HTMLElement = fixture.nativeElement;
      const canvas = el.querySelector<HTMLCanvasElement>('canvas')!;
      const img = el.querySelector<HTMLImageElement>('#preview')!;
      expect(fixture.componentInstance.mode()).toBe('live');
      expect(canvas.width).toBe(96);
      expect(canvas.height).toBe(64);
      expect(canvas.hasAttribute('hidden')).toBe(false);
      expect(canvas.getAttribute('aria-hidden')).toBe('true');
      expect(img.hasAttribute('hidden')).toBe(false);
      expect(img.classList.contains('cover')).toBe(true);

      await vi.waitFor(() => expect(fakeEngine.present).toHaveBeenCalled());
      finishFrame();
      await vi.waitFor(() => expect(fixture.componentInstance.drawn()).toBe(true));
      await fixture.whenStable();

      expect(img.hasAttribute('hidden')).toBe(true);
      expect(canvas.getAttribute('aria-hidden')).toBeNull();
    } finally {
      globalThis.Image = origImage;
      globalThis.createImageBitmap = origBitmap;
      globalThis.OffscreenCanvas = origOffscreen;
      clearPreviewCache();
    }
  });

  it('passes on only the layers with a filter', () => {
    expect(
      stackLayers([
        { tOption: null, params: {}, amount: 100, blend: 'normal' },
        { tOption: 'invert', params: { amount: 50 }, amount: 70, blend: 'screen' },
      ]),
    ).toEqual([{ tOption: 'invert', params: { amount: 50 }, amount: 70, blend: 'screen' }]);
  });

  it('renders capped draft frames while scrubbing and refines at full working size on settle', async () => {
    clearPreviewCache();
    const runs: { kernel: string; size: string; radius?: number }[] = [];
    const fakeEngine = {
      backend: 'WebGPU',
      adapterInfo: { fallback: false },
      device: { lost: new Promise(() => {}) },
      createImage: vi.fn((width: number, height: number) => ({ width, height })),
      run: vi.fn(
        (
          plan: { passes: { kernel: string; args: ({ int?: number } | object)[] }[] },
          src: { width: number; height: number },
          _extras?: Record<string, unknown>,
          out?: { width: number; height: number },
        ) => {
          const first = plan.passes[0];
          const rArg = first.args[4] as { int?: number } | undefined;
          runs.push({
            kernel: first.kernel,
            size: src.width + 'x' + src.height,
            radius: rArg?.int,
          });
          return { width: out?.width ?? src.width, height: out?.height ?? src.height };
        },
      ),
      hasPipelines: vi.fn(() => true),
      preparePipelines: vi.fn(async () => {}),
      present: vi.fn(),
      done: vi.fn(async () => {}),
      takeError: vi.fn(() => null),
      release: vi.fn(),
    };
    TestBed.overrideProvider(PreviewEngine, {
      useValue: { get: vi.fn().mockResolvedValue(fakeEngine) },
    });

    const origImage = globalThis.Image;
    const origBitmap = globalThis.createImageBitmap;
    const origOffscreen = globalThis.OffscreenCanvas;
    class FakeLargeImage {
      naturalWidth = 4000;
      naturalHeight = 3000;
      src = '';
      decode = () => Promise.resolve();
    }
    class FakeOffscreenCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return {
          drawImage: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }),
        };
      }
    }
    globalThis.Image = FakeLargeImage as unknown as typeof Image;
    globalThis.createImageBitmap = vi.fn(async () => ({
      close: () => {},
    })) as unknown as typeof createImageBitmap;
    globalThis.OffscreenCanvas = FakeOffscreenCanvas as unknown as typeof OffscreenCanvas;

    try {
      const fixture = TestBed.createComponent(LivePreview);
      fixture.componentRef.setInput('source', 'data:image/jpeg;base64,AA==');
      fixture.componentRef.setInput('layers', [
        {
          tOption: 'bilateral',
          params: { detail: 2000, radius: 5, iterations: 1 },
          amount: 100,
          blend: 'normal',
        },
      ]);
      fixture.componentRef.setInput('draft', true);
      await settle(fixture);

      await vi.waitFor(() =>
        expect(runs.some((r) => r.kernel === 'bilateral' && r.size === '800x600')).toBe(true),
      );
      const draftRun = runs.find((r) => r.kernel === 'bilateral')!;
      expect(draftRun.size).toBe('800x600');
      expect(draftRun.radius).toBe(2);

      // Settling (draft -> false) schedules a redraw at exact server-matching working size.
      runs.length = 0;
      fixture.componentRef.setInput('draft', false);
      await fixture.whenStable();

      await vi.waitFor(() =>
        expect(runs.some((r) => r.kernel === 'bilateral' && r.size === '2000x1500')).toBe(true),
      );
      const settledRun = runs.find((r) => r.kernel === 'bilateral')!;
      expect(settledRun.size).toBe('2000x1500');
      expect(settledRun.radius).toBe(5);
    } finally {
      globalThis.Image = origImage;
      globalThis.createImageBitmap = origBitmap;
      globalThis.OffscreenCanvas = origOffscreen;
      clearPreviewCache();
    }
  });
});

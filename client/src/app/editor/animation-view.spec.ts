import { TestBed } from '@angular/core/testing';
import type { Animation, PauseReason, Touch } from '../../gpu';
import { AnimationView, FrozenFrame, RecordedGif } from './animation-view';

describe('AnimationView', () => {
  async function settle(fixture: {
    whenStable(): Promise<unknown>;
    componentInstance: AnimationView;
  }): Promise<void> {
    await vi.waitFor(() => expect(fixture.componentInstance.mode()).not.toBe('starting'));
    await fixture.whenStable();
  }

  function create() {
    const fixture = TestBed.createComponent(AnimationView);
    fixture.componentRef.setInput('source', 'data:image/png;base64,AA==');
    fixture.componentRef.setInput('animation', () => ({}) as Animation);
    return fixture;
  }

  // Stands in for the animator once the view has given up on the GPU.
  function fakeAnimator(view: AnimationView) {
    const reasons = new Set<PauseReason>();
    const animator = {
      touches: [] as Touch[],
      pauseReasons: reasons,
      pause: vi.fn((r: PauseReason, on = true) => (on ? reasons.add(r) : reasons.delete(r))),
      touch: (t: Touch) => animator.touches.push(t),
      presentCurrent: vi.fn(() => true),
      readCurrentPixels: vi.fn<
        () => Promise<{ rgba: Uint8Array; width: number; height: number } | null>
      >(async () => null),
      reset: vi.fn(async () => {}),
      destroy: vi.fn(),
    };
    (view as unknown as { animator: unknown }).animator = animator;
    view.mode.set('live');
    return animator;
  }

  it('shows the photo as it is, and says why, where there is no GPU engine', async () => {
    const fixture = create();
    await settle(fixture);
    const el: HTMLElement = fixture.nativeElement;
    expect(fixture.componentInstance.mode()).toBe('static');
    expect(el.querySelector('img')).not.toBeNull();
    expect(el.querySelector('canvas')?.hasAttribute('hidden')).toBe(true);
    expect(el.querySelector('.status')?.textContent).toContain('need a browser with WebGPU');
    expect(el.querySelector('.play')).toBeNull();
  });

  it('turns a drag into touches measured on the letterboxed picture', async () => {
    const fixture = create();
    await settle(fixture);
    const view = fixture.componentInstance;
    const animator = fakeAnimator(view);
    fixture.detectChanges();
    const canvas: HTMLCanvasElement = fixture.nativeElement.querySelector('canvas');
    // A 200 x 100 picture in a 400 x 400 box: 400 x 200, 100 px down.
    canvas.width = 200;
    canvas.height = 100;
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400 }) as DOMRect;
    const at = (x: number, y: number) =>
      ({ clientX: x, clientY: y, pointerId: 1, currentTarget: canvas }) as unknown as PointerEvent;

    view.pointerMove(at(200, 200));
    expect(animator.touches).toEqual([]);
    view.pointerDown(at(200, 200));
    view.pointerMove(at(100, 150));
    view.pointerMove(at(100, 50)); // above the picture
    view.pointerUp();
    view.pointerMove(at(300, 250));
    expect(animator.touches.map((t) => [t.x, t.y])).toEqual([
      [0.5, 0.5],
      [0.25, 0.25],
    ]);
  });

  it('is steered with the arrow keys, and stirred with Space', async () => {
    const fixture = create();
    await settle(fixture);
    const view = fixture.componentInstance;
    const animator = fakeAnimator(view);
    fixture.detectChanges();
    const canvas: HTMLCanvasElement = fixture.nativeElement.querySelector('canvas');
    expect(canvas.tabIndex).toBe(0);
    canvas.width = 200;
    canvas.height = 100;
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400 }) as DOMRect;
    const key = (type: string, key: string, extra: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent(type, { key, cancelable: true, ...extra });
      canvas.dispatchEvent(event);
      return event.defaultPrevented;
    };

    // Moving alone doesn't stir; the page doesn't scroll either.
    expect(key('keydown', 'ArrowRight')).toBe(true);
    expect(key('keydown', 'ArrowDown')).toBe(true);
    expect(animator.touches).toEqual([]);
    expect(view.pointer().left).toBeCloseTo(54);
    expect(view.pointer().top).toBeCloseTo(52); // 4% of the letterboxed half

    expect(key('keydown', ' ')).toBe(true);
    key('keydown', 'ArrowLeft');
    key('keyup', ' ');
    key('keydown', 'ArrowLeft');
    expect(animator.touches.map((t) => [t.x.toFixed(2), t.y.toFixed(2)])).toEqual([
      ['0.54', '0.54'],
      ['0.50', '0.54'],
    ]);

    // It stops at the edge, and leaves Tab and shortcuts to the browser.
    for (let i = 0; i < 40; i++) key('keydown', 'ArrowUp');
    key('keydown', 'Enter');
    expect(animator.touches.at(-1)!.y).toBe(0);
    expect(key('keydown', 'Tab')).toBe(false);
    expect(key('keydown', 'ArrowLeft', { altKey: true })).toBe(false);
    canvas.dispatchEvent(new FocusEvent('blur'));
    expect(view.steering()).toBe(false);
  });

  it('plays and pauses, and pauses while a full-size photo is made', async () => {
    const fixture = create();
    await settle(fixture);
    const view = fixture.componentInstance;
    const animator = fakeAnimator(view);
    view.toggle();
    expect(animator.pauseReasons.has('user')).toBe(true);
    expect(view.playing()).toBe(false);
    view.toggle();
    expect(view.playing()).toBe(true);

    fixture.componentRef.setInput('paused', true);
    await fixture.whenStable();
    expect(animator.pause).toHaveBeenLastCalledWith('job', true);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.status')?.textContent).toContain('Paused while the full-size');
    expect(el.querySelector<HTMLButtonElement>('.play')?.disabled).toBe(true);

    view.reset();
    expect(animator.reset).toHaveBeenCalled();
    fixture.destroy();
    expect(animator.destroy).toHaveBeenCalled();
  });

  it('freezes the current canvas frame and emits frozen', async () => {
    const fixture = create();
    fixture.componentRef.setInput('label', 'Water ripple');
    await settle(fixture);
    const view = fixture.componentInstance;
    const animator = fakeAnimator(view);
    fixture.detectChanges();
    const canvas: HTMLCanvasElement = fixture.nativeElement.querySelector('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const png = new Blob(['png'], { type: 'image/png' });
    canvas.toBlob = ((cb: BlobCallback) => cb(png)) as typeof canvas.toBlob;

    const emitted: FrozenFrame[] = [];
    view.frozen.subscribe((f) => emitted.push(f));
    await view.freeze();
    expect(animator.presentCurrent).toHaveBeenCalled();
    expect(emitted).toEqual([
      { file: png, width: 160, height: 120, label: 'Water ripple', device: '' },
    ]);
  });

  it('records frames into a GIF and emits recorded when stopped', async () => {
    const fixture = create();
    fixture.componentRef.setInput('label', 'Reaction-diffusion');
    await settle(fixture);
    const view = fixture.componentInstance;
    const animator = fakeAnimator(view);
    animator.pause('user', true);
    fixture.detectChanges();

    const gifBlob = new Blob(['GIF89a'], { type: 'image/gif' });
    let frames = 0;
    const fakeRecorder = {
      get frameCount() {
        return frames;
      },
      get durationMs() {
        return frames * 83;
      },
      capture: vi.fn(() => {
        frames++;
        return true;
      }),
      clear: vi.fn(),
      encode: vi.fn(async () => ({
        blob: gifBlob,
        width: 320,
        height: 240,
        frameCount: frames,
        durationMs: frames * 83,
        encodeMs: 42,
      })),
      destroy: vi.fn(),
    };
    (view as unknown as { makeRecorder: () => Promise<unknown> }).makeRecorder = async () =>
      fakeRecorder;

    const emitted: RecordedGif[] = [];
    view.recorded.subscribe((r) => emitted.push(r));

    view.toggleRecord();
    await vi.waitFor(() => expect(view.recording()).toBe(true));
    expect(animator.pause).toHaveBeenCalledWith('user', false);
    expect(fakeRecorder.capture).toHaveBeenCalledTimes(1);
    expect(view.status()).toContain('Recording GIF · 1 frame');

    // Simulate another presented frame while recording.
    (view as unknown as { captureIfRecording: () => void }).captureIfRecording();
    expect(view.recordedFrames()).toBe(2);

    view.toggleRecord();
    await vi.waitFor(() => expect(emitted.length).toBe(1));
    expect(emitted[0]).toEqual({
      blob: gifBlob,
      width: 320,
      height: 240,
      frameCount: 2,
      durationMs: 166,
      encodeMs: 42,
      label: 'Reaction-diffusion',
    });
    expect(fakeRecorder.destroy).toHaveBeenCalled();
    expect(view.recording()).toBe(false);
    expect(view.encodingGif()).toBe(false);
  });

  it('uses readCurrentPixels + captureRgba on WebGPU for GIF recording', async () => {
    const fixture = create();
    fixture.componentRef.setInput('label', 'Water ripple');
    await settle(fixture);
    const view = fixture.componentInstance;
    const animator = fakeAnimator(view);
    const rgba = new Uint8Array(8 * 6 * 4).fill(200);
    animator.readCurrentPixels.mockResolvedValue({ rgba, width: 8, height: 6 });
    (view as unknown as { engine: { backend: string } }).engine = { backend: 'WebGPU' };
    fixture.detectChanges();

    const gifBlob = new Blob(['GIF89a'], { type: 'image/gif' });
    let frames = 0;
    const fakeRecorder = {
      get frameCount() {
        return frames;
      },
      get durationMs() {
        return frames * 83;
      },
      shouldCapture: vi.fn(() => true),
      capture: vi.fn(() => false),
      captureRgba: vi.fn(() => {
        frames++;
        return true;
      }),
      clear: vi.fn(),
      encode: vi.fn(async () => ({
        blob: gifBlob,
        width: 8,
        height: 6,
        frameCount: frames,
        durationMs: frames * 83,
        encodeMs: 10,
      })),
      destroy: vi.fn(),
    };
    (view as unknown as { makeRecorder: () => Promise<unknown> }).makeRecorder = async () =>
      fakeRecorder;

    const emitted: RecordedGif[] = [];
    view.recorded.subscribe((r) => emitted.push(r));

    view.toggleRecord();
    await vi.waitFor(() => expect(view.recordedFrames()).toBe(1));
    expect(fakeRecorder.captureRgba).toHaveBeenCalledWith(rgba, 8, 6, expect.any(Number));
    expect(fakeRecorder.capture).not.toHaveBeenCalled();

    view.toggleRecord();
    await vi.waitFor(() => expect(emitted.length).toBe(1));
    expect(emitted[0].frameCount).toBe(1);
    expect(fakeRecorder.destroy).toHaveBeenCalled();
  });
});

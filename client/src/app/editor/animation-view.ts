import {
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { Animation, Animator, EngineImage, FilterEngine } from '../../gpu';
import { PreviewEngine, previewPhoto, smallerPhoto } from './preview-engine';

type Mode = 'starting' | 'live' | 'static' | 'failed';

export interface FrozenFrame {
  file: Blob;
  width: number;
  height: number;
  label: string;
  device: string;
}

export interface RecordedGif {
  blob: Blob;
  width: number;
  height: number;
  frameCount: number;
  durationMs: number;
  encodeMs: number;
  label: string;
}

interface GifRecorderLike {
  readonly frameCount: number;
  readonly durationMs: number;
  shouldCapture?(nowMs?: number): boolean;
  capture(canvas: HTMLCanvasElement, nowMs?: number): boolean;
  captureRgba?(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    nowMs?: number,
  ): boolean;
  clear(): void;
  encode(): Promise<{
    blob: Blob;
    width: number;
    height: number;
    frameCount: number;
    durationMs: number;
    encodeMs: number;
  }>;
  destroy(): void;
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), type);
  });
}

// How big a touch is, as a fraction of the picture's shorter side.
const TOUCH_RADIUS = 0.04;
// How far an arrow key moves the pointer, as a fraction of the picture.
const KEY_STEP = 0.04;
const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

// An animated effect on the photo, run on this device's GPU and steered by
// touch: drag a finger (or the mouse) across it, or steer a pointer with the
// arrow keys and stir with Space. It pauses when the tab is hidden, while a full-size photo is being made, and starts paused where the
// system asks for reduced motion.
@Component({
  selector: 'of-animation-view',
  templateUrl: './animation-view.html',
  styleUrl: './animation-view.scss',
})
export class AnimationView implements OnDestroy {
  private readonly engines = inject(PreviewEngine);

  // The photo, as a data URL.
  readonly source = input.required<string>();
  // Makes the effect; a new one restarts it.
  readonly animation = input.required<() => Animation | Promise<Animation>>();
  // What the effect is called, for the canvas's label.
  readonly label = input('Animated effect');
  // The longer side it runs at, in pixels.
  readonly maxSide = input(768);
  // Set while a full-size photo is being made on this GPU.
  readonly paused = input(false);
  // Emitted when the user freezes the current frame with "Keep this frame".
  readonly frozen = output<FrozenFrame>();
  // Emitted when a recorded animated GIF finishes encoding.
  readonly recorded = output<RecordedGif>();

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  readonly mode = signal<Mode>('starting');
  readonly playing = signal(false);
  readonly fps = signal<number | null>(null);
  readonly freezing = signal(false);
  readonly recording = signal(false);
  readonly encodingGif = signal(false);
  readonly recordedFrames = signal(0);
  readonly recordedDurationMs = signal(0);
  readonly recordError = signal<string | null>(null);

  readonly status = computed(() => {
    switch (this.mode()) {
      case 'starting':
        return 'Starting the animation…';
      case 'static':
        return 'Animated effects need a browser with WebGPU or WebGL2.';
      case 'failed':
        return "This device's GPU couldn't run the animation.";
      default: {
        if (this.encodingGif()) return 'Encoding animated GIF…';
        if (this.recording()) {
          const n = this.recordedFrames();
          const sec = (this.recordedDurationMs() / 1000).toFixed(1);
          return 'Recording GIF · ' + n + (n === 1 ? ' frame' : ' frames') + ' (' + sec + ' s)';
        }
        const err = this.recordError();
        if (err) return err;
        if (this.paused()) return 'Paused while the full-size photo is made.';
        if (!this.playing()) return 'Paused. Drag across the picture to stir it.';
        const fps = this.fps();
        return 'Drag across the picture to stir it' + (fps ? ' · ' + Math.round(fps) + ' fps' : '');
      }
    }
  });

  private engine: FilterEngine | null = null;
  private deviceName = '';
  private photo: EngineImage | null = null;
  private animator: Animator | null = null;
  private recorder: GifRecorderLike | null = null;
  private encodingRecorder: GifRecorderLike | null = null;
  private pendingCapture: Promise<void> | null = null;
  private startingRecord = false;
  private loading = 0;
  private destroyed = false;
  private readonly onVisibility = () => this.animator?.pause('hidden', document.hidden);
  private readonly motion =
    typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

  constructor() {
    effect(() => {
      void this.load(this.source(), this.animation(), this.maxSide());
    });
    effect(() => {
      const paused = this.paused();
      this.animator?.pause('job', paused);
      this.syncPlaying();
    });
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  private async load(
    src: string,
    make: () => Animation | Promise<Animation>,
    maxSide: number,
  ): Promise<void> {
    const token = ++this.loading;
    this.stop();
    this.mode.set('starting');
    try {
      const engine = this.engine ?? (await this.engines.get());
      if (token !== this.loading || this.destroyed) return;
      if (!engine) {
        this.mode.set('static');
        return;
      }
      if (this.engine !== engine) this.watch(engine);
      this.engine = engine;
      const info = engine.adapterInfo;
      this.deviceName =
        info.description ||
        [info.vendor, info.architecture].filter(Boolean).join(' ') ||
        engine.backend;
      const photo = await smallerPhoto(await previewPhoto(src), maxSide);
      if (token !== this.loading || this.destroyed) return;
      const canvas = this.canvas().nativeElement;
      canvas.width = photo.width;
      canvas.height = photo.height;
      this.photo = engine.createImage(photo.width, photo.height, photo.rgba);
      const [{ Animator }, effect] = await Promise.all([import('../../gpu'), make()]);
      if (token !== this.loading || this.destroyed) return;
      const animator = new Animator(engine, effect, this.photo, {
        canvas,
        onPresent: () => this.captureIfRecording(),
        onFrame: (fps) => this.fps.set(fps),
        onError: (err) => {
          console.error('Animation:', err);
          this.mode.set('failed');
          this.syncPlaying();
        },
      });
      this.animator = animator;
      if (this.motion?.matches) animator.pause('user');
      if (document.hidden) animator.pause('hidden');
      if (this.paused()) animator.pause('job');
      await animator.start();
      if (token !== this.loading || this.destroyed) return;
      if (this.mode() === 'starting') this.mode.set('live');
      this.syncPlaying();
    } catch (err) {
      console.error('Animation:', err);
      if (token === this.loading) this.mode.set('failed');
    }
  }

  // A lost GPU device takes the state with it: start again on a new one.
  private watch(engine: FilterEngine): void {
    engine.device.lost.then(() => {
      if (this.engine !== engine || this.destroyed) return;
      this.engine = null;
      this.photo = null;
      void this.load(this.source(), this.animation(), this.maxSide());
    });
  }

  private syncPlaying(): void {
    const a = this.animator;
    this.playing.set(!!a && !a.pauseReasons.has('user') && this.mode() === 'live');
  }

  toggle(): void {
    const a = this.animator;
    if (!a || this.mode() !== 'live') return;
    a.pause('user', !a.pauseReasons.has('user'));
    this.syncPlaying();
  }

  reset(): void {
    void this.animator?.reset();
  }

  // Freezes the current canvas image into a PNG Blob and emits it for the
  // ResultCard (Keep / Save / Share).
  async freeze(): Promise<void> {
    if (this.mode() !== 'live' || this.freezing() || this.encodingGif()) return;
    const canvas = this.canvas().nativeElement;
    if (!canvas.width || !canvas.height) return;
    const token = this.loading;
    const label = this.label();
    const device = this.deviceName;
    const width = canvas.width;
    const height = canvas.height;
    this.freezing.set(true);
    this.recordError.set(null);
    try {
      const file = await this.captureFrameBlob(canvas);
      if (!file || this.destroyed || token !== this.loading) return;
      this.frozen.emit({
        file,
        width,
        height,
        label,
        device,
      });
    } catch (err) {
      console.error('Freeze frame:', err);
      if (!this.destroyed && token === this.loading) {
        this.recordError.set('Could not capture this frame.');
      }
    } finally {
      if (token === this.loading) this.freezing.set(false);
    }
  }

  private async captureFrameBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
    const frame = await this.animator?.readCurrentPixels?.();
    if (frame) {
      const temp = document.createElement('canvas');
      temp.width = frame.width;
      temp.height = frame.height;
      const ctx = temp.getContext('2d');
      if (ctx) {
        const bytes = new Uint8ClampedArray(frame.rgba.length);
        bytes.set(frame.rgba);
        ctx.putImageData(new ImageData(bytes, frame.width, frame.height), 0, 0);
        return canvasToBlob(temp, 'image/png');
      }
    }
    this.animator?.presentCurrent?.();
    return canvasToBlob(canvas, 'image/png');
  }

  toggleRecord(): void {
    // The button stays enabled meanwhile, to keep the focus.
    if (this.freezing() || this.encodingGif()) return;
    if (this.recording()) {
      void this.stopRecording();
    } else {
      void this.startRecording();
    }
  }

  private async makeRecorder(): Promise<GifRecorderLike | null> {
    const { GifRecorder } = await import('../../gpu/gif-recorder');
    return new GifRecorder();
  }

  private captureIfRecording(): void {
    const recorder = this.recorder;
    if (!this.recording() || !recorder) return;
    const now = performance.now();
    if (recorder.shouldCapture && !recorder.shouldCapture(now)) return;
    if (
      this.engine?.backend === 'WebGPU' &&
      recorder.captureRgba &&
      this.animator?.readCurrentPixels
    ) {
      if (this.pendingCapture) return;
      const done = this.animator
        .readCurrentPixels()
        .then(
          (frame) => {
            if (!frame || !this.recording() || this.recorder !== recorder) return;
            if (recorder.captureRgba!(frame.rgba, frame.width, frame.height, now)) {
              this.recordedFrames.set(recorder.frameCount);
              this.recordedDurationMs.set(recorder.durationMs);
            }
          },
          () => {},
        )
        .finally(() => {
          if (this.pendingCapture === done) this.pendingCapture = null;
        });
      this.pendingCapture = done;
      return;
    }
    const canvas = this.canvas().nativeElement;
    if (recorder.capture(canvas, now)) {
      this.recordedFrames.set(recorder.frameCount);
      this.recordedDurationMs.set(recorder.durationMs);
    }
  }

  private async startRecording(): Promise<void> {
    if (
      this.mode() !== 'live' ||
      this.paused() ||
      this.recording() ||
      this.encodingGif() ||
      this.startingRecord
    ) {
      return;
    }
    this.startingRecord = true;
    this.recordError.set(null);
    const token = this.loading;
    try {
      const recorder = await this.makeRecorder();
      if (this.destroyed || token !== this.loading || this.mode() !== 'live') {
        recorder?.destroy();
        return;
      }
      if (!recorder) {
        this.recordError.set('GIF recording is not available.');
        return;
      }
      this.recorder = recorder;
      this.recording.set(true);
      this.recordedFrames.set(0);
      this.recordedDurationMs.set(0);
      // Capture the current frame right away (re-presenting first for WebGPU).
      this.animator?.presentCurrent?.();
      this.captureIfRecording();
      // Start stepping if the user was paused (e.g. reduced motion) so frames flow.
      if (this.animator?.pauseReasons.has('user')) {
        this.animator.pause('user', false);
        this.syncPlaying();
      }
    } catch (err) {
      console.error('Start GIF recording:', err);
      this.recordError.set('Could not start GIF recording.');
    } finally {
      this.startingRecord = false;
    }
  }

  private async stopRecording(): Promise<void> {
    const recorder = this.recorder;
    if (!this.recording() || !recorder) return;
    const token = this.loading;
    const label = this.label();
    if (this.pendingCapture) await this.pendingCapture;
    if (this.destroyed || token !== this.loading || this.recorder !== recorder) return;
    this.recording.set(false);
    this.recorder = null;
    if (recorder.frameCount === 0) {
      if (
        this.engine?.backend === 'WebGPU' &&
        recorder.captureRgba &&
        this.animator?.readCurrentPixels
      ) {
        const frame = await this.animator.readCurrentPixels();
        if (this.destroyed || token !== this.loading) {
          recorder.destroy();
          return;
        }
        if (frame) recorder.captureRgba(frame.rgba, frame.width, frame.height);
      } else {
        this.animator?.presentCurrent?.();
        recorder.capture(this.canvas().nativeElement);
      }
    }
    if (recorder.frameCount === 0) {
      recorder.destroy();
      this.recordError.set('No frames were captured.');
      return;
    }
    this.encodingRecorder = recorder;
    this.encodingGif.set(true);
    try {
      const encoded = await recorder.encode();
      if (!this.destroyed && token === this.loading) {
        this.recorded.emit({ ...encoded, label });
      }
    } catch (err) {
      console.error('Encode GIF:', err);
      if (!this.destroyed && token === this.loading) {
        this.recordError.set('Could not encode the GIF.');
      }
    } finally {
      if (this.encodingRecorder === recorder) this.encodingRecorder = null;
      recorder.destroy();
      if (token === this.loading) {
        this.encodingGif.set(false);
        this.recordedFrames.set(0);
        this.recordedDurationMs.set(0);
      }
    }
  }

  // Pointer positions as fractions of the picture (the canvas is letterboxed
  // by object-fit: contain, so measure from the picture, not the element).
  private toTouch(event: PointerEvent): { x: number; y: number; radius: number } | null {
    const canvas = this.canvas().nativeElement;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height || !canvas.width || !canvas.height) return null;
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    const w = canvas.width * scale;
    const h = canvas.height * scale;
    const x = (event.clientX - rect.left - (rect.width - w) / 2) / w;
    const y = (event.clientY - rect.top - (rect.height - h) / 2) / h;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y, radius: TOUCH_RADIUS };
  }

  private stirring = false;

  pointerDown(event: PointerEvent): void {
    if (this.mode() !== 'live') return;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    this.stopSteering();
    this.stirring = true;
    this.pointerMove(event);
  }

  pointerMove(event: PointerEvent): void {
    if (!this.stirring) return;
    const t = this.toTouch(event);
    if (t) this.animator?.touch(t);
  }

  pointerUp(): void {
    this.stirring = false;
  }

  // The same with the keyboard: the arrow keys move a pointer over the
  // picture, and Space (or Enter) stirs there, or along the way while held.
  readonly steering = signal(false);
  // Where the pointer is, as percentages of the canvas's box.
  readonly pointer = signal({ left: 50, top: 50 });
  private keyAt = { x: 0.5, y: 0.5 };
  private keyHeld = false;

  keyDown(event: KeyboardEvent): void {
    if (this.mode() !== 'live' || event.ctrlKey || event.metaKey || event.altKey) return;
    const arrow = ARROWS[event.key];
    const press = event.key === ' ' || event.key === 'Enter';
    if (!arrow && !press) return;
    event.preventDefault();
    this.steering.set(true);
    if (arrow) {
      const within = (v: number) => Math.min(1, Math.max(0, v));
      this.keyAt = {
        x: within(this.keyAt.x + arrow[0] * KEY_STEP),
        y: within(this.keyAt.y + arrow[1] * KEY_STEP),
      };
      this.placePointer();
    }
    if (press) this.keyHeld = true;
    if (this.keyHeld) this.animator?.touch({ ...this.keyAt, radius: TOUCH_RADIUS });
  }

  keyUp(event: KeyboardEvent): void {
    if (event.key === ' ' || event.key === 'Enter') this.keyHeld = false;
  }

  stopSteering(): void {
    this.keyHeld = false;
    this.steering.set(false);
  }

  // The picture is letterboxed in the canvas's box, as in toTouch.
  private placePointer(): void {
    const canvas = this.canvas().nativeElement;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height || !canvas.width || !canvas.height) return;
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    const across = (canvas.width * scale) / rect.width;
    const down = (canvas.height * scale) / rect.height;
    this.pointer.set({
      left: 100 * ((1 - across) / 2 + this.keyAt.x * across),
      top: 100 * ((1 - down) / 2 + this.keyAt.y * down),
    });
  }

  private stop(): void {
    this.freezing.set(false);
    this.recording.set(false);
    this.encodingGif.set(false);
    this.recordedFrames.set(0);
    this.recordedDurationMs.set(0);
    this.recordError.set(null);
    this.recorder?.destroy();
    this.recorder = null;
    this.encodingRecorder?.destroy();
    this.encodingRecorder = null;
    this.pendingCapture = null;
    this.animator?.destroy();
    this.animator = null;
    if (this.photo) this.engine?.release(this.photo);
    this.photo = null;
    this.playing.set(false);
    this.fps.set(null);
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.stop();
  }
}

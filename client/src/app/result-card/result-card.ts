import {
  Component,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { DeviceResult } from '../editor/device-transform';

// A photo (or animation frame / GIF) just made on this device, before it's
// kept: how fast that was (or its dimensions/duration), with Save and Share
// straight away, and Keep (for photos, in the gallery) or Discard.
export interface MadeOnDevice extends Omit<DeviceResult, 'timings' | 'ranAt' | 'device'> {
  // An object URL for the file, which the card's owner revokes.
  url: string;
  label: string;
  fileName: string;
  ranAt?: DeviceResult['ranAt'];
  device?: string;
  timings?: DeviceResult['timings'];
  // Set for frozen animation frames whose interactive touches can't be replayed by the server.
  nonReproducible?: boolean;
  // Set for recorded animated GIFs.
  gif?: {
    frameCount: number;
    durationMs: number;
    encodeMs: number;
  };
}

// "12.2 MP", from a width and height.
export const megapixels = (w: number, h: number) => (w * h) / 1e6;

function formatBytes(bytes: number): string {
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + ' MB';
  if (bytes >= 1000) return Math.round(bytes / 1000) + ' KB';
  return bytes + ' B';
}

// The card's summary of how it was made, e.g. "12.2 MP, made on Apple GPU
// in 1.8 s (6.8 MP/s)", or dimensions/frames/size for a GIF or frozen frame.
export function madeSummary(r: DeviceResult | MadeOnDevice): string {
  const gif = 'gif' in r ? r.gif : undefined;
  if (r.file.type === 'image/gif' || gif) {
    const size = formatBytes(r.file.size);
    if (gif) {
      const frames = gif.frameCount + ' frame' + (gif.frameCount === 1 ? '' : 's');
      const seconds = (gif.durationMs / 1000).toFixed(1) + ' s';
      return (
        r.width + '×' + r.height + ' animated GIF · ' + frames + ' (' + seconds + ') · ' + size
      );
    }
    return r.width + '×' + r.height + ' animated GIF · ' + size;
  }
  if (!r.timings) {
    return r.width + '×' + r.height + ' frozen frame · ' + formatBytes(r.file.size);
  }
  const mp = megapixels(r.width, r.height);
  const seconds = r.timings.total / 1000;
  return (
    mp.toFixed(1) +
    ' MP, made on ' +
    r.device +
    ' in ' +
    seconds.toFixed(1) +
    ' s (' +
    (mp / Math.max(seconds, 0.001)).toFixed(1) +
    ' MP/s)'
  );
}

// Where the time went, e.g. "decode 0.3 s · filters 1.1 s · encode 0.4 s".
export function timingParts(r: DeviceResult | MadeOnDevice): string {
  const s = (ms: number) => (ms / 1000).toFixed(ms < 100 ? 2 : 1) + ' s';
  const gif = 'gif' in r ? r.gif : undefined;
  if (gif) return 'Encoded in ' + s(gif.encodeMs);
  if (r.file.type === 'image/gif') return '';
  if (!r.timings) return r.device ? 'Captured on ' + r.device : '';
  const t = r.timings;
  return [
    'decode ' + s(t.decode),
    'to the GPU ' + s(t.upload),
    'filters ' + s(t.filters),
    'back ' + s(t.readback),
    'encode ' + s(t.encode),
  ].join(' · ');
}

@Component({
  selector: 'of-result-card',
  templateUrl: './result-card.html',
  styleUrl: './result-card.scss',
})
export class ResultCard {
  readonly result = input.required<MadeOnDevice>();
  // "Keep in gallery (2 of 5)" and the like, and whether there's room.
  readonly keepText = input('Keep in gallery');
  // About the copy Keep keeps, if it differs from this one.
  readonly keepNote = input<string | null>(null);
  readonly canKeep = input(true);
  readonly keeping = input(false);
  readonly keep = output<void>();
  readonly discard = output<void>();

  readonly isGif = computed(() => this.result().file.type === 'image/gif' || !!this.result().gif);
  readonly summary = computed(() => madeSummary(this.result()));
  readonly parts = computed(() => timingParts(this.result()));
  readonly shareError = signal<string | null>(null);
  readonly canShare =
    typeof navigator !== 'undefined' && 'share' in navigator && 'canShare' in navigator;

  constructor() {
    // The card appears below the photo and controls, off the screen on a
    // phone: bring it into view, and move the focus to it, so a screen
    // reader says what was made.
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterNextRender(() => {
      const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      host.scrollIntoView?.({ behavior: still ? 'auto' : 'smooth', block: 'start' });
      host.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
    });
  }

  async share(): Promise<void> {
    this.shareError.set(null);
    const r = this.result();
    try {
      const file = new File([r.file], r.fileName, { type: r.file.type });
      if (!navigator.canShare({ files: [file] })) {
        this.shareError.set("This browser can't share images; use Save instead.");
        return;
      }
      await navigator.share({ files: [file], title: r.label });
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') this.shareError.set('Could not share the photo.');
    }
  }
}

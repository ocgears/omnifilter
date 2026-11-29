import { TestBed } from '@angular/core/testing';
import { MadeOnDevice, ResultCard, madeSummary, timingParts } from './result-card';

const result = {
  file: new Blob(),
  width: 4032,
  height: 3024,
  ranAt: null,
  device: 'Apple GPU',
  timings: { decode: 310, upload: 42, filters: 1120, readback: 61, encode: 404, total: 1937 },
};

describe('the result card', () => {
  it('says how big the photo is, what made it and how fast', () => {
    expect(madeSummary(result)).toBe('12.2 MP, made on Apple GPU in 1.9 s (6.3 MP/s)');
  });

  it('says where the time went', () => {
    expect(timingParts(result)).toBe(
      'decode 0.3 s · to the GPU 0.04 s · filters 1.1 s · back 0.06 s · encode 0.4 s',
    );
  });

  it('formats frozen animation frames without transform timings', () => {
    const frozen: MadeOnDevice = {
      file: new Blob([new Uint8Array(24000)], { type: 'image/png' }),
      width: 768,
      height: 512,
      device: 'Apple GPU',
      url: 'blob:frame',
      label: 'Water ripple',
      fileName: 'omnifilter-water-ripple-123456.png',
      nonReproducible: true,
    };
    expect(madeSummary(frozen)).toBe('768×512 frozen frame · 24 KB');
    expect(timingParts(frozen)).toBe('Captured on Apple GPU');
  });

  it('formats animated GIFs and saves them directly without a Keep button', async () => {
    const gif: MadeOnDevice = {
      file: new Blob([new Uint8Array(150000)], { type: 'image/gif' }),
      width: 480,
      height: 320,
      url: 'blob:gif',
      label: 'Water ripple',
      fileName: 'omnifilter-water-ripple-123456.gif',
      gif: { frameCount: 24, durationMs: 2000, encodeMs: 320 },
    };
    expect(madeSummary(gif)).toBe('480×320 animated GIF · 24 frames (2.0 s) · 150 KB');
    expect(timingParts(gif)).toBe('Encoded in 0.3 s');

    const fixture = TestBed.createComponent(ResultCard);
    fixture.componentRef.setInput('result', gif);
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.summary')?.textContent).toContain('480×320 animated GIF');
    expect(el.querySelector('.keep-note')?.textContent).toContain(
      'Animated GIFs are saved directly to your device.',
    );
    const buttons = Array.from(el.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(buttons).not.toContain('Keep in gallery');
    expect(buttons).toContain('Discard');
    expect(el.querySelector<HTMLAnchorElement>('a.button')?.getAttribute('download')).toBe(
      'omnifilter-water-ripple-123456.gif',
    );
  });
});

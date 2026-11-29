import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FILTERS } from '../../testing/fixtures';
import { Photo } from '../models';
import { PhotoApi } from '../photo-api.service';
import { downloadName } from '../photo-names';
import { Gallery } from './gallery';

describe('Gallery', () => {
  const photo: Photo = {
    _id: '65f0c0ffee00000000abcdef',
    thumb: 'data:image/webp;base64,VGg=',
    mime: 'image/jpeg',
    width: 4000,
    height: 3000,
    tStack: [{ tOption: 'sepia' }, { tOption: 'blur' }],
    createdAt: '2026-10-13T12:00:00.000Z',
  };
  let fixture: ComponentFixture<Gallery>;
  let el: HTMLElement;
  let api: Record<
    'file' | 'fileIfReady' | 'share' | 'unshare' | 'shareUrl',
    ReturnType<typeof vi.fn>
  >;

  beforeEach(async () => {
    api = {
      file: vi.fn().mockResolvedValue(new Blob(['jpeg'], { type: 'image/jpeg' })),
      fileIfReady: vi.fn().mockReturnValue(null),
      share: vi.fn().mockResolvedValue('AbCdEfGhIjKlMnOpQrStUv'),
      unshare: vi.fn().mockResolvedValue(undefined),
      shareUrl: vi.fn((id: string) => 'https://omnifilter.test/p/' + id),
    };
    TestBed.configureTestingModule({ providers: [{ provide: PhotoApi, useValue: api }] });
    fixture = TestBed.createComponent(Gallery);
    fixture.componentRef.setInput('photos', [photo]);
    fixture.componentRef.setInput('filters', FILTERS);
    el = fixture.nativeElement;
    await fixture.whenStable();
  });

  it('names downloads after the filters, with the right extension', () => {
    expect(downloadName('Sepia + Gaussian blur', photo)).toBe(
      'omnifilter-sepia-gaussian-blur-abcdef.jpg',
    );
    expect(downloadName('', { _id: '1', content: 'data:image/webp;base64,AA==' })).toBe(
      'omnifilter-photo-1.webp',
    );
  });

  it("shows each photo's thumbnail with what was applied, and saves the photo itself", async () => {
    const card = el.querySelector('.photo-card')!;
    expect(card.querySelector('.label')?.textContent).toBe('Sepia + Gaussian blur');
    const img = card.querySelector('img')!;
    expect(img.getAttribute('alt')).toBe('Sepia + Gaussian blur');
    expect(img.getAttribute('src')).toBe(photo.thumb);
    URL.createObjectURL = vi.fn(() => 'blob:photo');
    URL.revokeObjectURL = vi.fn();
    const clicked: HTMLAnchorElement[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this);
    });
    const save = Array.from(card.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    )!;
    expect(save.title).toBe('Save the photo, 4000×3000');
    await fixture.componentInstance.save(photo);
    expect(api.file).toHaveBeenCalledWith(photo);
    expect(clicked.map((a) => [a.href, a.download])).toEqual([
      ['blob:photo', 'omnifilter-sepia-gaussian-blur-abcdef.jpg'],
    ]);
    click.mockRestore();
  });

  it('shows a photo kept in this browser from its data URL when it has no thumbnail', async () => {
    const local: Photo = {
      _id: 'local-1',
      content: 'data:image/png;base64,AA==',
      tOption: 'invert',
    };
    fixture.componentRef.setInput('photos', [local]);
    await fixture.whenStable();
    expect(el.querySelector('img')?.getAttribute('src')).toBe(local.content);
  });

  it('asks for a second tap to share a photo that had to be fetched first', async () => {
    const share = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    Object.assign(navigator, { share, canShare: () => true });
    await fixture.componentInstance.share(photo);
    expect(api.file).toHaveBeenCalled();
    expect(fixture.componentInstance.shareError()).toContain('tap Share again');
    // Now it's to hand, and shared straight away.
    api.fileIfReady.mockReturnValue(new Blob(['jpeg'], { type: 'image/jpeg' }));
    share.mockResolvedValue(undefined);
    api.file.mockClear();
    await fixture.componentInstance.share(photo);
    expect(api.file).not.toHaveBeenCalled();
    expect(share).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Sepia + Gaussian blur' }),
    );
    expect(fixture.componentInstance.shareError()).toBeNull();
  });

  it('asks before deleting', async () => {
    const removed: Photo[] = [];
    fixture.componentInstance.remove.subscribe((p) => removed.push(p));
    const buttons = () => Array.from(el.querySelectorAll<HTMLButtonElement>('.actions button'));
    buttons()
      .find((b) => b.textContent?.trim() === 'Delete')!
      .click();
    await fixture.whenStable();
    expect(el.textContent).toContain('Delete this photo?');
    buttons()
      .find((b) => b.textContent?.trim() === 'Keep')!
      .click();
    await fixture.whenStable();
    expect(removed).toEqual([]);

    buttons()
      .find((b) => b.textContent?.trim() === 'Delete')!
      .click();
    await fixture.whenStable();
    buttons()
      .find((b) => b.textContent?.trim() === 'Delete')!
      .click();
    expect(removed).toEqual([photo]);
  });

  it('hides Use settings for unfiltered or non-reproducible photos', async () => {
    const reused: Photo[] = [];
    fixture.componentInstance.reuse.subscribe((p) => reused.push(p));
    const plain: Photo = { _id: 'plain', content: 'data:image/png;base64,AA==', tOption: '' };
    const frozen: Photo = {
      _id: 'frozen',
      content: 'data:image/png;base64,AA==',
      tOption: 'reaction_diffusion',
      nonReproducible: true,
    };
    fixture.componentRef.setInput('photos', [photo, plain, frozen]);
    await fixture.whenStable();
    const [first, second, third] = Array.from(el.querySelectorAll('.photo-card'));
    const use = (card: Element) =>
      Array.from(card.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Use settings',
      );
    use(first)!.click();
    expect(reused).toEqual([photo]);
    expect(use(second)).toBeUndefined();
    expect(use(third)).toBeUndefined();
  });

  describe('sharing by link', () => {
    const button = (name: string) =>
      Array.from(el.querySelectorAll<HTMLButtonElement>('.photo-card button')).find(
        (b) => b.textContent?.trim() === name,
      );
    let shared: { photo: Photo; shareId: string | null }[];

    beforeEach(async () => {
      shared = [];
      fixture.componentInstance.shared.subscribe((e) => shared.push(e));
      fixture.componentRef.setInput('sharing', true);
      await fixture.whenStable();
    });

    it('is offered only where the server allows it, and not for photos kept in this browser', async () => {
      expect(button('Get link')).toBeTruthy();
      fixture.componentRef.setInput('photos', [{ ...photo, _id: 'local-1' }]);
      await fixture.whenStable();
      expect(button('Get link')).toBeUndefined();
      fixture.componentRef.setInput('photos', [photo]);
      fixture.componentRef.setInput('sharing', false);
      await fixture.whenStable();
      expect(button('Get link')).toBeUndefined();
    });

    it('makes a link, copies it, and shows it with a way to stop sharing', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      await fixture.componentInstance.getLink(photo);
      expect(api.share).toHaveBeenCalledWith(photo);
      expect(shared).toEqual([{ photo, shareId: 'AbCdEfGhIjKlMnOpQrStUv' }]);
      expect(writeText).toHaveBeenCalledWith('https://omnifilter.test/p/AbCdEfGhIjKlMnOpQrStUv');
      // The editor hands back the photo with its link.
      fixture.componentRef.setInput('photos', [{ ...photo, shareId: 'AbCdEfGhIjKlMnOpQrStUv' }]);
      await fixture.whenStable();
      const link = el.querySelector<HTMLAnchorElement>('.link-url')!;
      expect(link.href).toBe('https://omnifilter.test/p/AbCdEfGhIjKlMnOpQrStUv');
      expect(el.querySelector('.link-status')?.textContent).toContain('Link copied.');
      expect(button('Get link')).toBeUndefined();

      await fixture.componentInstance.stopSharing({ ...photo, shareId: 'AbCdEfGhIjKlMnOpQrStUv' });
      expect(api.unshare).toHaveBeenCalled();
      expect(shared[1].shareId).toBeNull();
      await fixture.whenStable();
      expect(el.querySelector('.link-status')?.textContent).toContain('The link no longer works.');
    });

    it("says to copy it by hand where the browser won't let the page", async () => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: vi.fn().mockRejectedValue(new Error('not allowed')) },
        configurable: true,
      });
      fixture.componentRef.setInput('photos', [{ ...photo, shareId: 'AbCdEfGhIjKlMnOpQrStUv' }]);
      await fixture.whenStable();
      await fixture.componentInstance.copyLink({ ...photo, shareId: 'AbCdEfGhIjKlMnOpQrStUv' });
      await fixture.whenStable();
      expect(el.querySelector('.link-status')?.textContent).toContain('press and hold the link');
    });
  });
});

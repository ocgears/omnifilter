import { DatePipe } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { errorMessage } from '../auth.service';
import { refocus } from '../focus';
import { isLocal } from '../guest-photos';
import { Filter, Photo } from '../models';
import { PhotoApi } from '../photo-api.service';
import { photoLabel } from '../editor/stack';
import { downloadName } from '../photo-names';

// The user's saved photos, newest first, to save, share or delete. The
// cards show thumbnails; Save and Share fetch the photo itself.
@Component({
  selector: 'of-gallery',
  imports: [DatePipe],
  templateUrl: './gallery.html',
  styleUrl: './gallery.scss',
})
export class Gallery {
  private readonly host = inject(ElementRef<HTMLElement>);
  private readonly api = inject(PhotoApi);
  private readonly injector = inject(Injector);

  readonly photos = input.required<Photo[]>();
  readonly filters = input.required<Filter[]>();
  // A photo to scroll to and point out, such as the one just made.
  readonly highlight = input<string | null>(null);
  // How many photos may be kept, when there's a limit (the hosted demo).
  readonly limit = input<number | null>(null);
  // How many there are in all, when more than are shown (they're loaded a
  // page at a time), and whether the next page is on its way.
  readonly total = input<number | null>(null);
  readonly loadingMore = input(false);
  readonly more = output<void>();
  readonly remove = output<Photo>();
  // Use the stack a photo was made with again.
  readonly reuse = output<Photo>();
  // Whether kept photos can be shared by link (the server says), and a
  // photo that now has a link, or has none any more.
  readonly sharing = input(false);
  readonly shared = output<{ photo: Photo; shareId: string | null }>();

  // The photo whose delete button is asking "are you sure?".
  readonly confirming = signal<string | null>(null);
  readonly shareError = signal<string | null>(null);
  // The photo being fetched to save or share.
  readonly fetching = signal<string | null>(null);
  // The photo whose link is being made or taken away, and what was last
  // done with a link, under that photo.
  readonly linking = signal<string | null>(null);
  readonly linkStatus = signal<{ id: string; text: string } | null>(null);
  // The Web Share API with files: phones, and some desktop browsers.
  readonly canShare =
    typeof navigator !== 'undefined' && 'share' in navigator && 'canShare' in navigator;

  // The photo last scrolled to, so other changes (a delete) don't scroll.
  private scrolledTo: string | null = null;
  // Object URLs for photos kept in this browser without a thumbnail.
  private readonly fileUrls = new Map<Blob, string>();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      for (const url of this.fileUrls.values()) URL.revokeObjectURL(url);
    });
    effect(() => {
      const id = this.highlight();
      if (!id || id === this.scrolledTo || !this.photos().some((p) => p._id === id)) return;
      this.scrolledTo = id;
      // After the new card is in the page.
      requestAnimationFrame(() => {
        const card = (this.host.nativeElement as HTMLElement).querySelector(
          '#photo-' + CSS.escape(id),
        );
        const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        card?.scrollIntoView?.({ behavior: still ? 'auto' : 'smooth', block: 'center' });
      });
    });
  }

  // What the card shows: the thumbnail, or for a photo kept in this browser
  // without one, the photo itself.
  imageOf(photo: Photo): string {
    if (photo.thumb) return photo.thumb;
    if (photo.file) {
      let url = this.fileUrls.get(photo.file);
      if (!url) this.fileUrls.set(photo.file, (url = URL.createObjectURL(photo.file)));
      return url;
    }
    return photo.content ?? '';
  }

  label(photo: Photo): string {
    return photoLabel(this.filters(), photo);
  }

  fileName(photo: Photo): string {
    return downloadName(this.label(photo), photo);
  }

  // The photo with its own name, fetched first if need be.
  private async file(photo: Photo): Promise<File | null> {
    this.fetching.set(photo._id);
    try {
      const blob = await this.api.file(photo);
      return new File([blob], this.fileName(photo), { type: blob.type });
    } catch (err) {
      this.shareError.set(errorMessage(err, 'Could not fetch that photo.'));
      return null;
    } finally {
      this.fetching.set(null);
    }
  }

  // Buttons at work stay enabled, to keep the focus, and do nothing if
  // pressed again.
  async save(photo: Photo): Promise<void> {
    if (this.fetching() === photo._id) return;
    this.shareError.set(null);
    const file = await this.file(photo);
    if (!file) return;
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    link.click();
    // After the browser has started the download.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async share(photo: Photo): Promise<void> {
    if (this.fetching() === photo._id) return;
    this.shareError.set(null);
    // Safari shares only straight from a tap, so a photo that has to be
    // fetched first is shared on the next one.
    const ready = this.api.fileIfReady(photo);
    let file: File | null;
    if (ready) {
      file = new File([ready], this.fileName(photo), { type: ready.type });
    } else {
      file = await this.file(photo);
      if (!file) return;
    }
    try {
      if (!navigator.canShare({ files: [file] })) {
        this.shareError.set("This browser can't share images; use Save instead.");
        return;
      }
      await navigator.share({ files: [file], title: this.label(photo) });
    } catch (err) {
      const name = (err as Error)?.name;
      // Closing the share sheet isn't an error.
      if (name === 'AbortError') return;
      this.shareError.set(
        name === 'NotAllowedError' && !ready
          ? 'The photo is ready: tap Share again to share it.'
          : 'Could not share that photo.',
      );
    }
  }

  // Photos kept in this browser have no address on the server to share.
  canLink(photo: Photo): boolean {
    return this.sharing() && !isLocal(photo);
  }

  linkOf(photo: Photo): string {
    return photo.shareId ? this.api.shareUrl(photo.shareId) : '';
  }

  // Makes the photo's public link, and copies it where the browser lets the
  // page (some only straight from a tap, which this isn't by then).
  async getLink(photo: Photo): Promise<void> {
    if (this.linking() === photo._id) return;
    this.linking.set(photo._id);
    this.linkStatus.set(null);
    try {
      const shareId = await this.api.share(photo);
      this.shared.emit({ photo, shareId });
      const copied = await this.copy(this.api.shareUrl(shareId));
      this.linkStatus.set({
        id: photo._id,
        text: (copied ? 'Link copied. ' : '') + 'Anyone with the link can see this photo.',
      });
      refocus(this.injector, ['[id="photo-' + photo._id + '"] .copy'], {
        always: true,
        root: this.host.nativeElement,
      });
    } catch (err) {
      this.linkStatus.set({ id: photo._id, text: errorMessage(err, 'Could not make a link.') });
    } finally {
      this.linking.set(null);
    }
  }

  async copyLink(photo: Photo): Promise<void> {
    const copied = await this.copy(this.linkOf(photo));
    this.linkStatus.set({
      id: photo._id,
      text: copied ? 'Link copied.' : "Couldn't copy it here: press and hold the link to copy it.",
    });
  }

  async stopSharing(photo: Photo): Promise<void> {
    if (this.linking() === photo._id) return;
    this.linking.set(photo._id);
    try {
      await this.api.unshare(photo);
      this.shared.emit({ photo, shareId: null });
      this.linkStatus.set({ id: photo._id, text: 'The link no longer works.' });
      refocus(this.injector, ['[id="photo-' + photo._id + '"] .get-link'], {
        always: true,
        root: this.host.nativeElement,
      });
    } catch (err) {
      this.linkStatus.set({ id: photo._id, text: errorMessage(err, 'Could not stop sharing it.') });
    } finally {
      this.linking.set(null);
    }
  }

  private async copy(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  // Asks before deleting, with the focus on Keep; and back to Delete if the
  // photo is kept.
  askDelete(photo: Photo, asking: boolean): void {
    this.confirming.set(asking ? photo._id : null);
    const card = '[id="photo-' + photo._id + '"] ';
    refocus(this.injector, [card + (asking ? '.keep' : '.delete')], {
      always: true,
      root: this.host.nativeElement,
    });
  }

  confirmDelete(photo: Photo): void {
    this.confirming.set(null);
    this.remove.emit(photo);
  }
}

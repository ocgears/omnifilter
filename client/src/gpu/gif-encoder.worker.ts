// Web Worker that encodes recorded RGBA animation frames into an animated
// GIF89a off the main thread (see gif-encoder.ts and gif-recorder.ts).
//
//   page -> worker: { id, frames, options? }   (frame rgba buffers transferred)
//   worker -> page: { id, bytes }              (bytes.buffer transferred)
//                   { id, error }
import { encodeGif, GifEncodeOptions, GifFrame } from './gif-encoder';

interface GifEncodeRequest {
  id: number;
  frames: GifFrame[];
  options?: GifEncodeOptions;
}

addEventListener('message', (event: MessageEvent<GifEncodeRequest>) => {
  const { id, frames, options } = event.data;
  try {
    const bytes = encodeGif(frames, options);
    const transfer: Transferable[] = bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [];
    // Uses the object form of postMessage so DOM types in tsconfig.worker.json
    // and DedicatedWorkerGlobalScope at runtime both accept transferables.
    postMessage({ id, bytes }, { transfer });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    postMessage({ id, error });
  }
});

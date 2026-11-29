// Types for fractal_presets.js, for the TypeScript client.
export interface FractalPresetSpec {
  type: 0 | 1 | 2 | 3;
  centerX: number;
  centerY: number;
  baseZoom: number;
  cRe: number;
  cIm: number;
}

export const FRACTAL_PRESETS: Record<string, FractalPresetSpec>;

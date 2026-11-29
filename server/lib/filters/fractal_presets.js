'use strict';

// Standard fractal starting points shared between server/lib/filters/generative.js
// and client/src/app/editor/fractal-nav.ts.
// type: 0 = Mandelbrot, 1 = Julia, 2 = Burning Ship, 3 = Tricorn (Mandelbar).
const FRACTAL_PRESETS = {
  mandelbrot: { type: 0, centerX: -0.5, centerY: 0.0, baseZoom: 1.0, cRe: -0.7, cIm: 0.27015 },
  seahorse: { type: 0, centerX: -0.74364, centerY: 0.13183, baseZoom: 32.0, cRe: -0.74364, cIm: 0.13183 },
  elephant: { type: 0, centerX: 0.28172, centerY: 0.57711, baseZoom: 24.0, cRe: 0.28172, cIm: 0.57711 },
  julia_spiral: { type: 1, centerX: 0.0, centerY: 0.0, baseZoom: 1.0, cRe: -0.4, cIm: 0.6 },
  julia_rabbit: { type: 1, centerX: 0.0, centerY: 0.0, baseZoom: 1.0, cRe: -0.123, cIm: 0.745 },
  julia_dragon: { type: 1, centerX: 0.0, centerY: 0.0, baseZoom: 1.0, cRe: -0.8, cIm: 0.156 },
  julia_dendrite: { type: 1, centerX: 0.0, centerY: 0.0, baseZoom: 1.0, cRe: 0.0, cIm: 1.0 },
  julia_siegel: { type: 1, centerX: 0.0, centerY: 0.0, baseZoom: 1.0, cRe: -0.391, cIm: -0.587 },
  burning_ship: { type: 2, centerX: -0.45, centerY: -0.5, baseZoom: 0.9, cRe: -0.45, cIm: -0.5 },
  tricorn: { type: 3, centerX: -0.3, centerY: 0.0, baseZoom: 0.95, cRe: -0.3, cIm: 0.0 }
};

module.exports = { FRACTAL_PRESETS: FRACTAL_PRESETS };

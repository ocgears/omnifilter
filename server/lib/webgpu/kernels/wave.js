'use strict';

// Water ripple simulation kernels (WGSL + WebGL2 gather shaders).
// Each cell of the float4 state grid stores vec4f(curr, prev, 0.0, 0.0), so
// wave_step is a single-input, single-output gather pass.

exports.WAVE = {
  wave_init: {
    args: 'state:f4out gw:i32 gh:i32',
    guard: 'none',
    workgroup: [8, 8],
    body: `
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= gw || y >= gh) { return; }
  state[y * gw + x] = vec4f(0.0);`
  },

  wave_seed: {
    args: 'cells_in:f4s cells_out:f4out gw:i32 gh:i32 cx:f32 cy:f32 radius:f32 amp:f32',
    guard: 'none',
    workgroup: [8, 8],
    body: `
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= gw || y >= gh) { return; }
  let c = cells_in[y * gw + x];
  let dx = (f32(x) + 0.5) - cx;
  let dy = (f32(y) + 0.5) - cy;
  let r = max(radius, 0.5);
  let d = sqrt(dx * dx + dy * dy);
  var h = c.x;
  if (d < r) {
    let drop = 0.5 * (1.0 + cos(PI * d / r));
    h = clamp(h + amp * drop, -2.0, 2.0);
  }
  cells_out[y * gw + x] = vec4f(h, c.y, 0.0, 0.0);`
  },

  wave_step: {
    args: 'cells_in:f4s cells_out:f4out gw:i32 gh:i32 damping:f32',
    guard: 'none',
    workgroup: [8, 8],
    body: `
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= gw || y >= gh) { return; }
  let xl = max(x - 1, 0);
  let xr = min(x + 1, gw - 1);
  let yu = max(y - 1, 0);
  let yd = min(y + 1, gh - 1);
  let c = cells_in[y * gw + x];
  let left = cells_in[y * gw + xl].x;
  let right = cells_in[y * gw + xr].x;
  let up = cells_in[yu * gw + x].x;
  let down = cells_in[yd * gw + x].x;
  let next = clamp((0.5 * (left + right + up + down) - c.y) * damping, -2.0, 2.0);
  cells_out[y * gw + x] = vec4f(next, c.x, 0.0, 0.0);`
  },

  wave_render: {
    args: 'state:imgf4 src:img dst:out width:i32 height:i32 gw:i32 gh:i32 refraction:f32',
    helpers: `
fn wave_pow32(v: f32) -> f32 {
  let a = v * v;
  let b = a * a;
  let c = b * b;
  let d = c * c;
  return d * d;
}`,
    body: `
  let gp = vec2f((f32(x) + 0.5) * f32(gw) / f32(width), (f32(y) + 0.5) * f32(gh) / f32(height));
  let hl = linear_state(gp - vec2f(1.0, 0.0), gw, gh).x;
  let hr = linear_state(gp + vec2f(1.0, 0.0), gw, gh).x;
  let hu = linear_state(gp - vec2f(0.0, 1.0), gw, gh).x;
  let hd = linear_state(gp + vec2f(0.0, 1.0), gw, gh).x;
  let gx = (hr - hl) * 0.5;
  let gy = (hd - hu) * 0.5;
  if (gx == 0.0 && gy == 0.0) {
    dst[i] = src[i];
  } else {
    let sp = vec2f(f32(x) + 0.5, f32(y) + 0.5) + vec2f(gx, gy) * refraction;
    let sampled = sample_rgba_src(sp, width, height);
    let n = normalize(vec3f(-gx * 2.5, -gy * 2.5, 1.0));
    let light = normalize(vec3f(-0.6, -0.6, 0.8));
    let half_v = normalize(light + vec3f(0.0, 0.0, 1.0));
    let slope2 = gx * gx + gy * gy;
    let mask = min(slope2 * 10000.0, 1.0) * sampled.w;
    let base_spec = wave_pow32(max(half_v.z, 0.0));
    let spec = max(wave_pow32(max(dot(n, half_v), 0.0)) - base_spec, 0.0);
    let shade = (dot(n, light) - light.z) * 0.14;
    let highlight = (spec * 0.45 + shade) * mask;
    let rgb = clamp(sampled.xyz + vec3f(highlight), vec3f(0.0), vec3f(1.0));
    dst[i] = from_rgb(rgb, sat_u8(sampled.w * 255.0));
  }`
  }
};

'use strict';

// native/kernels/stylize.cl.

exports.STYLIZE = {
  sobel: {
    args: 'src:in dst:out width:i32 height:i32 scale:f32 mode:i32',
    body: `
  let tl = luma(rgb_at_src(x - 1, y - 1, width, height));
  let t = luma(rgb_at_src(x, y - 1, width, height));
  let tr = luma(rgb_at_src(x + 1, y - 1, width, height));
  let l = luma(rgb_at_src(x - 1, y, width, height));
  let r = luma(rgb_at_src(x + 1, y, width, height));
  let bl = luma(rgb_at_src(x - 1, y + 1, width, height));
  let b = luma(rgb_at_src(x, y + 1, width, height));
  let br = luma(rgb_at_src(x + 1, y + 1, width, height));
  let gx = (tr + 2.0 * r + br) - (tl + 2.0 * l + bl);
  let gy = (bl + 2.0 * b + br) - (tl + 2.0 * t + tr);
  let mag = clamp(sqrt(gx * gx + gy * gy) * scale, 0.0, 1.0);
  var o: vec3f;
  if (mode == 0) { o = vec3f(mag); }
  else if (mode == 1) { o = vec3f(1.0 - mag); }
  else { o = hsv_to_rgb(atan2(gy, gx) / (2.0 * PI) + 0.5, 1.0, mag); }
  dst[i] = from_rgb(o, alpha_of(src[i]));`
  },

  color_dodge: {
    args: 'base:in layer:in dst:out width:i32 height:i32',
    body: `
  let b = to_rgb(base[i]);
  let l = to_rgb(layer[i]);
  dst[i] = from_rgb(min(b / max(1.0 - l, vec3f(1e-3)), vec3f(1.0)), alpha_of(base[i]));`
  },

  bilateral: {
    args: 'src:in dst:out width:i32 height:i32 radius:i32 sigma_s:f32 sigma_r:f32 row0:i32',
    guard: 'band',
    body: `
  let c0 = premul_pixel(src[i]);
  // exp(v) == exp2(v * log2(e)); fold log2(e) into ks and kr once per pixel.
  let ks = -0.72134752 / (sigma_s * sigma_s);
  let kr = -0.72134752 / (sigma_r * sigma_r);
  let w1 = width - 1;
  let h1 = height - 1;
  var sum = vec4f(0.0);
  var wsum = 0.0;
  for (var dy = -radius; dy <= radius; dy++) {
    let row = clamp(y + dy, 0, h1) * width;
    let dy2ks = f32(dy * dy) * ks;
    for (var dx = -radius; dx <= radius; dx++) {
      let c = premul_pixel(src[row + clamp(x + dx, 0, w1)]);
      let d = c - c0;
      let w = exp2(f32(dx * dx) * ks + dy2ks + dot(d, d) * kr);
      sum += c * w;
      wsum += w;
    }
  }
  dst[i] = from_rgba(unpremultiply(sum / wsum));`
  },

  quantize_luma: {
    args: 'src:in dst:out width:i32 height:i32 levels:i32 sharpness:f32',
    body: `
  let c = to_rgb(src[i]);
  let l = luma(c);
  let band = 1.0 / f32(levels);
  let nearest = band * round(l / band);
  let q = nearest + 0.5 * band * tanh(sharpness * (l - nearest) / band);
  dst[i] = from_rgb(with_luma(c, q), alpha_of(src[i]));`
  },

  dog_lines: {
    args: 'narrow:in wide:in dst:out width:i32 height:i32 threshold:f32 sharpness:f32',
    body: `
  let d = luma(to_rgb(narrow[i])) - luma(to_rgb(wide[i]));
  let ink = clamp((-d - threshold) * sharpness, 0.0, 1.0);
  dst[i] = from_rgb(vec3f(ink), 255u);`
  },

  cartoon_combine: {
    args: 'colour:in ink:in dst:out width:i32 height:i32',
    body: `
  let k = f32(bytes4(ink[i]).x) / 255.0;
  dst[i] = from_rgb(to_rgb(colour[i]) * (1.0 - k), alpha_of(colour[i]));`
  },

  kuwahara: {
    args: 'src:in dst:out width:i32 height:i32 radius:i32 row0:i32',
    guard: 'band',
    body: `
  var s0 = vec4f(0.0);
  var s1 = vec4f(0.0);
  var s2 = vec4f(0.0);
  var s3 = vec4f(0.0);
  var q0 = vec4f(0.0);
  var q1 = vec4f(0.0);
  var q2 = vec4f(0.0);
  var q3 = vec4f(0.0);
  let w1 = width - 1;
  let h1 = height - 1;
  for (var dy = -radius; dy <= radius; dy++) {
    let row = clamp(y + dy, 0, h1) * width;
    var ls = vec4f(0.0);
    var lq = vec4f(0.0);
    for (var dx = -radius; dx < 0; dx++) {
      let c = premul_pixel(src[row + max(x + dx, 0)]);
      ls += c;
      lq += c * c;
    }
    let cc = premul_pixel(src[row + x]);
    let cc2 = cc * cc;
    ls += cc;
    lq += cc2;
    var rs = cc;
    var rq = cc2;
    for (var dx = 1; dx <= radius; dx++) {
      let c = premul_pixel(src[row + min(x + dx, w1)]);
      rs += c;
      rq += c * c;
    }
    if (dy <= 0) {
      s0 += ls;
      q0 += lq;
      s1 += rs;
      q1 += rq;
    }
    if (dy >= 0) {
      s2 += ls;
      q2 += lq;
      s3 += rs;
      q3 += rq;
    }
  }
  let inv_n = 1.0 / f32((radius + 1) * (radius + 1));
  let m0 = s0 * inv_n;
  let v0v = q0 * inv_n - m0 * m0;
  var best = v0v.x + v0v.y + v0v.z + v0v.w;
  var out = m0;
  let m1 = s1 * inv_n;
  let v1v = q1 * inv_n - m1 * m1;
  let v1 = v1v.x + v1v.y + v1v.z + v1v.w;
  if (v1 < best) { best = v1; out = m1; }
  let m2 = s2 * inv_n;
  let v2v = q2 * inv_n - m2 * m2;
  let v2 = v2v.x + v2v.y + v2v.z + v2v.w;
  if (v2 < best) { best = v2; out = m2; }
  let m3 = s3 * inv_n;
  let v3v = q3 * inv_n - m3 * m3;
  let v3 = v3v.x + v3v.y + v3v.z + v3v.w;
  if (v3 < best) { out = m3; }
  dst[i] = from_rgba(unpremultiply(out));`
  },

  median: {
    args: 'src:in dst:out width:i32 height:i32 radius:i32 row0:i32',
    guard: 'band',
    body: `
  let side = 2 * radius + 1;
  let k = u32(side * side) / 2u;
  var visible = 0u;
  for (var dy = -radius; dy <= radius; dy++) {
    for (var dx = -radius; dx <= radius; dx++) {
      visible += select(0u, 1u, alpha_of(at_src(x + dx, y + dy, width, height)) > 0u);
    }
  }
  if (visible == 0u) {
    dst[i] = 0u;
    return;
  }
  let kc = visible / 2u;
  var m = vec4u(0u);
  for (var bit = 7; bit >= 0; bit--) {
    let cand = m | vec4u(1u << u32(bit));
    var below = vec4u(0u);
    for (var dy = -radius; dy <= radius; dy++) {
      for (var dx = -radius; dx <= radius; dx++) {
        let p = bytes4(at_src(x + dx, y + dy, width, height));
        let shown = select(0u, 1u, p.w > 0u);
        below += vec4u(select(0u, 1u, p.x < cand.x) & shown, select(0u, 1u, p.y < cand.y) & shown,
                       select(0u, 1u, p.z < cand.z) & shown, select(0u, 1u, p.w < cand.w));
      }
    }
    if (below.x <= kc) { m.x = cand.x; }
    if (below.y <= kc) { m.y = cand.y; }
    if (below.z <= kc) { m.z = cand.z; }
    if (below.w <= k) { m.w = cand.w; }
  }
  dst[i] = pack_bytes(m);`
  },

  crosshatch: {
    args: 'src:in dst:out width:i32 height:i32 spacing:f32 line_width:f32 colour:i32',
    helpers: `
fn hatch(v: f32, spacing: f32, line_width: f32) -> f32 {
  let d = abs(v - spacing * round(v / spacing));
  return 1.0 - smoothstep(line_width * 0.5 - 0.5, line_width * 0.5 + 0.5, d);
}`,
    body: `
  let c = to_rgb(src[i]);
  let l = luma(c);
  let a = f32(x + y) * 0.70710678;
  let b = f32(x - y) * 0.70710678;
  var ink = 0.0;
  if (l < 0.85) { ink = max(ink, hatch(a, spacing, line_width)); }
  if (l < 0.65) { ink = max(ink, hatch(b, spacing, line_width)); }
  if (l < 0.45) { ink = max(ink, hatch(a + spacing * 0.5, spacing, line_width)); }
  if (l < 0.25) { ink = max(ink, hatch(b + spacing * 0.5, spacing, line_width)); }
  let paper = vec3f(0.98, 0.96, 0.91);
  var pen = vec3f(0.12, 0.12, 0.16);
  if (colour != 0) { pen = c * 0.7; }
  dst[i] = from_rgb(mix(paper, pen, ink), alpha_of(src[i]));`
  },

  structure_tensor: {
    args: 'src:in tensor:f4out width:i32 height:i32',
    body: `
  let tl = rgb_at_src(x - 1, y - 1, width, height);
  let t = rgb_at_src(x, y - 1, width, height);
  let tr = rgb_at_src(x + 1, y - 1, width, height);
  let l = rgb_at_src(x - 1, y, width, height);
  let r = rgb_at_src(x + 1, y, width, height);
  let bl = rgb_at_src(x - 1, y + 1, width, height);
  let b = rgb_at_src(x, y + 1, width, height);
  let br = rgb_at_src(x + 1, y + 1, width, height);
  let fx = ((tr + 2.0 * r + br) - (tl + 2.0 * l + bl)) * 0.25;
  let fy = ((bl + 2.0 * b + br) - (tl + 2.0 * t + tr)) * 0.25;
  tensor[i] = vec4f(dot(fx, fx), dot(fx, fy), dot(fy, fy), 0.0);`
  },

  tensor_orientation: {
    args: 'tensor:f4s orient:f4out width:i32 height:i32',
    body: `
  let g = tensor[i];
  let root = sqrt((g.x - g.z) * (g.x - g.z) + 4.0 * g.y * g.y);
  let lambda1 = 0.5 * (g.x + g.z + root);
  let lambda2 = 0.5 * (g.x + g.z - root);
  let v = vec2f(lambda1 - g.x, -g.y);
  var t = vec2f(0.0, 1.0);
  if (length(v) > 0.0) { t = normalize(v); }
  let phi = -atan2(t.y, t.x);
  var a = 0.0;
  if (lambda1 + lambda2 > 0.0) { a = (lambda1 - lambda2) / (lambda1 + lambda2); }
  orient[i] = vec4f(t, phi, a);`
  },

  anisotropic_kuwahara: {
    args: 'src:in orient:f4s dst:out width:i32 height:i32 radius:f32 q:f32 alpha:f32 row0:i32',
    guard: 'band',
    body: `
  var m: array<vec4f, 8>;
  var s: array<vec3f, 8>;
  let o = orient[i];
  let a = radius * clamp((alpha + o.w) / alpha, 0.1, 2.0);
  let b = radius * clamp(alpha / (alpha + o.w), 0.1, 2.0);
  // orient.xy is the unit tangent (cos(-phi), sin(-phi)) = (cos(phi), -sin(phi)).
  let cos_phi = o.x;
  let sin_phi = -o.y;
  let sr0 = vec2f(cos_phi, sin_phi) * (0.5 / a);
  let sr1 = vec2f(-sin_phi, cos_phi) * (0.5 / b);
  let a2 = a * a;
  let b2 = b * b;
  let c2p = cos_phi * cos_phi;
  let s2p = sin_phi * sin_phi;
  let max_x = i32(sqrt(a2 * c2p + b2 * s2p));
  let max_y = i32(sqrt(a2 * s2p + b2 * c2p));
  let zeta = 2.0 / radius;
  // zero_cross = 3 * PI / 8: cos = 0.38268343, 1 / sin^2 = 1.17157288.
  let eta = (zeta + 0.38268343) * 1.17157288;
  var stride = 1;
  if (radius > 4.0) { stride = 2; }
  let step_k = vec2f(sr0.x, sr1.x);
  let step_j = vec2f(sr0.y, sr1.y);
  let qa = dot(step_k, step_k);
  let inv_qa = 1.0 / qa;
  let qb_j = dot(step_k, step_j);
  let w1 = width - 1;
  let h1 = height - 1;
  for (var j = -max_y; j <= max_y; j += stride) {
    let fj = f32(j);
    let vj = step_j * fj;
    let qb = qb_j * fj;
    let qc = dot(vj, vj) - 0.25;
    let disc = qb * qb - qa * qc;
    if (disc < -1e-5) { continue; }
    let root = sqrt(max(0.0, disc));
    var k_lo = max(-max_x, i32(floor((-qb - root) * inv_qa)) - 1);
    if (stride == 2 && ((k_lo + max_x) & 1) != 0) { k_lo += 1; }
    let k_hi = min(max_x, i32(ceil((-qb + root) * inv_qa)) + 1);
    let row = clamp(y + j, 0, h1) * width;
    for (var k = k_lo; k <= k_hi; k += stride) {
      let v = vj + step_k * f32(k);
      let vv = dot(v, v);
      if (vv > 0.25) { continue; }
      let p = src[row + clamp(x + k, 0, w1)];
      if (alpha_of(p) == 0u) { continue; }
      let rgba = px(p);
      let c = rgba.xyz;
      let c1 = vec4f(c, 1.0);
      let c2 = c * c;
      let vxx = zeta - eta * v.x * v.x;
      let vyy = zeta - eta * v.y * v.y;
      let z0 = max(vec4f(0.0), vec4f(v.y + vxx, -v.x + vyy, -v.y + vxx, v.x + vyy));
      let we = z0 * z0;
      let vr = 0.70710678 * vec2f(v.x - v.y, v.x + v.y);
      let rxx = zeta - eta * vr.x * vr.x;
      let ryy = zeta - eta * vr.y * vr.y;
      let z1 = max(vec4f(0.0), vec4f(vr.y + rxx, -vr.x + ryy, -vr.y + rxx, vr.x + ryy));
      let wo = z1 * z1;
      let sum = we.x + we.y + we.z + we.w + wo.x + wo.y + wo.z + wo.w;
      // exp(-3.125 * vv) == exp2(-4.5084220 * vv), and rotation preserves dot(v, v).
      let g = exp2(-4.5084220 * vv) / sum * rgba.w;
      let ge = we * g;
      let go = wo * g;
      m[0] += c1 * ge.x; s[0] += c2 * ge.x;
      m[1] += c1 * go.x; s[1] += c2 * go.x;
      m[2] += c1 * ge.y; s[2] += c2 * ge.y;
      m[3] += c1 * go.y; s[3] += c2 * go.y;
      m[4] += c1 * ge.z; s[4] += c2 * ge.z;
      m[5] += c1 * go.z; s[5] += c2 * go.z;
      m[6] += c1 * ge.w; s[6] += c2 * ge.w;
      m[7] += c1 * go.w; s[7] += c2 * go.w;
    }
  }
  let half_q = 0.5 * q;
  var out = vec4f(0.0);
  for (var n = 0; n < 8; n++) {
    let mw = m[n].w;
    if (mw <= 0.0) { continue; }
    let inv_w = 1.0 / mw;
    let mean = m[n].xyz * inv_w;
    let variance = abs(s[n] * inv_w - mean * mean);
    let sigma2 = variance.x + variance.y + variance.z;
    let wn = 1.0 / (1.0 + pow(255.0 * sigma2, half_q));
    out += vec4f(mean * wn, wn);
  }
  var rgb = vec3f(0.0);
  if (out.w > 0.0) { rgb = out.xyz / out.w; }
  dst[i] = from_rgb(rgb, alpha_of(src[i]));`
  }
};

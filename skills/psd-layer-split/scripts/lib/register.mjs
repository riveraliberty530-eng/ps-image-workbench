// Align a generated image to the source canvas.
// Transform t maps canvas pixel coords -> generated pixel coords: g = k * c + o (per axis).
// Image models rarely return the exact canvas size/aspect and drift by a few pixels,
// so every generated layer is registered before its pixels are used.
import { resize, resizeMask } from './raster.mjs';

function planar(image) {
  const n = image.width * image.height;
  const p = { w: image.width, h: image.height, c: [new Float32Array(n), new Float32Array(n), new Float32Array(n)], a: new Float32Array(n) };
  for (let i = 0; i < n; i++) {
    p.c[0][i] = image.data[i * 4]; p.c[1][i] = image.data[i * 4 + 1]; p.c[2][i] = image.data[i * 4 + 2];
    p.a[i] = image.data[i * 4 + 3] / 255;
  }
  return p;
}

function sample(p, x, y, out) {
  const fx = x - 0.5, fy = y - 0.5;
  if (fx < -0.5 || fy < -0.5 || fx > p.w - 0.5 || fy > p.h - 0.5) return false;
  const x0 = Math.max(0, Math.min(p.w - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(p.h - 2, Math.floor(fy)));
  const tx = Math.min(1, Math.max(0, fx - x0)), ty = Math.min(1, Math.max(0, fy - y0));
  const i00 = y0 * p.w + x0, i10 = i00 + 1, i01 = i00 + p.w, i11 = i01 + 1;
  const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
  for (let c = 0; c < 3; c++) {
    const ch = p.c[c];
    out[c] = ch[i00] * w00 + ch[i10] * w10 + ch[i01] * w01 + ch[i11] * w11;
  }
  return true;
}

// Fixed points live in one image ("fixed"), moving values are sampled from the other.
// direction 'canvas': fixed = source canvas points, sampled in gen via forward transform.
// direction 'gen'   : fixed = gen points, sampled in source via inverse transform.
function makeCost(fixedPts, fixedVals, moving, direction, scaleFixed, scaleMoving) {
  // Zero-mean truncated L1: robust to a global colour offset and to occluded/changed areas.
  // (Normalised correlation is degenerate on smooth gradients: a shifted gradient still
  // correlates perfectly, so it cannot be used to locate plain studio backgrounds.)
  const n = fixedPts.length / 2;
  const out = new Float32Array(3);
  const mv = new Float32Array(n * 3);
  const ok = new Uint8Array(n);
  return (t) => {
    const kx = t.kx * scaleMoving / scaleFixed, ky = t.ky * scaleMoving / scaleFixed;
    const ox = t.ox * scaleMoving, oy = t.oy * scaleMoving;
    const ikx = t.kx * scaleFixed / scaleMoving, iky = t.ky * scaleFixed / scaleMoving;
    let valid = 0;
    const mf = [0, 0, 0], mm = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const fx = fixedPts[i * 2], fy = fixedPts[i * 2 + 1];
      const mx = direction === 'canvas' ? fx * kx + ox : (fx - t.ox * scaleFixed) / ikx;
      const my = direction === 'canvas' ? fy * ky + oy : (fy - t.oy * scaleFixed) / iky;
      ok[i] = sample(moving, mx, my, out) ? 1 : 0;
      if (!ok[i]) continue;
      valid++;
      for (let c = 0; c < 3; c++) { mv[i * 3 + c] = out[c]; mf[c] += fixedVals[i * 3 + c]; mm[c] += out[c]; }
    }
    if (valid < n * 0.5) return 2;
    for (let c = 0; c < 3; c++) { mf[c] /= valid; mm[c] /= valid; }
    let err = 0;
    for (let i = 0; i < n; i++) {
      if (!ok[i]) continue;
      let d = 0;
      for (let c = 0; c < 3; c++) d += Math.abs((fixedVals[i * 3 + c] - mf[c]) - (mv[i * 3 + c] - mm[c]));
      err += Math.min(d, 90) / 90;
    }
    return err / valid + (1 - valid / n) * 0.5;
  };
}

function collectPoints(p, mask, maxPoints) {
  const idx = [];
  for (let i = 0; i < p.w * p.h; i++) if (mask[i] > 0.5) idx.push(i);
  const stride = Math.max(1, Math.floor(idx.length / maxPoints));
  const pts = [], vals = [];
  for (let j = 0; j < idx.length; j += stride) {
    const i = idx[j];
    pts.push((i % p.w) + 0.5, Math.floor(i / p.w) + 0.5);
    vals.push(p.c[0][i], p.c[1][i], p.c[2][i]);
  }
  return { pts: Float32Array.from(pts), vals: Float32Array.from(vals) };
}

// Prior: stay near the start unless the image evidence clearly says otherwise.
// Aspect changes are penalised hardest (image models rarely stretch content).
function regularised(cost, start, W) {
  return t => {
    const sx = Math.abs(Math.log(t.kx / start.kx)), sy = Math.abs(Math.log(t.ky / start.ky));
    const aspect = Math.abs(Math.log((t.kx / t.ky) / (start.kx / start.ky)));
    const off = (Math.abs(t.ox - start.ox) / start.kx + Math.abs(t.oy - start.oy) / start.ky) / W;
    return cost(t) + 0.25 * (sx + sy) + 1.5 * aspect + 0.15 * off;
  };
}

function patternSearch(cost, start, steps, minSteps, maxIter = 400) {
  let t = { ...start }, best = cost(t), iter = 0;
  const keys = Object.keys(steps);
  const step = { ...steps };
  while (iter++ < maxIter) {
    let improved = false;
    for (const k of keys) {
      for (const dir of [1, -1]) {
        const cand = { ...t, [k]: t[k] + dir * step[k] };
        const c = cost(cand);
        if (c < best - 1e-7) { best = c; t = cand; improved = true; break; }
      }
    }
    if (!improved) {
      let done = true;
      for (const k of keys) { step[k] /= 2; if (step[k] > minSteps[k]) done = false; }
      if (done) break;
    }
  }
  return { t, cost: best };
}

function initialGuesses(W, H, gw, gh, extra = []) {
  const stretch = { kx: gw / W, ky: gh / H, ox: 0, oy: 0 };
  const contain = Math.max(W / gw, H / gh); // canvas units per gen px when gen content is letterboxed
  const cover = Math.min(W / gw, H / gh);
  const centred = s => ({ kx: 1 / s, ky: 1 / s, ox: (gw - W / s) / 2, oy: (gh - H / s) / 2 });
  return [stretch, centred(contain), centred(cover), ...extra];
}

/**
 * Register `gen` to `source`.
 * mode 'canvas': `mask` (canvas-sized) selects source pixels expected to match (e.g. background).
 * mode 'gen'   : `mask` (gen-sized) selects gen pixels expected to match (e.g. opaque object).
 */
export function register(source, gen, { mask, mode = 'canvas', guesses = [], maxPoints = 20000 } = {}) {
  const W = source.width, H = source.height, gw = gen.width, gh = gen.height;
  let candidates = initialGuesses(W, H, gw, gh, guesses);
  let result = null;
  const levels = [256, 640, Math.min(1400, Math.max(W, H))].filter((v, i, a) => i === 0 || v > a[i - 1]);
  for (const [li, size] of levels.entries()) {
    const fs = Math.min(1, size / Math.max(W, H));
    const fg = Math.min(1, size / Math.max(gw, gh));
    const sw = Math.max(8, Math.round(W * fs)), sh = Math.max(8, Math.round(H * fs));
    const gsw = Math.max(8, Math.round(gw * fg)), gsh = Math.max(8, Math.round(gh * fg));
    const src = planar(resize(source, sw, sh));
    const gp = planar(resize(gen, gsw, gsh));
    const scaleFixed = mode === 'canvas' ? sw / W : gsw / gw;
    const scaleMoving = mode === 'canvas' ? gsw / gw : sw / W;
    let fixedP, levelMask;
    if (mode === 'canvas') { fixedP = src; levelMask = resizeMask(mask, W, H, sw, sh); }
    else { fixedP = gp; levelMask = resizeMask(mask, gw, gh, gsw, gsh); }
    const { pts, vals } = collectPoints(fixedP, levelMask, maxPoints);
    if (pts.length < 40) throw new Error('可用于对齐的像素太少，检查蒙版或生成图。');
    const moving = mode === 'canvas' ? gp : src;
    const cost = makeCost(pts, vals, moving, mode, scaleFixed, scaleMoving);
    const pxStep = 1 / (mode === 'canvas' ? scaleMoving : scaleFixed); // one level pixel in gen units
    const starts = li === 0 ? candidates : [result.t];
    const runs = starts.map(s => patternSearch(regularised(cost, li === 0 ? s : result.start, W),
      s,
      { kx: s.kx * (li === 0 ? 0.06 : 0.01), ky: s.ky * (li === 0 ? 0.06 : 0.01), ox: pxStep * (li === 0 ? 12 : 3), oy: pxStep * (li === 0 ? 12 : 3) },
      { kx: s.kx * 0.0004, ky: s.ky * 0.0004, ox: pxStep * 0.1, oy: pxStep * 0.1 }));
    runs.forEach((r, n) => { r.start = li === 0 ? starts[n] : result.start; });
    runs.sort((a, b) => a.cost - b.cost);
    result = runs[0];
  }
  return { transform: result.t, score: 1 - cost0(result) };
  function cost0(r) { return r.cost; }
}

export function describeTransform(t, W, H, gw, gh) {
  // canvas-space description: scale of gen content relative to stretch-fit and offset in canvas px
  return {
    scaleX: +(gw / W / t.kx).toFixed(4), scaleY: +(gh / H / t.ky).toFixed(4),
    offsetX: +(-t.ox / t.kx).toFixed(2), offsetY: +(-t.oy / t.ky).toFixed(2)
  };
}

function sampleMask(m, w, h, x, y) {
  const fx = x - 0.5, fy = y - 0.5;
  if (fx < -0.5 || fy < -0.5 || fx > w - 0.5 || fy > h - 0.5) return 0;
  const x0 = Math.max(0, Math.min(w - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(h - 2, Math.floor(fy)));
  const tx = Math.min(1, Math.max(0, fx - x0)), ty = Math.min(1, Math.max(0, fy - y0));
  const i = y0 * w + x0;
  return m[i] * (1 - tx) * (1 - ty) + m[i + 1] * tx * (1 - ty) + m[i + w] * (1 - tx) * ty + m[i + w + 1] * tx * ty;
}

/**
 * Silhouette registration: align a generated object's alpha (gen space) with a canvas-space
 * foreground likelihood map (where the source differs from the clean background).
 * Occluders in front of the object also differ from the background, which is consistent
 * with a complete (amodal) generated object, so occlusion does not bias the fit.
 */
export function registerMask(target, W, H, moving, gw, gh, { region, guesses = [], maxPoints = 30000, source = null, gen = null, colorWeight = 0.6 } = {}) {
  let result = null;
  const candidates = initialGuesses(W, H, gw, gh, guesses);
  const levels = [192, 512, Math.min(1400, Math.max(W, H))].filter((v, i, a) => i === 0 || v > a[i - 1]);
  for (const [li, size] of levels.entries()) {
    const fs = Math.min(1, size / Math.max(W, H)), fg = Math.min(1, size / Math.max(gw, gh));
    const sw = Math.max(8, Math.round(W * fs)), sh = Math.max(8, Math.round(H * fs));
    const gsw = Math.max(8, Math.round(gw * fg)), gsh = Math.max(8, Math.round(gh * fg));
    const tl = resizeMask(target, W, H, sw, sh), ml = resizeMask(moving, gw, gh, gsw, gsh), rl = resizeMask(region, W, H, sw, sh);
    const sp = source && gen ? planar(resize(source, sw, sh)) : null;
    const gp = source && gen ? planar(resize(gen, gsw, gsh)) : null;
    const px = new Float32Array(3);
    const pts = [], vals = [];
    let count = 0; for (let i = 0; i < sw * sh; i++) if (rl[i] > 0.5) count++;
    const stride = Math.max(1, Math.floor(count / maxPoints));
    for (let i = 0, c = 0; i < sw * sh; i++) if (rl[i] > 0.5 && (c++ % stride === 0)) { pts.push((i % sw) + 0.5, Math.floor(i / sw) + 0.5); vals.push(tl[i]); }
    const sC = sw / W, sG = gsw / gw;
    const cost = t => {
      const kx = t.kx * sG / sC, ky = t.ky * sG / sC, ox = t.ox * sG, oy = t.oy * sG;
      let inter = 0, uni = 0, cd = 0, cn = 0;
      for (let j = 0; j < vals.length; j++) {
        const gx = pts[j * 2] * kx + ox, gy = pts[j * 2 + 1] * ky + oy;
        const a = vals[j], b = sampleMask(ml, gsw, gsh, gx, gy);
        inter += Math.min(a, b); uni += Math.max(a, b);
        if (sp && b > 0.9 && sample(gp, gx, gy, px)) {
          // colour agreement between the generated object and the source pixel it lands on
          const i = Math.floor(pts[j * 2 + 1]) * sw + Math.floor(pts[j * 2]);
          const d = Math.abs(sp.c[0][i] - px[0]) + Math.abs(sp.c[1][i] - px[1]) + Math.abs(sp.c[2][i] - px[2]);
          cd += Math.min(d, 150) / 150; cn++;
        }
      }
      const shape = uni > 0 ? 1 - inter / uni : 1;
      return shape + (cn ? colorWeight * cd / cn : colorWeight);
    };
    const pxStep = 1 / sG;
    const starts = li === 0 ? candidates : [result.t];
    const runs = starts.map(s => patternSearch(cost, s,
      { kx: s.kx * (li === 0 ? 0.08 : 0.01), ky: s.ky * (li === 0 ? 0.08 : 0.01), ox: pxStep * (li === 0 ? 16 : 3), oy: pxStep * (li === 0 ? 16 : 3) },
      { kx: s.kx * 0.0003, ky: s.ky * 0.0003, ox: pxStep * 0.08, oy: pxStep * 0.08 }));
    runs.sort((a, b) => a.cost - b.cost);
    result = runs[0];
  }
  return { transform: result.t, score: 1 - result.cost };
}

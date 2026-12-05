// Build full-canvas layers from: source.png + plan.json + gen/*.png.
//
// Principle: generated images are only trusted where the source has no information
// (areas hidden behind removed elements). Wherever the source is visible, layer pixels
// and alpha are recovered from the source itself, using the generated background/object
// as the "known" colours for matting. That keeps positions, edges and colours identical
// to the original while still giving complete, movable layers.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  alphaOf, blur, bounds, boxMask, composite, createImage, dilate, erode, maskToImage, parseHex,
  polygonMask, pushPull, readImage, resize, toHex, warp, warpMask, writePng
} from './raster.mjs';
import { describeTransform, register, registerMask } from './register.mjs';
import { fontIndex, matchFont, renderLine } from './fonts.mjs';
import { measureRecomposite, writeMovementQa } from './qa.mjs';
import { objectBox, readPlan } from './plan.mjs';

const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);
const neighbors4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];

function regionOf(mask, W, H, pad = 0, threshold = 0.02) {
  const b = bounds(mask, W, H, threshold);
  if (!b) return null;
  return { x0: Math.max(0, b.left - pad), y0: Math.max(0, b.top - pad), x1: Math.min(W, b.right + pad), y1: Math.min(H, b.bottom + pad) };
}

function percentile(values, p) {
  if (!values.length) return 0;
  const s = Float32Array.from(values).sort();
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

function safeName(s) { return String(s).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'layer'; }

// Dominant flat colour along the border of a generated image (the key background).
function detectKey(img) {
  const { width: w, height: h, data } = img;
  const bins = new Map();
  const frame = Math.max(2, Math.round(Math.min(w, h) * 0.02));
  let total = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (x >= frame && y >= frame && x < w - frame && y < h - frame) continue;
    const k = (y * w + x) * 4;
    const bin = ((data[k] >> 3) << 10) | ((data[k + 1] >> 3) << 5) | (data[k + 2] >> 3);
    const e = bins.get(bin) || { n: 0, r: 0, g: 0, b: 0 };
    e.n++; e.r += data[k]; e.g += data[k + 1]; e.b += data[k + 2];
    bins.set(bin, e); total++;
  }
  const top = [...bins.values()].sort((a, b) => b.n - a.n)[0];
  return { rgb: [top.r / top.n, top.g / top.n, top.b / top.n], share: top.n / total };
}

function chromaAlpha(img, key) {
  const n = img.width * img.height, d = img.data;
  const alpha = new Float32Array(n);
  let transparent = 0;
  for (let i = 0; i < n; i++) if (d[i * 4 + 3] < 128) transparent++;
  if (transparent > n * 0.05) {
    for (let i = 0; i < n; i++) alpha[i] = d[i * 4 + 3] / 255;
    return { alpha, mode: 'alpha' };
  }
  const dist = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const dr = d[i * 4] - key[0], dg = d[i * 4 + 1] - key[1], db = d[i * 4 + 2] - key[2];
    dist[i] = Math.sqrt(dr * dr + dg * dg + db * db);
  }
  const border = [];
  const w = img.width, h = img.height;
  for (let x = 0; x < w; x += 3) { border.push(dist[x], dist[(h - 1) * w + x]); }
  for (let y = 0; y < h; y += 3) { border.push(dist[y * w], dist[y * w + w - 1]); }
  const t0 = Math.max(28, percentile(border, 0.95) * 1.6), t1 = t0 + 60;
  for (let i = 0; i < n; i++) {
    const t = clamp01((dist[i] - t0) / (t1 - t0));
    alpha[i] = t * t * (3 - 2 * t);
  }
  // refine partial pixels linearly: G = a F + (1 - a) K, F = nearby opaque object colour
  const local = extrapolate(d, i => alpha[i] > 0.98, { x0: 0, y0: 0, x1: w, y1: h }, w, 4);
  for (let i = 0; i < n; i++) {
    if (alpha[i] <= 0 || alpha[i] >= 0.98 || local.w[i] < 0.02) continue;
    const f = [local.rgb[0][i] - key[0], local.rgb[1][i] - key[1], local.rgb[2][i] - key[2]];
    const ff = f[0] * f[0] + f[1] * f[1] + f[2] * f[2];
    if (ff < 900) continue;
    const g = [d[i * 4] - key[0], d[i * 4 + 1] - key[1], d[i * 4 + 2] - key[2]];
    alpha[i] = clamp01((g[0] * f[0] + g[1] * f[1] + g[2] * f[2]) / ff);
  }
  return { alpha, mode: 'key' };
}

// Remove key-colour spill: F = (G - (1 - a) * key) / a.
function decontaminate(img, alpha, key) {
  const out = createImage(img.width, img.height);
  for (let i = 0; i < alpha.length; i++) {
    const a = alpha[i], k = i * 4;
    for (let c = 0; c < 3; c++) {
      const v = a > 0.05 ? (img.data[k + c] - (1 - a) * key[c]) / a : img.data[k + c];
      out.data[k + c] = v;
    }
    out.data[k + 3] = Math.round(a * 255);
  }
  return out;
}

// Local mean colour of selected pixels (normalised convolution) inside a region.
// Returns { rgb: [Float32Array x3] (region-sized), w: Float32Array } or null.
function localMean(data, select, region, W, radius) {
  const rw = region.x1 - region.x0, rh = region.y1 - region.y0;
  const wgt = new Float32Array(rw * rh);
  const ch = [new Float32Array(rw * rh), new Float32Array(rw * rh), new Float32Array(rw * rh)];
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const i = (y + region.y0) * W + x + region.x0, j = y * rw + x;
    if (!select(i)) continue;
    wgt[j] = 1;
    for (let c = 0; c < 3; c++) ch[c][j] = data[i * 4 + c];
  }
  const wb = blur(wgt, rw, rh, radius, 2);
  const rgb = ch.map(c => blur(c, rw, rh, radius, 2));
  for (let j = 0; j < rw * rh; j++) if (wb[j] > 1e-4) for (let c = 0; c < 3; c++) rgb[c][j] /= wb[j];
  return { rgb, w: wb, rw };
}

// Nearest-colour extrapolation: grow the colours of selected pixels outward step by step
// (8-neighbour average). Unlike a wide blur it does not mix a thin border with the fill behind it.
function extrapolate(data, select, region, W, steps) {
  const rw = region.x1 - region.x0, rh = region.y1 - region.y0, n = rw * rh;
  const rgb = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  let have = new Uint8Array(n);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const i = (y + region.y0) * W + x + region.x0, j = y * rw + x;
    if (!select(i)) continue;
    have[j] = 1;
    for (let c = 0; c < 3; c++) rgb[c][j] = data[i * 4 + c];
  }
  for (let s = 0; s < steps; s++) {
    const next = Uint8Array.from(have);
    for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
      const j = y * rw + x;
      if (have[j]) continue;
      let cnt = 0, r = 0, g = 0, b = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= rw || yy >= rh) continue;
        const q = yy * rw + xx;
        if (!have[q]) continue;
        cnt++; r += rgb[0][q]; g += rgb[1][q]; b += rgb[2][q];
      }
      if (cnt) { rgb[0][j] = r / cnt; rgb[1][j] = g / cnt; rgb[2][j] = b / cnt; next[j] = 1; }
    }
    have = next;
  }
  return { rgb, w: Float32Array.from(have), rw };
}

// Seamless correction: plate + membrane-interpolated residual (source - plate) from known pixels.
// Known pixels keep the source exactly; inside unknown areas the plate's texture is kept while its
// brightness/colour is pulled to match every point of the surrounding boundary (no seams, no switch).
function seamlessPlate(I, plate, known, W, H, smooth = 2, keepKnown = true) {
  const N = W * H;
  const w = Float32Array.from(known, v => (v > 0.5 ? 1 : 0));
  const res = [0, 1, 2].map(c => Float32Array.from({ length: N }, (_, i) => (w[i] ? I.data[i * 4 + c] - plate.data[i * 4 + c] : 0)));
  // light pre-smoothing so single noisy boundary pixels do not streak into the fill
  const wb = blur(w, W, H, smooth, 2);
  const sm = res.map(r => { const b = blur(r, W, H, smooth, 2); for (let i = 0; i < N; i++) b[i] = wb[i] > 1e-3 ? b[i] / wb[i] : 0; return b; });
  const filled = pushPull(sm, Float32Array.from(w, (v, i) => v * Math.min(1, wb[i] * 1.5)), W, H);
  const out = createImage(W, H);
  for (let i = 0; i < N; i++) {
    for (let c = 0; c < 3; c++) out.data[i * 4 + c] = w[i] && keepKnown ? I.data[i * 4 + c] : plate.data[i * 4 + c] + filled[c][i];
    out.data[i * 4 + 3] = 255;
  }
  return out;
}

// Cast shadow as a Multiply layer: transmittance T = I / U where the source is a neutral darkening
// of the clean surface underneath (shadows scale all channels alike; objects change hue).
// Follow weak darkening from strong seeds in the object's vicinity, then score each domain
// using only unoccluded pixels, before extending its shadow under the object.
function extractShadow({ I, under, alpha, front, coverFront, box, shadowBox, region, W, H, minDim, tau, filterShadowDomains, shadowFeatherPx }) {
  const pad = Math.round(minDim * 0.06);
  const r = shadowBox ? regionOf(boxMask(W, H, shadowBox), W, H) :
    { x0: Math.max(0, region.x0 - pad), y0: Math.max(0, region.y0 - pad), x1: Math.min(W, region.x1 + pad), y1: Math.min(H, region.y1 + pad) };
  if (!shadowBox && box) {
    const bb = regionOf(boxMask(W, H, box, 0.03), W, H, 0);
    if (bb) { r.x0 = Math.min(r.x0, bb.x0); r.y0 = Math.min(r.y0, bb.y0); r.x1 = Math.max(r.x1, bb.x1); r.y1 = Math.max(r.y1, bb.y1); }
  }
  if (!r) return null;
  coverFront?.(r);
  const rw = r.x1 - r.x0, rh = r.y1 - r.y0, n = rw * rh;
  const crop = (img, c) => { const o = new Float32Array(n); for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) o[y * rw + x] = img.data[((y + r.y0) * W + x + r.x0) * 4 + c]; return o; };
  const rad = Math.max(1, Math.round(minDim * 0.002));
  const obj = new Float32Array(n), blocked = new Uint8Array(n), free = new Float32Array(n);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const i = (y + r.y0) * W + x + r.x0, j = y * rw + x;
    obj[j] = alpha[i] > 0.3 ? 1 : 0;
    blocked[j] = alpha[i] > 0.02 || front[i] > 0.1 ? 1 : 0;
    free[j] = blocked[j] ? 0 : 1;
  }
  // normalised blur over free pixels only, so the object colour never leaks into the ratio
  const fb = blur(free, rw, rh, rad, 2);
  const mblur = (img, c) => { const v = crop(img, c); for (let j = 0; j < n; j++) v[j] *= free[j]; const b = blur(v, rw, rh, rad, 2); for (let j = 0; j < n; j++) b[j] = fb[j] > 1e-3 ? b[j] / fb[j] : 0; return b; };
  const Ib = [0, 1, 2].map(c => mblur(I, c));
  const Ub = [0, 1, 2].map(c => mblur(under, c));
  const seedRadius = Math.max(3, Math.round(minDim * 0.03));
  const near = shadowBox ? dilate(alpha, W, H, seedRadius) : dilate(obj, rw, rh, seedRadius);
  const sv = new Float32Array(n), evidence = new Float32Array(n);
  const T = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const strong = new Uint8Array(n), weak = new Uint8Array(n);
  for (let j = 0; j < n; j++) {
    if (blocked[j]) continue;
    const t = [0, 1, 2].map(c => (Ib[c][j] + 3) / (Ub[c][j] + 3));
    const m = (t[0] + t[1] + t[2]) / 3;
    if (m >= 0.995) continue;
    const spread = Math.max(Math.abs(t[0] - m), Math.abs(t[1] - m), Math.abs(t[2] - m));
    const dark = Math.hypot(Ub[0][j] - Ib[0][j], Ub[1][j] - Ib[1][j], Ub[2][j] - Ib[2][j]);
    const neutral = clamp01(1 - (spread - 0.03) / 0.06);
    if (neutral <= 0) continue;
    sv[j] = neutral;
    evidence[j] = dark;
    for (let c = 0; c < 3; c++) T[c][j] = Math.min(1, t[c]);
    const i = (r.y0 + Math.floor(j / rw)) * W + r.x0 + j % rw;
    if (dark > tau * 0.9 && near[shadowBox ? i : j] > (shadowBox ? 0.3 : 0.5)) strong[j] = 1;
    if (dark > tau * 0.3) weak[j] = 1;
  }
  // The short contact rim distinguishes a coherent short shadow from isolated seeds
  // scattered around the broad search rim.
  const fullContact = shadowBox && (filterShadowDomains || shadowFeatherPx) ? dilate(alpha, W, H, 2) : null;
  const contact = fullContact ? Float32Array.from({ length: n }, (_, j) =>
    fullContact[(r.y0 + Math.floor(j / rw)) * W + r.x0 + j % rw] > 0.3 ? 1 : 0) :
    filterShadowDomains || shadowFeatherPx ? dilate(obj, rw, rh, 2) : null;
  const smallArea = Math.max(16, Math.round(0.00015 * minDim ** 2));
  const keep = new Uint8Array(n), queue = new Int32Array(n);
  const domains = [];
  for (let p = 0; p < n; p++) {
    if (!strong[p] || keep[p]) continue;
    let area = 1, strongSeeds = 0, contactPixels = 0, darkening = 0, peakDarkening = 0;
    let x0 = rw, y0 = rh, x1 = 0, y1 = 0;
    keep[p] = 1;
    queue[0] = p;
    for (let head = 0; head < area; head++) {
      const j = queue[head], x = j % rw, y = (j - x) / rw;
      if (filterShadowDomains) {
        strongSeeds += strong[j];
        contactPixels += contact[j] > 0.5;
        const dark = sv[j] * (1 - (T[0][j] + T[1][j] + T[2][j]) / 3);
        darkening += dark;
        peakDarkening = Math.max(peakDarkening, dark);
        x0 = Math.min(x0, x); y0 = Math.min(y0, y);
        x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1);
      }
      for (const [dx, dy] of neighbors4) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= rw || yy >= rh) continue;
        const q = yy * rw + xx;
        if (keep[q] || !weak[q]) continue;
        keep[q] = 1;
        queue[area++] = q;
      }
    }
    if (filterShadowDomains) {
      const retained = area >= smallArea || peakDarkening >= 0.08 ||
        (contactPixels > 0 && peakDarkening >= 0.025) ||
        (strongSeeds >= 3 && contactPixels >= 2 && darkening >= 0.2);
      domains.push({ area, strongSeeds, contactPixels, darkening, peakDarkening, retained,
        bounds: [r.x0 + x0, r.y0 + y0, r.x0 + x1, r.y0 + y1] });
      if (!retained) for (let j = 0; j < area; j++) keep[queue[j]] = 2;
    }
  }
  for (let j = 0; j < n; j++) if (keep[j] === 2) keep[j] = 0;
  const feather = shadowFeatherPx ? growShadowTail(keep, evidence, I, under, r, tau, shadowFeatherPx) : null;
  let pixels = 0, touchesEdge = false;
  const image = createImage(W, H);
  const sel = new Uint8Array(W * H);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const j = y * rw + x;
    if (!keep[j] && !feather?.[j]) continue;
    const gx = x + r.x0, gy = y + r.y0, i = gy * W + gx, k = i * 4;
    let weight = 1;
    if (feather && (!keep[j] || contact[j] <= 0.5)) {
      const t = clamp01((evidence[j] / tau - 0.15) / 0.30);
      weight = t * t * (3 - 2 * t) * (1 - feather[j] / (shadowFeatherPx + 1));
    }
    for (let c = 0; c < 3; c++) image.data[k + c] = 255 * (1 - weight * sv[j] * (1 - T[c][j]));
    if (feather && image.data[k] === 255 && image.data[k + 1] === 255 && image.data[k + 2] === 255) continue;
    image.data[k + 3] = 255;
    sel[i] = 1; pixels++;
    if (gx <= 1 || gy <= 1 || gx >= W - 2 || gy >= H - 2) touchesEdge = true;
  }
  if (!pixels || (!filterShadowDomains && pixels < minDim * 2)) return null;
  // continue the shadow a few pixels under the object edge so contact shadows stay closed
  const ext = extrapolate(image.data, i => sel[i] === 1, r, W, Math.max(3, Math.round(minDim * 0.004)));
  for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) {
    const i = y * W + x, j = (y - r.y0) * rw + (x - r.x0);
    if (sel[i] || !ext.w[j] || alpha[i] <= 0.001 || (coverFront && front[i] > 0.1)) continue;
    for (let c = 0; c < 3; c++) image.data[i * 4 + c] = ext.rgb[c][j];
    image.data[i * 4 + 3] = 255;
  }
  return { image, region: r, pixels, touchesEdge, domains: filterShadowDomains ? domains : undefined };
}

function growShadowTail(keep, evidence, I, under, r, tau, radius) {
  const w = r.x1 - r.x0, h = r.y1 - r.y0;
  const distance = new Uint8Array(w * h);
  for (let step = 1; step <= radius; step++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const j = y * w + x;
    if (keep[j] || distance[j] || evidence[j] <= tau * 0.15 || evidence[j] > tau * 0.3) continue;
    const k = ((y + r.y0) * I.width + x + r.x0) * 4;
    const rawDrop = under.data[k] + under.data[k + 1] + under.data[k + 2] - I.data[k] - I.data[k + 1] - I.data[k + 2];
    if (rawDrop < Math.max(2, tau * 0.14)) continue;
    for (const [dx, dy] of neighbors4) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const q = yy * w + xx;
      if (step === 1 ? keep[q] : distance[q] === step - 1) { distance[j] = step; break; }
    }
  }
  return distance;
}

// Least-squares per-channel gain/offset mapping `from` onto `to` over selected pixels.
function colorFit(from, to, select, region, W) {
  const fit = [];
  for (let c = 0; c < 3; c++) {
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let y = region.y0; y < region.y1; y++) for (let x = region.x0; x < region.x1; x++) {
      const i = y * W + x;
      if (!select(i)) continue;
      const a = from[i * 4 + c], b = to[i * 4 + c];
      n++; sx += a; sy += b; sxx += a * a; sxy += a * b;
    }
    if (n < 50) { fit.push([1, 0]); continue; }
    const varx = sxx - sx * sx / n;
    let gain = varx > n * 4 ? (sxy - sx * sy / n) / varx : 1;
    gain = Math.max(0.8, Math.min(1.25, gain));
    fit.push([gain, (sy - gain * sx) / n]);
  }
  return fit;
}

export async function buildLayers(work, {
  log = console.log, generatedColorMinAlpha = 0.15, filterShadowDomains = true, shadowFeatherPx = 2
} = {}) {
  const plan = readPlan(work);
  const I = readImage(join(work, 'source.png'));
  const W = I.width, H = I.height, N = W * H, minDim = Math.min(W, H);
  const elements = plan.elements.map((e, i) => ({ ...e, order: i }));
  const usesSplitBoxes = elements.some(e => e.objectBox || e.shadowBox);
  const debugDir = join(work, 'debug');
  mkdirSync(debugDir, { recursive: true });
  const qa = { warnings: [], elements: [] };
  const warn = msg => { qa.warnings.push(msg); log('⚠ ' + msg); };

  // ---------- 1. background plate ----------
  const zone = new Float32Array(N);
  const addZone = m => { for (let i = 0; i < N; i++) if (m[i] > zone[i]) zone[i] = m[i]; };
  for (const e of elements) {
    if (e.polygon) addZone(dilate(polygonMask(W, H, e.polygon), W, H, minDim * 0.02));
    if (!e.polygon || e.objectBox || e.shadowBox) addZone(boxMask(W, H, objectBox(e), 0.02));
    if (e.shadowBox) addZone(boxMask(W, H, e.shadowBox, 0.02));
    else if (e.objectBox && e.box) addZone(boxMask(W, H, e.box, 0.02));
  }
  const bgPath = join(work, 'gen', 'background.png');
  if (!existsSync(bgPath)) throw new Error('缺少 gen/background.png（去掉所有前景物件和文字后的干净背景）。');
  const genB = readImage(bgPath);
  let bgMask = Float32Array.from(zone, v => 1 - v);
  let bgCount = bgMask.reduce((s, v) => s + (v > 0.5), 0);
  if (bgCount < N * 0.08) { warn('前景几乎铺满画面，背景对齐只能用整幅画面估计。'); bgMask = new Float32Array(N).fill(1); bgCount = N; }
  const regB = register(I, genB, { mask: bgMask, mode: 'canvas' });
  log(`背景对齐：score=${regB.score.toFixed(3)} ${JSON.stringify(describeTransform(regB.transform, W, H, genB.width, genB.height))}`);
  if (regB.score < 0.5) warn(`背景生成图和原图对不齐（score ${regB.score.toFixed(2)}），可能构图被改动，建议重新生成背景。`);
  const Bw = warp(genB, regB.transform, W, H);
  // colour-correct the plate from the visible background (outside all planned boxes)
  // keepKnown=false: Bc stays a (corrected) plate everywhere so D measures plate-vs-source noise
  const Bc = seamlessPlate(I, Bw, bgMask, W, H, Math.max(3, Math.round(minDim * 0.01)), false);
  const D = new Float32Array(N);
  const bgD = [];
  for (let i = 0; i < N; i++) {
    const k = i * 4;
    D[i] = Math.hypot(I.data[k] - Bc.data[k], I.data[k + 1] - Bc.data[k + 1], I.data[k + 2] - Bc.data[k + 2]);
    if (bgMask[i] > 0.5 && (i % 7 === 0)) bgD.push(D[i]);
  }
  const tau = Math.max(14, Math.min(60, percentile(bgD, 0.95) * 1.5 + 8));
  log(`背景残差阈值 τ=${tau.toFixed(1)}`);
  writePng(join(debugDir, 'background-registered.png'), Bc);

  // ---------- 2. pass 1: coarse (amodal) masks ----------
  const coarse = [];
  for (const e of elements) {
    const info = { id: e.id, name: e.name, kind: e.kind };
    qa.elements.push(info);
    if (e.kind === 'text') { coarse.push(null); continue; }
    const box = objectBox(e);
    const genPath = join(work, e.gen || join('gen', e.id + '.png'));
    if (existsSync(genPath)) {
      const G = readImage(genPath);
      const key = parseHex(e.keyColor) || detectKey(G).rgb;
      const keyInfo = detectKey(G);
      const { alpha: aG, mode } = chromaAlpha(G, key);
      if (mode === 'key' && keyInfo.share < 0.45) warn(`「${e.name}」的生成图背景不是纯色（主色只占边框 ${(keyInfo.share * 100).toFixed(0)}%），抠出的轮廓可能不准。`);
      const F = mode === 'key' ? decontaminate(G, aG, key) : G;
      if (mode === 'key') for (let i = 0; i < aG.length; i++) F.data[i * 4 + 3] = Math.round(aG[i] * 255);
      const gb = bounds(aG, G.width, G.height, 0.5);
      if (!gb) throw new Error(`「${e.name}」的生成图里没有找到物件（背景色可能和物件太接近，换一个 keyColor 重生成）。`);
      const guesses = [regB.transform];
      if (box) {
        // map the generated object's bbox onto the planned box (plan box is the visible extent)
        const kx = (gb.right - gb.left) / (box[2] * W), ky = (gb.bottom - gb.top) / (box[3] * H);
        guesses.push({ kx, ky, ox: gb.left - kx * box[0] * W, oy: gb.top - ky * box[1] * H });
        const k = Math.sqrt(kx * ky);
        guesses.push({ kx: k, ky: k, ox: (gb.left + gb.right) / 2 - k * (box[0] + box[2] / 2) * W, oy: (gb.top + gb.bottom) / 2 - k * (box[1] + box[3] / 2) * H });
      }
      // where the source differs from the clean plate = foreground likelihood
      const P = Float32Array.from(D, d => clamp01((d - tau * 0.5) / tau));
      const searchZone = boxMask(W, H, box, 0.05);
      const reg = registerMask(P, W, H, aG, G.width, G.height, { region: searchZone, guesses, source: I, gen: F });
      info.registration = { score: +reg.score.toFixed(3), ...describeTransform(reg.transform, W, H, G.width, G.height) };
      log(`「${e.name}」对齐：score=${reg.score.toFixed(3)}`);
      if (reg.score < 0.6) warn(`「${e.name}」生成图与原图对不齐（score ${reg.score.toFixed(2)}），物件可能被改形或移位，建议重生成。`);
      const A = warpMask(aG, G.width, G.height, reg.transform, W, H);
      const Fw = warp(F, reg.transform, W, H);
      coarse.push({ A, F: Fw, generated: true });
      writePng(join(debugDir, `${e.order}-${safeName(e.id)}-generated.png`), Fw);
    } else {
      // no generation: take visible pixels only (flat shapes, simple badges)
      const shape = e.polygon ? polygonMask(W, H, e.polygon) : boxMask(W, H, box, 0.004);
      const A = new Float32Array(N);
      for (let i = 0; i < N; i++) if (shape[i] > 0.5) A[i] = clamp01((D[i] - tau * 0.5) / tau);
      coarse.push({ A, F: I, generated: false });
      info.extractedOnly = true;
      warn(`「${e.name}」没有生成图，只提取可见像素；被遮挡部分不会补全。`);
    }
  }

  for (const [j, e] of elements.entries()) {
    if (e.kind !== 'text') continue;
    const z = boxMask(W, H, e.box, 0.004), A = new Float32Array(N);
    for (let i = 0; i < N; i++) if (z[i] > 0.5 && D[i] > tau) A[i] = 1;
    coarse[j] = { A, text: true };
  }

  // ---------- 3. pass 2: precise layers back-to-front ----------
  const under = createImage(W, H);
  under.data.set(Bc.data);
  const layers = []; // back-to-front
  const faces = elements.some(e => e.kind === 'text') ? fontIndex() : [];
  const allAlpha = new Float32Array(N);
  const shadows = new Map();
  const shadowMask = new Float32Array(N);
  for (const [idx, e] of elements.entries()) {
    const info = qa.elements[idx];
    // region this element can touch
    let region;
    if (e.kind !== 'text') {
      const hard0 = Float32Array.from(coarse[idx].A, v => (v > 0.5 ? 1 : 0));
      region = regionOf(dilate(hard0, W, H, Math.max(2, Math.round(minDim * 0.004))), W, H, 2);
      if (!region) { warn(`「${e.name}」为空，已跳过。`); continue; }
    } else {
      // small margin only (never more than a quarter of the line height) so neighbouring lines stay out
      const pad = Math.min(0.012, 0.25 * e.box[3] * H / minDim);
      region = regionOf(boxMask(W, H, e.box, pad), W, H, 0);
    }
    // front coverage inside the region: union of coarse masks of later elements
    const front = new Float32Array(N);
    const coverFront = r => {
      for (let j = idx + 1; j < elements.length; j++) {
        const A = coarse[j].A;
        for (let y = r.y0; y < r.y1; y++) for (let x = r.x0, i = y * W + x; x < r.x1; x++, i++) if (A[i] > front[i]) front[i] = A[i];
      }
    };
    coverFront(region);
    const layer = createImage(W, H);
    const alpha = new Float32Array(N);
    if (e.kind !== 'text') {
      const { A, F, generated } = coarse[idx];
      const r = Math.max(2, Math.round(minDim * 0.004));
      const hard = Float32Array.from(A, v => (v > 0.5 ? 1 : 0));
      const outer = dilate(hard, W, H, r), inner = erode(hard, W, H, r);
      // colour-match generated pixels to the source on visible interior
      const fit = generated ? colorFit(F.data, I.data, i => inner[i] > 0.5 && front[i] < 0.1, region, W) : [[1, 0], [1, 0], [1, 0]];
      // real colours just inside / outside the edge give unbiased matting endpoints
      const lr = Math.max(3, r + 2);
      const inLocal = extrapolate(I.data, i => inner[i] > 0.5 && front[i] < 0.1, region, W, 2 * lr);
      const outLocal = extrapolate(I.data, i => outer[i] < 0.5 && front[i] < 0.1 && A[i] < 0.02, region, W, 2 * lr);
      const rw = region.x1 - region.x0;
      const edgeFit = generated && generatedColorMinAlpha !== null ? createImage(W, H) : null;
      let rejectedGeneratedColors = 0;
      let visible = 0, hidden = 0;
      for (let y = region.y0; y < region.y1; y++) for (let x = region.x0; x < region.x1; x++) {
        const i = y * W + x, k = i * 4;
        if (outer[i] < 0.5 && A[i] < 0.02) continue;
        const Fr = [0, 1, 2].map(c => fit[c][0] * F.data[k + c] + fit[c][1]);
        const generatedColorValid = !edgeFit || (F.data[k + 3] > 0 && A[i] >= generatedColorMinAlpha);
        const j = (y - region.y0) * rw + (x - region.x0);
        let a;
        if (front[i] > 0.1) { a = A[i]; hidden++; } // hidden in the source: generated (amodal) content
        else if (inner[i] > 0.5) a = 1;
        else {
          // known-background matting: I = a F + (1 - a) U
          const Ue = outLocal.w[j] > 0.02 ? [outLocal.rgb[0][j], outLocal.rgb[1][j], outLocal.rgb[2][j]] : [under.data[k], under.data[k + 1], under.data[k + 2]];
          // candidate object colours: extrapolated from the visible interior, and the registered
          // generated pixel (handles thin borders/strokes where the interior colour differs)
          const cands = [];
          if (generatedColorValid) cands.push({ color: Fr, local: false });
          else rejectedGeneratedColors++;
          if (inLocal.w[j] > 0.02) cands.push({ color: [inLocal.rgb[0][j], inLocal.rgb[1][j], inLocal.rgb[2][j]], local: true });
          const di = [I.data[k] - Ue[0], I.data[k + 1] - Ue[1], I.data[k + 2] - Ue[2]];
          let best = null;
          for (const { color: Fe, local } of cands) {
            const du = [Fe[0] - Ue[0], Fe[1] - Ue[1], Fe[2] - Ue[2]];
            const dd = du[0] * du[0] + du[1] * du[1] + du[2] * du[2];
            if (dd <= 900) continue;
            const al = clamp01((di[0] * du[0] + di[1] * du[1] + di[2] * du[2]) / dd);
            const res = Math.hypot(di[0] - al * du[0], di[1] - al * du[1], di[2] - al * du[2]);
            if (!best || res < best.res) best = { al, res, dd, local };
          }
          if (best) {
            const floor = Math.min(0.3, Math.max(0.06, tau * 0.6 / Math.sqrt(best.dd)));
            a = best.al <= floor ? 0 : best.al; // background noise, not object
            if (edgeFit) {
              edgeFit.data[k + (best.local ? 1 : 0)] = 255;
              edgeFit.data[k + 2] = best.res / Math.sqrt(3);
              edgeFit.data[k + 3] = 255;
            }
          } else a = A[i];
          if (outer[i] < 0.5) a = Math.min(a, A[i]);
        }
        if (a <= 0.004) continue;
        if (front[i] <= 0.1) visible++;
        alpha[i] = a;
        for (let c = 0; c < 3; c++) {
          let v;
          if (front[i] <= 0.1 && a >= 0.15) {
            const u = outLocal.w[j] > 0.02 && inner[i] < 0.5 ? outLocal.rgb[c][j] : under.data[k + c];
            v = (I.data[k + c] - (1 - a) * u) / a; // un-blend source colour
          }
          else if (front[i] <= 0.1) {
            v = inLocal.w[j] > 0.02 ? inLocal.rgb[c][j] : generatedColorValid ? Fr[c] : I.data[k + c];
          } else v = !generatedColorValid && inLocal.w[j] > 0.02 ? inLocal.rgb[c][j] : Fr[c];
          layer.data[k + c] = v;
        }
        layer.data[k + 3] = Math.round(a * 255);
      }
      if (edgeFit) {
        const file = `debug/${e.order}-${safeName(e.id)}-edge-fit.png`;
        writePng(join(work, file), edgeFit);
        info.edgeFit = { file, rejectedGeneratedColors, generatedColorMinAlpha };
      }
      // grow: source pixels that clearly belong to the object but fall just outside the generated
      // silhouette (the model drew the object slightly smaller). Neutral darkening is left to the shadow.
      {
        const steps = Math.max(2, Math.round(minDim * 0.03));
        const g = { x0: Math.max(0, region.x0 - steps), y0: Math.max(0, region.y0 - steps), x1: Math.min(W, region.x1 + steps), y1: Math.min(H, region.y1 + steps) };
        const zoneBox = boxMask(W, H, objectBox(e), 0.01);
        const dist = new Int16Array(N).fill(-1);
        const queue = [];
        for (let y = g.y0; y < g.y1; y++) for (let x = g.x0; x < g.x1; x++) { const i = y * W + x; if (alpha[i] > 0.5) { dist[i] = 0; queue.push(i); } }
        let grown = 0;
        for (let qh = 0; qh < queue.length; qh++) {
          const p = queue[qh], px = p % W, py = (p - px) / W;
          if (dist[p] >= steps) continue;
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const x = px + dx, y = py + dy;
            if (x < g.x0 || y < g.y0 || x >= g.x1 || y >= g.y1) continue;
            const q = y * W + x;
            if (dist[q] >= 0 || alpha[q] >= 0.05 || front[q] > 0.1 || zoneBox[q] < 0.5) continue;
            const k = q * 4;
            const du = Math.hypot(I.data[k] - under.data[k], I.data[k + 1] - under.data[k + 1], I.data[k + 2] - under.data[k + 2]);
            if (du < tau * 1.2) continue;
            const t = [0, 1, 2].map(c => (I.data[k + c] + 3) / (under.data[k + c] + 3));
            const m = (t[0] + t[1] + t[2]) / 3, spread = Math.max(...t.map(v => Math.abs(v - m)));
            if (m < 1 && spread < 0.06) continue; // looks like a shadow, not object material
            dist[q] = dist[p] + 1; queue.push(q);
            const a = clamp01((du - tau * 0.5) / tau);
            alpha[q] = a;
            for (let c = 0; c < 3; c++) layer.data[k + c] = a >= 0.15 ? (I.data[k + c] - (1 - a) * under.data[k + c]) / a : I.data[k + c];
            layer.data[k + 3] = Math.round(a * 255);
            grown++;
          }
        }
        if (grown) {
          info.grownPixels = grown;
          if (grown > visible * 0.02) warn(`「${e.name}」的生成图比原图里的物件小（从原图补回 ${grown} 像素），轮廓以原图为准；被遮挡处若也偏小，建议重生成。`);
          // the element region must cover grown pixels for later compositing
          region = { x0: Math.min(region.x0, g.x0), y0: Math.min(region.y0, g.y0), x1: Math.max(region.x1, g.x1), y1: Math.max(region.y1, g.y1) };
        }
      }
      info.visiblePixels = visible; info.generatedFillPixels = hidden;
      info.generatedFillShare = +(hidden / Math.max(1, visible + hidden)).toFixed(3);
      if (e.shadow !== 'drop') {
        const sh = extractShadow({ I, under, alpha, front, coverFront: usesSplitBoxes ? coverFront : undefined,
          box: e.box ?? objectBox(e), shadowBox: e.shadowBox, region, W, H, minDim, tau, filterShadowDomains, shadowFeatherPx });
        if (sh) {
          shadows.set(idx, sh);
          info.shadow = { pixels: sh.pixels, touchesEdge: sh.touchesEdge, domains: sh.domains };
          if (sh.touchesEdge) warn(`「${e.name}」的投影延伸到画布边缘，原图外的部分无法恢复，移动物件后投影边缘会被截断。`);
        }
      }
    } else {
      // ---- text ----
      // estimate ink colour: strongest residual pixels against what lies underneath
      const res = [];
      for (let y = region.y0; y < region.y1; y++) for (let x = region.x0; x < region.x1; x++) {
        const i = y * W + x, k = i * 4;
        const d = Math.hypot(I.data[k] - under.data[k], I.data[k + 1] - under.data[k + 1], I.data[k + 2] - under.data[k + 2]);
        if (d > tau) res.push([d, I.data[k], I.data[k + 1], I.data[k + 2]]);
      }
      res.sort((a, b) => b[0] - a[0]);
      const top = res.slice(0, Math.max(1, Math.floor(res.length * 0.3)));
      const med = c => percentile(top.map(t => t[c + 1]), 0.5);
      const measured = top.length ? [med(0), med(1), med(2)] : [0, 0, 0];
      const C = parseHex(e.color) && res.length < 20 ? parseHex(e.color) : measured;
      // pixels inside another text element's box belong to that line
      const otherText = new Uint8Array(N);
      for (const o of elements) if (o !== e && o.kind === 'text') { const m = boxMask(W, H, o.box, 0); for (let y = region.y0; y < region.y1; y++) for (let x = region.x0; x < region.x1; x++) if (m[y * W + x] > 0.5) otherText[y * W + x] = 1; }
      info.color = toHex(C);
      for (let y = region.y0; y < region.y1; y++) for (let x = region.x0; x < region.x1; x++) {
        const i = y * W + x, k = i * 4;
        const du = [C[0] - under.data[k], C[1] - under.data[k + 1], C[2] - under.data[k + 2]];
        const dd = du[0] * du[0] + du[1] * du[1] + du[2] * du[2];
        const di = [I.data[k] - under.data[k], I.data[k + 1] - under.data[k + 1], I.data[k + 2] - under.data[k + 2]];
        if (otherText[i] || Math.hypot(di[0], di[1], di[2]) < tau * 0.5 || dd < 400) continue;
        let a = clamp01((di[0] * du[0] + di[1] * du[1] + di[2] * du[2]) / dd);
        if (a < 0.06) continue;
        alpha[i] = a;
        for (let c = 0; c < 3; c++) layer.data[k + c] = a >= 0.25 ? (I.data[k + c] - (1 - a) * under.data[k + c]) / a : C[c];
        layer.data[k + 3] = Math.round(a * 255);
      }
      const ink = bounds(alpha, W, H, 0.4);
      if (!ink) { warn(`文字「${e.text ?? e.name}」没有提取到笔画，检查 box 或 color。`); }
      else if (e.text && e.editable !== false) {
        const m = matchFont({ faces, alpha, width: W, ink, text: e.text, hint: e.fontFamily, style: e.fontStyle });
        if (m) {
          e.match = m;
          info.font = { postscriptName: m.postscriptName, family: m.family, subfamily: m.subfamily, size: m.size, tracking: m.tracking, score: m.score, alternatives: m.alternatives };
          log(`文字「${m.text}」→ ${m.postscriptName} ${m.size}px tracking ${m.tracking} (匹配 ${m.score})`);
          if (m.score < 0.6) warn(`文字「${m.text}」字体匹配度低（${m.score}），可能是特殊字体/描边/变形字，编辑时字形会变。可在 plan 里改 fontFamily 或设 "editable": false 保留为像素层。`);
          const rendered = renderLine({ file: m.file, index: m.faceIndex }, m.text, m.size, m.tracking, ink.left, ink.top, W, H).alpha;
          writePng(join(debugDir, `${e.order}-${safeName(e.id)}-font-render.png`), maskToImage(rendered, W, H, C));
        } else warn(`文字「${e.text}」找不到包含全部字符的字体，保留为像素层。`);
        e.ink = ink;
      }
    }
    // composite into "under" for the next elements (shadow first: it lies beneath the object)
    const sh = shadows.get(idx);
    if (sh) {
      const r2 = sh.region;
      for (let y = r2.y0; y < r2.y1; y++) for (let x = r2.x0; x < r2.x1; x++) {
        const i = y * W + x, k = i * 4;
        if (!sh.image.data[k + 3]) continue;
        for (let c = 0; c < 3; c++) under.data[k + c] *= sh.image.data[k + c] / 255;
        if (Math.min(sh.image.data[k], sh.image.data[k + 1], sh.image.data[k + 2]) < 252) shadowMask[i] = 1;
      }
      layers.push({ element: e, image: sh.image, alpha: null, shadow: true });
    }
    for (let y = region.y0; y < region.y1; y++) for (let x = region.x0; x < region.x1; x++) {
      const i = y * W + x, a = alpha[i]; if (a <= 0) continue;
      const k = i * 4;
      for (let c = 0; c < 3; c++) under.data[k + c] = layer.data[k + c] * a + under.data[k + c] * (1 - a);
      if (a > allAlpha[i]) allAlpha[i] = a;
    }
    layers.push({ element: e, image: layer, alpha });
  }

  // ---------- 4. final background: source outside holes, generated plate inside ----------
  const holeSeed = new Float32Array(N);
  for (let i = 0; i < N; i++) holeSeed[i] = (allAlpha[i] > 0.02 || shadowMask[i] > 0 || (D[i] > tau && zone[i] > 0.5)) ? 1 : 0;
  const hr = Math.max(2, Math.round(minDim * 0.003));
  const hole = dilate(erode(dilate(holeSeed, W, H, 2), W, H, 2), W, H, hr);
  const shadowMargin = dilate(shadowMask, W, H, Math.max(3, Math.round(minDim * 0.012)));
  for (let i = 0; i < N; i++) if (shadowMargin[i] > hole[i]) hole[i] = shadowMargin[i];
  const background = seamlessPlate(I, Bw, Float32Array.from(hole, v => 1 - v), W, H, 2);
  writePng(join(debugDir, 'background-hole.png'), maskToImage(hole, W, H));
  // ghost check: inside each object's interior, the plate should differ from the source
  for (const [idx, L] of layers.entries()) {
    if (L.element.kind === 'text' || L.shadow) continue;
    let n = 0, same = 0;
    for (let i = 0; i < N; i += 3) if (L.alpha[i] > 0.95) { n++; if (D[i] < tau * 0.6) same++; }
    const share = n ? same / n : 0;
    qa.elements[L.element.order].plateStillContainsShare = +share.toFixed(3);
    if (share > 0.35) warn(`背景生成图在「${L.element.name}」位置和原图几乎一样（${(share * 100).toFixed(0)}%），可能没把它去掉；移动这个物件后会看到重影。请重生成背景。`);
  }

  // ---------- 5. outputs ----------
  const layerDir = join(work, 'layers');
  mkdirSync(layerDir, { recursive: true });
  const manifestLayers = [];
  const topFirst = [...layers].reverse();
  for (const [n, L] of topFirst.entries()) {
    const e = L.element;
    const file = `layers/${String(topFirst.length - n).padStart(2, '0')}-${safeName(e.id)}${L.shadow ? '-shadow' : ''}.png`;
    writePng(join(work, file), L.image);
    const objectGroup = e.kind === 'text' ? '文字' : (shadows.has(e.order) ? '物件/' + (e.name || e.id) : '物件');
    const entry = L.shadow
      ? { name: (e.name || e.id) + ' 投影', id: e.id + '-shadow', kind: 'shadow', blend: 'multiply', file, group: objectGroup, follows: e.id }
      : { name: e.name || e.id, id: e.id, kind: e.kind, file, group: objectGroup };
    if (!L.shadow && e.kind === 'text' && e.match) {
      entry.text = { text: e.match.text, font: e.match.postscriptName, family: e.match.family, size: e.match.size, tracking: e.match.tracking,
        x: e.match.originX, y: e.match.baselineY, color: qa.elements[e.order].color, score: e.match.score };
    }
    manifestLayers.push(entry);
  }
  writePng(join(layerDir, '00-background.png'), background);
  manifestLayers.push({ name: '背景', id: 'background', kind: 'background', file: 'layers/00-background.png' });

  const loaded = manifestLayers.map(l => Object.assign(readImage(join(work, l.file)), { blend: l.blend }));
  const preview = composite(loaded, W, H);
  writePng(join(work, 'preview.png'), preview);
  qa.movement = writeMovementQa(debugDir, manifestLayers, loaded, W, H);
  const { diff, local, recomposite } = measureRecomposite(I, preview, plan.qaRegions);
  writePng(join(work, 'diff.png'), diff);
  qa.recomposite = recomposite;
  qa.local = local;
  if (qa.recomposite.psnr < 32) warn(`图层叠回去和原图差异偏大（PSNR ${qa.recomposite.psnr} dB），看 diff.png 找问题区域。`);
  qa.tau = +tau.toFixed(1);
  qa.background = { registration: { score: +regB.score.toFixed(3), ...describeTransform(regB.transform, W, H, genB.width, genB.height) } };
  const manifest = { width: W, height: H, source: 'source.png', layers: manifestLayers, qa };
  writeFileSync(join(work, 'manifest.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(work, 'qa.json'), JSON.stringify(qa, null, 2));
  return manifest;
}

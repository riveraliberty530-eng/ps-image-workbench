// Raster helpers: decode/encode, resampling, masks and blurs.
// Images are { width, height, data: Uint8ClampedArray RGBA (straight alpha) }.
// Masks/alpha are Float32Array in [0, 1], length width * height.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import pngjs from 'pngjs';
import jpeg from 'jpeg-js';

const { PNG } = pngjs;

export function createImage(width, height, fill = [0, 0, 0, 0]) {
  const data = new Uint8ClampedArray(width * height * 4);
  if (fill.some(Boolean)) for (let i = 0; i < data.length; i += 4) data.set(fill, i);
  return { width, height, data };
}

export function readImage(path) {
  const bytes = readFileSync(path);
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    const png = PNG.sync.read(bytes);
    return { width: png.width, height: png.height, data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length) };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 2048 });
    return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.data.length) };
  }
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') {
    throw new Error(`${path} 是 WebP。请先转成 PNG（例如用 Photoshop 另存，或让生图工具输出 png）。`);
  }
  throw new Error(`${path} 不是 PNG 或 JPEG。`);
}

export function writePng(path, image) {
  mkdirSync(dirname(path), { recursive: true });
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.length);
  writeFileSync(path, PNG.sync.write(png, { colorType: 6 }));
}

export function maskToImage(mask, width, height, rgb = [255, 255, 255]) {
  const out = createImage(width, height);
  for (let i = 0; i < width * height; i++) {
    out.data[i * 4] = rgb[0]; out.data[i * 4 + 1] = rgb[1]; out.data[i * 4 + 2] = rgb[2];
    out.data[i * 4 + 3] = Math.round(Math.max(0, Math.min(1, mask[i])) * 255);
  }
  return out;
}

export function alphaOf(image) {
  const a = new Float32Array(image.width * image.height);
  for (let i = 0; i < a.length; i++) a[i] = image.data[i * 4 + 3] / 255;
  return a;
}

// Separable resampling with a triangle kernel widened on downscale (antialiased bilinear).
export function resize(image, width, height) {
  if (image.width === width && image.height === height) return { width, height, data: new Uint8ClampedArray(image.data) };
  const tmp = new Float32Array(width * image.height * 4);
  resample1d(image.data, image.width, image.height, tmp, width, true);
  const out = new Float32Array(width * height * 4);
  resample1d(tmp, width, image.height, out, height, false);
  return { width, height, data: Uint8ClampedArray.from(out, v => Math.round(v)) };
}

function resample1d(src, sw, sh, dst, size, horizontal) {
  const srcLen = horizontal ? sw : sh;
  const lines = horizontal ? sh : sw;
  const scale = size / srcLen;
  const support = scale < 1 ? 1 / scale : 1;
  const outW = horizontal ? size : sw;
  for (let o = 0; o < size; o++) {
    const center = (o + 0.5) / scale - 0.5;
    const lo = Math.max(0, Math.floor(center - support)), hi = Math.min(srcLen - 1, Math.ceil(center + support));
    const weights = [];
    let total = 0;
    for (let s = lo; s <= hi; s++) {
      const w = Math.max(0, 1 - Math.abs(s - center) / support);
      weights.push(w); total += w;
    }
    if (total === 0) { weights.fill(0); weights[Math.min(weights.length - 1, Math.max(0, Math.round(center) - lo))] = 1; total = 1; }
    for (let line = 0; line < lines; line++) {
      // premultiplied accumulation so transparent pixels do not bleed colour
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = 0; k < weights.length; k++) {
        const s = lo + k;
        const idx = horizontal ? (line * sw + s) * 4 : (s * sw + line) * 4;
        const w = weights[k] / total, al = src[idx + 3];
        r += src[idx] * al * w; g += src[idx + 1] * al * w; b += src[idx + 2] * al * w; a += al * w;
      }
      const di = horizontal ? (line * outW + o) * 4 : (o * outW + line) * 4;
      if (a > 1e-6) { dst[di] = r / a; dst[di + 1] = g / a; dst[di + 2] = b / a; }
      dst[di + 3] = a;
    }
  }
}

export function resizeMask(mask, sw, sh, width, height) {
  const img = maskToImage(mask, sw, sh);
  // encode mask in the RGB channels so that premultiplication does not affect it
  for (let i = 0; i < sw * sh; i++) { const v = Math.round(mask[i] * 255); img.data[i * 4] = v; img.data[i * 4 + 3] = 255; }
  const out = resize(img, width, height);
  const m = new Float32Array(width * height);
  for (let i = 0; i < m.length; i++) m[i] = out.data[i * 4] / 255;
  return m;
}

// Bilinear sample of RGBA at (x, y) in pixel-centre coordinates; returns premultiplied-safe straight colour.
export function sampleBilinear(image, x, y, out) {
  const { width, height, data } = image;
  const fx = x - 0.5, fy = y - 0.5;
  let x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  let r = 0, g = 0, b = 0, a = 0;
  for (let j = 0; j < 2; j++) {
    const yy = Math.min(height - 1, Math.max(0, y0 + j));
    const wy = j ? ty : 1 - ty;
    for (let i = 0; i < 2; i++) {
      const xx = Math.min(width - 1, Math.max(0, x0 + i));
      const w = wy * (i ? tx : 1 - tx);
      const k = (yy * width + xx) * 4, al = data[k + 3] * w;
      r += data[k] * al; g += data[k + 1] * al; b += data[k + 2] * al; a += al;
    }
  }
  if (a > 1e-6) { out[0] = r / a; out[1] = g / a; out[2] = b / a; } else { out[0] = out[1] = out[2] = 0; }
  out[3] = a;
  const inside = x >= -0.5 && y >= -0.5 && x <= width + 0.5 && y <= height + 0.5;
  if (!inside) out[3] = 0;
  return out;
}

// Warp `gen` into a canvas of width x height. Transform maps canvas -> gen: g = k * c + o.
export function warp(gen, t, width, height) {
  const out = createImage(width, height);
  const px = new Float32Array(4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      sampleBilinear(gen, (x + 0.5) * t.kx + t.ox, (y + 0.5) * t.ky + t.oy, px);
      const k = (y * width + x) * 4;
      out.data[k] = px[0]; out.data[k + 1] = px[1]; out.data[k + 2] = px[2]; out.data[k + 3] = px[3];
    }
  }
  return out;
}

export function warpMask(mask, gw, gh, t, width, height) {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const gy = (y + 0.5) * t.ky + t.oy - 0.5;
    const y0 = Math.floor(gy), ty = gy - y0;
    for (let x = 0; x < width; x++) {
      const gx = (x + 0.5) * t.kx + t.ox - 0.5;
      const x0 = Math.floor(gx), tx = gx - x0;
      if (gx < -1 || gy < -1 || gx > gw || gy > gh) continue;
      let v = 0;
      for (let j = 0; j < 2; j++) {
        const yy = Math.min(gh - 1, Math.max(0, y0 + j));
        for (let i = 0; i < 2; i++) {
          const xx = Math.min(gw - 1, Math.max(0, x0 + i));
          v += mask[yy * gw + xx] * (j ? ty : 1 - ty) * (i ? tx : 1 - tx);
        }
      }
      out[y * width + x] = v;
    }
  }
  return out;
}

// Box blur of a float field (separable, repeated `passes` times ~ gaussian).
export function blur(field, width, height, radius, passes = 3) {
  let a = Float32Array.from(field);
  if (radius < 1) return a;
  const r = Math.round(radius);
  let b = new Float32Array(a.length);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < height; y++) {
      let sum = 0; const row = y * width;
      for (let x = -r; x <= r; x++) sum += a[row + Math.min(width - 1, Math.max(0, x))];
      for (let x = 0; x < width; x++) {
        b[row + x] = sum / (2 * r + 1);
        sum += a[row + Math.min(width - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let y = -r; y <= r; y++) sum += b[Math.min(height - 1, Math.max(0, y)) * width + x];
      for (let y = 0; y < height; y++) {
        a[y * width + x] = sum / (2 * r + 1);
        sum += b[Math.min(height - 1, y + r + 1) * width + x] - b[Math.max(0, y - r) * width + x];
      }
    }
  }
  return a;
}

// Binary morphology on thresholded masks using a square structuring element (fast separable).
function morph(mask, width, height, radius, dilate) {
  const r = Math.round(radius);
  const src = Uint8Array.from(mask, v => (v > 0.5 ? 1 : 0));
  if (r < 1) return Float32Array.from(src);
  const tmp = new Uint8Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let count = 0;
    for (let x = -r; x <= r; x++) count += (x >= 0 && x < width) ? src[row + x] : (dilate ? 0 : 1);
    for (let x = 0; x < width; x++) {
      const n = 2 * r + 1;
      tmp[row + x] = dilate ? (count > 0 ? 1 : 0) : (count === n ? 1 : 0);
      const add = x + r + 1, del = x - r;
      count += (add < width ? src[row + add] : (dilate ? 0 : 1)) - (del >= 0 ? src[row + del] : (dilate ? 0 : 1));
    }
  }
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let y = -r; y <= r; y++) count += (y >= 0 && y < height) ? tmp[y * width + x] : (dilate ? 0 : 1);
    for (let y = 0; y < height; y++) {
      const n = 2 * r + 1;
      out[y * width + x] = dilate ? (count > 0 ? 1 : 0) : (count === n ? 1 : 0);
      const add = y + r + 1, del = y - r;
      count += (add < height ? tmp[add * width + x] : (dilate ? 0 : 1)) - (del >= 0 ? tmp[del * width + x] : (dilate ? 0 : 1));
    }
  }
  return out;
}
export const dilate = (m, w, h, r) => morph(m, w, h, r, true);
export const erode = (m, w, h, r) => morph(m, w, h, r, false);

export function boxMask(width, height, box, pad = 0) {
  // box is normalised [x, y, w, h]; pad is a fraction of the canvas' shorter side
  const m = new Float32Array(width * height);
  const p = pad * Math.min(width, height);
  const x0 = Math.max(0, Math.floor(box[0] * width - p)), y0 = Math.max(0, Math.floor(box[1] * height - p));
  const x1 = Math.min(width, Math.ceil((box[0] + box[2]) * width + p)), y1 = Math.min(height, Math.ceil((box[1] + box[3]) * height + p));
  for (let y = y0; y < y1; y++) m.fill(1, y * width + x0, y * width + x1);
  return m;
}

export function polygonMask(width, height, polygon) {
  const m = new Float32Array(width * height);
  const pts = polygon.map(([x, y]) => [x * width, y * height]);
  for (let y = 0; y < height; y++) {
    const cy = y + 0.5, xs = [];
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[j], b = pts[i];
      if ((a[1] > cy) !== (b[1] > cy)) xs.push(a[0] + (cy - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const s = Math.max(0, Math.round(xs[i])), e = Math.min(width, Math.round(xs[i + 1]));
      if (e > s) m.fill(1, y * width + s, y * width + e);
    }
  }
  return m;
}

export function bounds(mask, width, height, threshold = 0.5) {
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (mask[y * width + x] > threshold) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  return x1 < 0 ? null : { left: x0, top: y0, right: x1 + 1, bottom: y1 + 1 };
}

export function colorDistance(a, ai, b, bi) {
  const dr = a[ai] - b[bi], dg = a[ai + 1] - b[bi + 1], db = a[ai + 2] - b[bi + 2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

export function parseHex(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? '');
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

export const toHex = rgb => '#' + rgb.map(v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');

// Composite layers (top-first list of full-canvas RGBA images) over transparent.
// layer.blend may be 'multiply' (shadow layers); default is normal.
export function composite(layers, width, height) {
  const out = new Float32Array(width * height * 4);
  for (const layer of [...layers].reverse()) {
    const d = layer.data, op = layer.opacity ?? 1, multiply = layer.blend === 'multiply';
    for (let i = 0; i < width * height; i++) {
      const k = i * 4, a = d[k + 3] / 255 * op;
      if (a <= 0) continue;
      const ba = out[k + 3];
      if (multiply) {
        for (let c = 0; c < 3; c++) out[k + c] = out[k + c] * (1 - a) + out[k + c] * (d[k + c] / 255) * a;
        continue;
      }
      const oa = a + ba * (1 - a);
      for (let c = 0; c < 3; c++) out[k + c] = (d[k + c] * a + out[k + c] * ba * (1 - a)) / oa;
      out[k + 3] = oa;
    }
  }
  const img = createImage(width, height);
  for (let i = 0; i < out.length; i += 4) {
    img.data[i] = out[i]; img.data[i + 1] = out[i + 1]; img.data[i + 2] = out[i + 2]; img.data[i + 3] = Math.round(out[i + 3] * 255);
  }
  return img;
}

// Push-pull (pyramid) interpolation of a multi-channel field from weighted samples.
// values: array of Float32Array channels; weight: Float32Array in [0,1]. Returns filled channels.
// Known pixels (weight 1) keep their value; unknown pixels get a smooth membrane-like fill.
export function pushPull(values, weight, width, height) {
  const C = values.length;
  const levels = [{ w: width, h: height, s: values.map(v => Float32Array.from(v, (x, i) => x * weight[i])), wt: Float32Array.from(weight) }];
  while (levels.at(-1).w > 1 || levels.at(-1).h > 1) {
    const p = levels.at(-1), w = Math.max(1, Math.ceil(p.w / 2)), h = Math.max(1, Math.ceil(p.h / 2));
    const s = Array.from({ length: C }, () => new Float32Array(w * h)), wt = new Float32Array(w * h);
    for (let y = 0; y < p.h; y++) for (let x = 0; x < p.w; x++) {
      const i = y * p.w + x, j = (y >> 1) * w + (x >> 1);
      wt[j] += p.wt[i];
      for (let c = 0; c < C; c++) s[c][j] += p.s[c][i];
    }
    for (let j = 0; j < w * h; j++) if (wt[j] > 1) { for (let c = 0; c < C; c++) s[c][j] /= wt[j]; wt[j] = 1; }
    levels.push({ w, h, s, wt });
  }
  // top level value
  let top = levels.at(-1);
  let filled = top.s.map((ch, c) => Float32Array.from(ch, (v, j) => (top.wt[j] > 0 ? v / top.wt[j] : 0)));
  for (let l = levels.length - 2; l >= 0; l--) {
    const L = levels[l], up = levels[l + 1];
    const next = Array.from({ length: C }, () => new Float32Array(L.w * L.h));
    for (let y = 0; y < L.h; y++) {
      const fy = Math.min(up.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5)), y0 = Math.floor(fy), y1 = Math.min(up.h - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < L.w; x++) {
        const fx = Math.min(up.w - 1, Math.max(0, (x + 0.5) / 2 - 0.5)), x0 = Math.floor(fx), x1 = Math.min(up.w - 1, x0 + 1), tx = fx - x0;
        const i = y * L.w + x, wv = L.wt[i];
        for (let c = 0; c < C; c++) {
          const f = filled[c];
          const u = (f[y0 * up.w + x0] * (1 - tx) + f[y0 * up.w + x1] * tx) * (1 - ty) + (f[y1 * up.w + x0] * (1 - tx) + f[y1 * up.w + x1] * tx) * ty;
          next[c][i] = L.s[c][i] + (1 - wv) * u;
        }
      }
    }
    filled = next;
  }
  return filled;
}

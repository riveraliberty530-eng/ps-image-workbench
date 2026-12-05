import { join } from 'node:path';
import { composite, createImage, writePng } from './raster.mjs';

const psnr = (se, count) => +(se ? 10 * Math.log10(255 * 255 * count / se) : 99).toFixed(2);

export function measureRecomposite(source, preview, regions = {}) {
  const { width: W, height: H } = source;
  const diff = createImage(W, H);
  const errors = new Float64Array(W * H);
  let se = 0, big = 0;
  for (let i = 0; i < errors.length; i++) {
    const k = i * 4;
    const d = Math.hypot(preview.data[k] - source.data[k], preview.data[k + 1] - source.data[k + 1], preview.data[k + 2] - source.data[k + 2]) / Math.sqrt(3);
    errors[i] = d * d;
    se += errors[i];
    if (d > 20) big++;
    const v = Math.min(255, d * 6);
    diff.data[k] = v;
    diff.data[k + 1] = v * 0.3;
    diff.data[k + 3] = 255;
  }
  const local = Object.fromEntries(Object.entries(regions).map(([id, rect]) => {
    if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isInteger))
      throw new Error(`qaRegions.${id} 必须是像素矩形 [x, y, w, h]。`);
    const [x0, y0, w, h] = rect;
    if (x0 < 0 || y0 < 0 || w < 1 || h < 1 || x0 + w > W || y0 + h > H)
      throw new Error(`qaRegions.${id} 必须在画布内。`);
    let sum = 0, over20 = 0;
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
      const e = errors[y * W + x];
      sum += e;
      if (e > 400) over20++;
    }
    return [id, { rect, psnr: psnr(sum, w * h), pixelsOver20Count: over20 }];
  }));
  return { diff, local, recomposite: { psnr: psnr(se, W * H), pixelsOver20: +(big / (W * H)).toFixed(5), pixelsOver20Count: big } };
}

function shift(img, dx, dy = 0) {
  const { width: W, height: H } = img;
  const out = Object.assign(createImage(W, H), { blend: img.blend, opacity: img.opacity });
  const x0 = Math.max(0, -dx), x1 = Math.min(W, W - dx);
  if (x1 <= x0) return out;
  for (let y = Math.max(0, -dy); y < Math.min(H, H - dy); y++) {
    out.data.set(img.data.subarray((y * W + x0) * 4, (y * W + x1) * 4), ((y + dy) * W + x0 + dx) * 4);
  }
  return out;
}

const belongsTo = (layer, id) => (layer.follows || layer.id) === id;

export function renderMove(layers, images, id, { dx, dy }, mode, W, H) {
  const selected = [];
  for (const [i, layer] of layers.entries()) {
    if (!belongsTo(layer, id)) selected.push(images[i]);
    else if (mode !== 'hidden' && (mode !== 'without-shadow' || !layer.follows)) selected.push(shift(images[i], dx, dy));
  }
  return composite(selected, W, H);
}

// Effective mean darkening of the Multiply pixel, including its coverage.
function darkness(img, k) {
  if (!img) return 0;
  const d = img.data;
  return (d[k + 3] / 255) * (1 - (d[k] + d[k + 1] + d[k + 2]) / 765);
}

function edgeSegments(shadow, W, H) {
  const sides = {};
  for (const [side, n, offset] of [
    ['left', H, y => y * W], ['right', H, y => (y + 1) * W - 1],
    ['up', W, x => x], ['down', W, x => (H - 1) * W + x]
  ]) {
    const segments = [];
    for (let p = 0; p < n;) {
      if (!darkness(shadow, offset(p) * 4)) { p++; continue; }
      const start = p;
      let sum = 0, peak = 0;
      while (p < n) {
        const dark = darkness(shadow, offset(p) * 4);
        if (!dark) break;
        sum += dark; peak = Math.max(peak, dark); p++;
      }
      segments.push({ start, end: p, meanT: 1 - sum / (p - start), minT: 1 - peak, darkening: sum });
    }
    if (segments.length) sides[side] = segments;
  }
  return sides;
}

export function writeMovementQa(dir, layers, images, W, H, moveFraction = 0.12) {
  const objects = layers.filter(l => l.kind === 'image' || l.kind === 'shape');
  const legacy = images.map((img, i) => {
    const j = objects.findIndex(l => belongsTo(layers[i], l.id));
    return j < 0 ? img : shift(img, (j % 2 ? -1 : 1) * Math.round(W * 0.12));
  });
  writePng(join(dir, 'moved.png'), composite(legacy, W, H));
  const directions = [
    ['left', -Math.round(W * moveFraction), 0], ['right', Math.round(W * moveFraction), 0],
    ['up', 0, -Math.round(H * moveFraction)], ['down', 0, Math.round(H * moveFraction)]
  ];
  const inward = { left: 'right', right: 'left', up: 'down', down: 'up' };
  return objects.map((layer, j) => {
    const body = images[layers.indexOf(layer)];
    const shadow = images[layers.findIndex(l => l.follows === layer.id)];
    const edges = edgeSegments(shadow, W, H);
    const candidates = directions.map(([direction, dx, dy]) => {
      let objectPixelsLost = 0, objectAlphaLost = 0, shadowPixelsLost = 0, shadowDarkeningLost = 0, revealedPixels = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const k = (y * W + x) * 4;
        const a = body.data[k + 3], dark = darkness(shadow, k);
        if (!a && !dark) continue;
        if (x + dx < 0 || x + dx >= W || y + dy < 0 || y + dy >= H) {
          objectPixelsLost += a > 0; objectAlphaLost += a;
          shadowPixelsLost += dark > 0; shadowDarkeningLost += dark;
        }
        const sx = x - dx, sy = y - dy, q = (sy * W + sx) * 4;
        if (sx < 0 || sx >= W || sy < 0 || sy >= H || (!body.data[q + 3] && !darkness(shadow, q))) revealedPixels++;
      }
      return { direction, dx, dy, objectPixelsLost, objectAlphaLost: objectAlphaLost / 255, shadowPixelsLost, shadowDarkeningLost, revealedPixels };
    });
    const selected = Object.keys(edges).length ? Object.keys(edges) : ['best'];
    const views = selected.map(side => {
      const move = [...candidates].sort((a, b) =>
        Number(b.direction === inward[side] && (b.dx || b.dy) !== 0) - Number(a.direction === inward[side] && (a.dx || a.dy) !== 0) ||
        a.objectAlphaLost - b.objectAlphaLost || a.shadowDarkeningLost - b.shadowDarkeningLost || b.revealedPixels - a.revealedPixels)[0];
      const files = Object.fromEntries(['with-shadow', 'without-shadow', 'hidden'].map(mode => {
        const id = String(layer.id).replace(/[^\w-]/g, '_').slice(0, 40);
        const file = `move-${j}-${id}-${side}-${mode}.png`;
        writePng(join(dir, file), renderMove(layers, images, layer.id, move, mode, W, H));
        return [mode, `debug/${file}`];
      }));
      return { side, ...move, files };
    });
    return { id: layer.id, edges, candidates, views };
  });
}

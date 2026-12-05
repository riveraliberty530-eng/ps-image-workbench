// Font discovery, layout measurement, glyph rasterisation and font matching.
// The matcher renders candidate fonts and compares them with the text alpha
// recovered from the source, so size/tracking/baseline come from measurement
// rather than from the vision model's guess.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fontkit from 'fontkit';
import { resizeMask } from './raster.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cachePath = join(here, '..', '.font-index.json');

function fontDirs() {
  const home = homedir();
  if (platform() === 'win32') {
    return [join(process.env.WINDIR || 'C:\\Windows', 'Fonts'), join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Microsoft', 'Windows', 'Fonts')];
  }
  if (platform() === 'darwin') return ['/System/Library/Fonts', '/System/Library/Fonts/Supplemental', '/Library/Fonts', join(home, 'Library', 'Fonts')];
  return ['/usr/share/fonts', '/usr/local/share/fonts', join(home, '.fonts'), join(home, '.local', 'share', 'fonts')];
}

function listFontFiles(dir, depth = 0, out = []) {
  if (!existsSync(dir) || depth > 3) return out;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listFontFiles(p, depth + 1, out);
    else if (['.ttf', '.otf', '.ttc', '.otc'].includes(extname(e.name).toLowerCase())) out.push(p);
  }
  return out;
}

const norm = s => String(s ?? '').toLowerCase().replace(/[\s_-]+/g, '');

export function fontIndex() {
  let cache = {};
  try { cache = JSON.parse(readFileSync(cachePath, 'utf8')); } catch { cache = {}; }
  const next = {};
  let changed = false;
  for (const file of fontDirs().flatMap(d => listFontFiles(d))) {
    let st;
    try { st = statSync(file); } catch { continue; }
    const key = file;
    if (cache[key] && cache[key].mtime === st.mtimeMs && cache[key].size === st.size) { next[key] = cache[key]; continue; }
    changed = true;
    const faces = [];
    try {
      const opened = fontkit.openSync(file);
      const list = opened.fonts ?? [opened];
      list.forEach((font, index) => {
        try {
          const families = new Set([font.familyName]);
          for (const rec of [font.name?.records?.fontFamily, font.name?.records?.preferredFamily]) {
            if (rec && typeof rec === 'object') Object.values(rec).forEach(v => typeof v === 'string' && families.add(v));
          }
          const sub = String(font.subfamilyName || '');
          faces.push({
            index, postscriptName: font.postscriptName, family: font.familyName, families: [...families],
            subfamily: sub, bold: /bold|black|heavy|semibold|demibold/i.test(sub + ' ' + font.postscriptName),
            italic: /italic|oblique/i.test(sub), cjk: font.hasGlyphForCodePoint(0x4e2d), latin: font.hasGlyphForCodePoint(0x41)
          });
        } catch { /* skip unreadable face */ }
      });
    } catch { /* not a parseable font */ }
    next[key] = { mtime: st.mtimeMs, size: st.size, faces };
  }
  if (changed || Object.keys(cache).length !== Object.keys(next).length) {
    try { writeFileSync(cachePath, JSON.stringify(next)); } catch { /* cache is optional */ }
  }
  const faces = [];
  for (const [file, entry] of Object.entries(next)) for (const f of entry.faces) faces.push({ ...f, file });
  return faces;
}

const cjkDefaults = ['Microsoft YaHei', 'DengXian', 'SimHei', 'SimSun', 'KaiTi', 'FangSong', 'Noto Sans SC', 'Source Han Sans SC', 'Source Han Serif SC',
  'Alibaba PuHuiTi', 'HarmonyOS Sans SC', 'PingFang SC', 'Hiragino Sans GB', 'Songti SC', 'STHeiti', 'Heiti SC'];
const latinDefaults = ['Arial', 'Arial Black', 'Impact', 'Times New Roman', 'Georgia', 'Segoe UI', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Calibri',
  'Bahnschrift', 'Helvetica', 'Helvetica Neue', 'Montserrat', 'Roboto', 'Futura', 'Gill Sans', 'Avenir Next'];

export function isCjk(text) { return /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(text); }

const fontCache = new Map();
export function loadFace(face) {
  const key = face.file + '#' + face.index;
  if (!fontCache.has(key)) {
    const opened = fontkit.openSync(face.file);
    fontCache.set(key, opened.fonts ? opened.fonts[face.index] : opened);
  }
  return fontCache.get(key);
}

export function candidateFaces(faces, text, hint = '', limit = 48) {
  const cjk = isCjk(text);
  const wantFamilies = String(hint || '').split(/[,，/|]/).map(s => s.trim()).filter(Boolean);
  const defaults = cjk ? [...cjkDefaults, ...(/[A-Za-z]/.test(text) ? [] : [])] : latinDefaults;
  const ranked = [];
  const seen = new Set();
  const add = (f, rank) => { if (!seen.has(f.postscriptName)) { seen.add(f.postscriptName); ranked.push({ f, rank }); } };
  for (const [i, want] of wantFamilies.entries()) {
    const w = norm(want);
    for (const f of faces) if (f.families.some(n => norm(n) === w)) add(f, i);
    for (const f of faces) if (f.families.some(n => norm(n).includes(w) || (w.length > 3 && w.includes(norm(n))))) add(f, 10 + i);
  }
  for (const [i, fam] of defaults.entries()) {
    const w = norm(fam);
    for (const f of faces) if (f.families.some(n => norm(n) === w)) add(f, 100 + i);
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(r => r.f)
    .filter(f => !/emoji|symbol|dingbat|wingding|webding|marlett|mdl2|fluent icons/i.test(f.postscriptName + ' ' + f.family))
    .filter(f => (cjk ? f.cjk : f.latin))
    .filter(f => { try { const font = loadFace(f); return [...text].every(ch => /\s/.test(ch) || font.hasGlyphForCodePoint(ch.codePointAt(0))); } catch { return false; } })
    .slice(0, limit);
}

// Layout in font units; tracking in 1/1000 em (Photoshop units).
export function layoutText(font, text, tracking = 0) {
  const run = font.layout(text);
  const upm = font.unitsPerEm, extra = tracking * upm / 1000;
  let pen = 0, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const placed = [];
  run.glyphs.forEach((g, i) => {
    const pos = run.positions[i];
    const gx = pen + pos.xOffset, gy = pos.yOffset;
    const bb = g.bbox;
    if (bb && isFinite(bb.minX) && bb.maxX > bb.minX) {
      minX = Math.min(minX, gx + bb.minX); maxX = Math.max(maxX, gx + bb.maxX);
      minY = Math.min(minY, gy + bb.minY); maxY = Math.max(maxY, gy + bb.maxY);
    }
    placed.push({ glyph: g, x: gx, y: gy });
    pen += pos.xAdvance + extra;
  });
  return { placed, upm, ink: { minX, maxX, minY, maxY }, advance: pen };
}

// Rasterise laid-out glyphs into a width x height alpha buffer. originX/baselineY in pixels.
export function rasterize(layout, size, originX, baselineY, width, height, ss = 5) {
  const scale = size / layout.upm;
  const edges = [];
  for (const { glyph, x, y } of layout.placed) {
    const cmds = glyph.path?.commands ?? [];
    let sx = 0, sy = 0, cx = 0, cy = 0;
    const P = (px, py) => [originX + (x + px) * scale, baselineY - (y + py) * scale];
    const line = (a, b) => { if (a[1] !== b[1]) edges.push(a[0], a[1], b[0], b[1]); };
    let cur = null, start = null;
    for (const c of cmds) {
      const a = c.args;
      if (c.command === 'moveTo') { if (cur && start) line(cur, start); cur = start = P(a[0], a[1]); cx = a[0]; cy = a[1]; sx = cx; sy = cy; }
      else if (c.command === 'lineTo') { const n = P(a[0], a[1]); line(cur, n); cur = n; cx = a[0]; cy = a[1]; }
      else if (c.command === 'quadraticCurveTo') {
        const steps = Math.max(4, Math.min(24, Math.ceil(size / 12)));
        for (let s = 1; s <= steps; s++) {
          const t = s / steps, u = 1 - t;
          const n = P(u * u * cx + 2 * u * t * a[0] + t * t * a[2], u * u * cy + 2 * u * t * a[1] + t * t * a[3]);
          line(cur, n); cur = n;
        }
        cx = a[2]; cy = a[3];
      } else if (c.command === 'bezierCurveTo') {
        const steps = Math.max(6, Math.min(32, Math.ceil(size / 8)));
        for (let s = 1; s <= steps; s++) {
          const t = s / steps, u = 1 - t;
          const n = P(u * u * u * cx + 3 * u * u * t * a[0] + 3 * u * t * t * a[2] + t * t * t * a[4],
            u * u * u * cy + 3 * u * u * t * a[1] + 3 * u * t * t * a[3] + t * t * t * a[5]);
          line(cur, n); cur = n;
        }
        cx = a[4]; cy = a[5];
      } else if (c.command === 'closePath') { if (cur && start) line(cur, start); cur = start; cx = sx; cy = sy; }
    }
    if (cur && start) line(cur, start);
  }
  const alpha = new Float32Array(width * height);
  const n = edges.length / 4;
  // bucket edges by pixel row for speed
  const rows = Array.from({ length: height }, () => []);
  for (let e = 0; e < n; e++) {
    const y0 = Math.min(edges[e * 4 + 1], edges[e * 4 + 3]), y1 = Math.max(edges[e * 4 + 1], edges[e * 4 + 3]);
    const r0 = Math.max(0, Math.floor(y0)), r1 = Math.min(height - 1, Math.floor(y1));
    for (let r = r0; r <= r1; r++) rows[r].push(e);
  }
  const xs = [];
  for (let row = 0; row < height; row++) {
    const list = rows[row];
    if (!list.length) continue;
    for (let s = 0; s < ss; s++) {
      const yy = row + (s + 0.5) / ss;
      xs.length = 0;
      for (const e of list) {
        const x0 = edges[e * 4], y0 = edges[e * 4 + 1], x1 = edges[e * 4 + 2], y1 = edges[e * 4 + 3];
        if ((y0 <= yy) === (y1 <= yy)) continue;
        xs.push({ x: x0 + (yy - y0) * (x1 - x0) / (y1 - y0), w: y1 > y0 ? 1 : -1 });
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a.x - b.x);
      let wind = 0;
      for (let i = 0; i < xs.length - 1; i++) {
        wind += xs[i].w;
        if (wind === 0) continue;
        const a = Math.max(0, xs[i].x), b = Math.min(width, xs[i + 1].x);
        if (b <= a) continue;
        const ia = Math.floor(a), ib = Math.floor(b);
        const base = row * width;
        if (ia === ib) { alpha[base + ia] += (b - a) / ss; continue; }
        alpha[base + ia] += (ia + 1 - a) / ss;
        for (let x = ia + 1; x < ib; x++) alpha[base + x] += 1 / ss;
        if (ib < width) alpha[base + ib] += (b - ib) / ss;
      }
    }
  }
  for (let i = 0; i < alpha.length; i++) if (alpha[i] > 1) alpha[i] = 1;
  return alpha;
}

// Fit size + tracking so the rendered ink box matches the measured ink box.
export function fitMetrics(font, text, inkW, inkH) {
  const base = layoutText(font, text, 0);
  const upm = base.upm;
  const uW = base.ink.maxX - base.ink.minX, uH = base.ink.maxY - base.ink.minY;
  if (!(uW > 0 && uH > 0)) return null;
  const sizeH = inkH / uH * upm, sizeW = inkW / uW * upm;
  const chars = [...text].length;
  let size = sizeH, tracking = 0;
  if (chars < 2 || Math.abs(sizeW / sizeH - 1) < 0.04) size = chars < 2 ? (sizeH + sizeW) / 2 : sizeW;
  else tracking = Math.max(-200, Math.min(1000, (inkW * upm / size - uW) / ((chars - 1) * upm / 1000)));
  return { size, tracking };
}

function softIoU(a, b) {
  let inter = 0, uni = 0;
  for (let i = 0; i < a.length; i++) { inter += Math.min(a[i], b[i]); uni += Math.max(a[i], b[i]); }
  return uni > 0 ? inter / uni : 0;
}

export function renderLine(face, text, size, tracking, inkLeft, inkTop, width, height) {
  const font = loadFace(face);
  const lay = layoutText(font, text, tracking);
  const scale = size / lay.upm;
  const originX = inkLeft - lay.ink.minX * scale;
  const baselineY = inkTop + lay.ink.maxY * scale;
  return { alpha: rasterize(lay, size, originX, baselineY, width, height), originX, baselineY };
}

/**
 * alpha: canvas-sized measured text alpha; ink: {left, top, right, bottom} in pixels.
 * Returns the best face with Photoshop-ready metrics.
 */
export function matchFont({ faces, alpha, width, ink, text, hint, style }) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const pad = Math.ceil((ink.bottom - ink.top) * 0.25) + 2;
  const bx = Math.max(0, ink.left - pad), by = Math.max(0, ink.top - pad);
  const bw = Math.min(width - bx, ink.right - ink.left + pad * 2), bh = ink.bottom - ink.top + pad * 2;
  const crop = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const sy = by + y; if (sy * width + bx + x < alpha.length) crop[y * bw + x] = alpha[sy * width + bx + x] ?? 0;
  }
  // compare at a working scale where the line is ~56 px tall
  const f = Math.min(1, 56 / Math.max(1, ink.bottom - ink.top));
  const ww = Math.max(4, Math.round(bw * f)), wh = Math.max(4, Math.round(bh * f));
  const target = f < 1 ? resizeMask(crop, bw, bh, ww, wh) : crop;
  const inkW = ink.right - ink.left, inkH = ink.bottom - ink.top;
  const wantBold = /bold|black|heavy|粗/i.test(style || '');
  const results = [];
  for (const face of candidateFaces(faces, clean, hint)) {
    let fit, rendered;
    try {
      // some faces (colour/COLR glyphs) make fontkit recurse; a bad candidate must not stop matching
      fit = fitMetrics(loadFace(face), clean, inkW, inkH);
      if (!fit) continue;
      rendered = renderLine(face, clean, fit.size * f, fit.tracking, (ink.left - bx) * f, (ink.top - by) * f, ww, wh).alpha;
    } catch { continue; }
    let score = softIoU(target, rendered);
    if (Math.abs(fit.tracking) > 150) score -= 0.03; // unusual tracking usually means the wrong face
    if (wantBold !== face.bold) score -= 0.01;
    results.push({ face, ...fit, score });
  }
  results.sort((a, b) => b.score - a.score);
  if (!results.length) return null;
  const best = results[0];
  const font = loadFace(best.face);
  const lay = layoutText(font, clean, best.tracking);
  const scale = best.size / lay.upm;
  return {
    postscriptName: best.face.postscriptName, family: best.face.family, subfamily: best.face.subfamily, file: best.face.file, faceIndex: best.face.index,
    size: +best.size.toFixed(2), tracking: Math.round(best.tracking), score: +best.score.toFixed(3),
    originX: +(ink.left - lay.ink.minX * scale).toFixed(2), baselineY: +(ink.top + lay.ink.maxY * scale).toFixed(2),
    text: clean,
    alternatives: results.slice(1, 5).map(r => ({ postscriptName: r.face.postscriptName, size: +r.size.toFixed(1), score: +r.score.toFixed(3) }))
  };
}

// manifest.json -> layered PSD (ag-psd), and read-back verification.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import agPsd from 'ag-psd';
import { bounds, alphaOf, composite, createImage, parseHex, readImage } from './raster.mjs';
import { renderMove } from './qa.mjs';

const { writePsdBuffer, readPsd, initializeCanvas } = agPsd;

// Node has no canvas: reading only needs plain ImageData-like buffers.
initializeCanvas(
  () => { throw new Error('ag-psd 需要 canvas 才能处理这个 PSD 特性。'); },
  undefined,
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) })
);

function crop(image) {
  const b = bounds(alphaOf(image), image.width, image.height, 0);
  if (!b) return null;
  const w = b.right - b.left, h = b.bottom - b.top;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) data.set(image.data.subarray(((b.top + y) * image.width + b.left) * 4, ((b.top + y) * image.width + b.right) * 4), y * w * 4);
  return { left: b.left, top: b.top, imageData: { width: w, height: h, data } };
}

function textData(t) {
  const [r, g, b] = parseHex(t.color) || [0, 0, 0];
  const style = { font: { name: t.font }, fontSize: t.size, tracking: t.tracking || 0, autoKerning: true, autoLeading: true, fillColor: { r, g, b }, fillFlag: true };
  return {
    text: t.text,
    transform: [1, 0, 0, 1, t.x, t.y],
    antiAlias: 'smooth',
    orientation: 'horizontal',
    shapeType: 'point',
    style,
    styleRuns: [{ length: t.text.length, style }],
    paragraphStyle: { justification: 'left' },
    paragraphStyleRuns: [{ length: t.text.length, style: { justification: 'left' } }]
  };
}

export function writePsd(work, out, { editableText = true } = {}) {
  const manifest = JSON.parse(readFileSync(join(work, 'manifest.json'), 'utf8'));
  const { width, height } = manifest;
  const groups = new Map();
  const bottomFirst = [...manifest.layers].reverse();
  const children = [];
  for (const L of bottomFirst) {
    const img = readImage(join(work, L.file));
    const c = crop(img);
    const layer = { name: L.name, ...(c || {}), ...(L.blend ? { blendMode: L.blend } : {}) };
    if (L.kind === 'background') { children.push(layer); continue; }
    if (L.text && editableText) layer.text = textData(L.text);
    // nested groups: "物件/托特包" -> group 物件 > group 托特包
    let parent = children, path = '';
    for (const part of (L.group || '图层').split('/')) {
      path += '/' + part;
      if (!groups.has(path)) { const group = { name: part, opened: true, children: [] }; groups.set(path, group); parent.push(group); }
      parent = groups.get(path).children;
    }
    parent.push(layer);
  }
  const source = readImage(join(work, manifest.source));
  children.push({ name: '原图参考（隐藏）', hidden: true, opacity: 1, left: 0, top: 0, imageData: source });
  const preview = readImage(join(work, 'preview.png'));
  const psd = {
    width, height, imageData: preview, children,
    imageResources: { resolutionInfo: { horizontalResolution: 72, horizontalResolutionUnit: 'PPI', widthUnit: 'Inches', verticalResolution: 72, verticalResolutionUnit: 'PPI', heightUnit: 'Inches' } }
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, writePsdBuffer(psd, { useImageData: true, generateThumbnail: false }));
  return out;
}

export function verifyPsd(file, sourcePath, { work } = {}) {
  const psd = readPsd(readFileSync(file), { useImageData: true });
  const flat = [];
  const walk = (list, path) => { for (const l of list || []) { if (l.children) walk(l.children, [...path, l.name]); else flat.push({ ...l, path }); } };
  walk(psd.children, []);
  const report = { width: psd.width, height: psd.height, layers: [], texts: [] };
  const visible = [];
  const manifest = work && JSON.parse(readFileSync(join(work, 'manifest.json'), 'utf8'));
  const pending = new Map(), visibleLayers = [];
  const key = (group, name) => JSON.stringify([group, name]);
  for (const layer of [...(manifest?.layers || [])].reverse()) {
    const k = key(layer.group || '', layer.name);
    if (!pending.has(k)) pending.set(k, []);
    pending.get(k).push(layer);
  }
  for (const l of flat) {
    report.layers.push({ name: l.name, group: l.path.join('/'), hidden: !!l.hidden, blend: l.blendMode, left: l.left, top: l.top, width: l.imageData?.width ?? 0, height: l.imageData?.height ?? 0, text: !!l.text });
    if (l.text) report.texts.push({ name: l.name, text: l.text.text, font: l.text.style?.font?.name, size: l.text.style?.fontSize, x: l.text.transform?.[4], y: l.text.transform?.[5] });
    if (!l.hidden && (l.imageData || manifest)) {
      const full = createImage(psd.width, psd.height);
      const d = l.imageData;
      if (d) for (let y = 0; y < d.height; y++) for (let x = 0; x < d.width; x++) {
        const tx = x + (l.left || 0), ty = y + (l.top || 0);
        if (tx < 0 || ty < 0 || tx >= psd.width || ty >= psd.height) continue;
        full.data.set(d.data.subarray((y * d.width + x) * 4, (y * d.width + x) * 4 + 4), (ty * psd.width + tx) * 4);
      }
      full.opacity = l.opacity ?? 1;
      if (l.blendMode === 'multiply') full.blend = 'multiply';
      visible.push(full);
      if (manifest) visibleLayers.push(pending.get(key(l.path.join('/'), l.name))?.shift());
    }
  }
  visible.reverse();
  if (sourcePath) {
    const src = readImage(sourcePath);
    const comp = composite(visible, psd.width, psd.height);
    let se = 0;
    for (let i = 0; i < src.data.length; i += 4) for (let c = 0; c < 3; c++) se += (comp.data[i + c] - src.data[i + c]) ** 2;
    const mse = se / (src.width * src.height * 3);
    report.recompositePsnr = +(mse > 0 ? 10 * Math.log10(255 * 255 / mse) : 99).toFixed(2);
  }
  if (manifest?.qa?.movement) {
    visibleLayers.reverse();
    if (visibleLayers.some(l => !l) || [...pending.values()].some(layers => layers.length))
      throw new Error('PSD 读回图层与 manifest 不匹配，无法验证移位图。');
    report.movement = manifest.qa.movement.flatMap(({ id, views }) => views.flatMap(view =>
      Object.entries(view.files).map(([mode, path]) => {
        const image = renderMove(visibleLayers, visible, id, view, mode, psd.width, psd.height);
        const expected = readImage(join(work, path));
        let differentPixels = 0;
        for (let k = 0; k < image.data.length; k += 4) {
          if ([0, 1, 2, 3].some(c => image.data[k + c] !== expected.data[k + c])) differentPixels++;
        }
        return { id, side: view.side, mode, differentPixels };
      })));
  }
  return report;
}

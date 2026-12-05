// Synthetic end-to-end test. Builds a poster with known layers, fakes "generated"
// images the way image models misbehave (different size/aspect, outpainted borders,
// few-pixel drift, colour shift, different texture noise), then checks that the
// pipeline recovers positions, edges, fonts and a faithful recomposite.
import { mkdirSync, writeFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createImage, writePng, readImage } from './raster.mjs';
import { fontIndex, candidateFaces, renderLine } from './fonts.mjs';
import { buildLayers } from './pipeline.mjs';
import { writePsd, verifyPsd } from './psd.mjs';
import { generationJobs } from './prompts.mjs';

const W = 900, H = 1200;
const hash = (x, y, s) => { let h = (x * 374761393 + y * 668265263 + s * 2147483647) | 0; h = (h ^ (h >>> 13)) * 1274126177; return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };

function bg(x, y, seed) {
  const t = y / H;
  const base = [30 + 210 * t, 60 + 80 * t, 140 - 50 * t];
  const stripe = Math.sin((x + y) / 40 * Math.PI * 2) * 12;
  const n = (hash(Math.floor(x), Math.floor(y), seed) - 0.5) * 14;
  return base.map(v => v + stripe + n);
}
function coverage(fn, x, y, ss = 4) {
  let c = 0;
  for (let j = 0; j < ss; j++) for (let i = 0; i < ss; i++) c += fn(x + (i + 0.5) / ss, y + (j + 0.5) / ss) ? 1 : 0;
  return c / (ss * ss);
}
const inBottle = (x, y) => ((x - 450) / 170) ** 2 + ((y - 700) / 260) ** 2 <= 1;
const bottleColor = (x, y) => { const r = Math.min(1, Math.hypot(x - 400, y - 600) / 320); return [200 - 80 * r, 40 - 30 * r, 60 - 30 * r]; };
const inCard = (x, y) => {
  const x0 = 520, y0 = 820, x1 = 820, y1 = 1020, r = 28;
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return Math.hypot(x - cx, y - cy) <= r;
};
// soft drop shadow of the card (offset down-right), multiplies the background
const cardShadow = (x, y) => {
  const x0 = 520 + 18, y0 = 820 + 24, x1 = 820 + 18, y1 = 1020 + 24, r = 28;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const d = Math.hypot(x - cx, y - cy) - r; // signed distance to the rounded rect
  const t = Math.min(1, Math.max(0, 0.5 - d / 24));
  return 1 - 0.38 * t * t * (3 - 2 * t);
};
const cardColor = (x, y) => (x < 532 || x > 808 || y < 832 || y > 1008) ? [150, 110, 20] : [250, 230, 120];

function blend(img, i, rgb, a) { const k = i * 4; for (let c = 0; c < 3; c++) img.data[k + c] = img.data[k + c] * (1 - a) + rgb[c] * a; }

export async function selftest(dir) {
  const work = resolve(dir || join(tmpdir(), 'psd-layer-split-selftest'));
  // clear contents (not the folder itself: a shell may be sitting in it on Windows)
  if (existsSync(work)) for (const f of readdirSync(work)) rmSync(join(work, f), { recursive: true, force: true });
  mkdirSync(join(work, 'gen'), { recursive: true });
  const faces = fontIndex();
  const cjk = candidateFaces(faces, '夏日新品', 'Microsoft YaHei')[0] && faces.find(f => f.postscriptName === 'MicrosoftYaHei-Bold') || candidateFaces(faces, '夏日新品', '')[0];
  const lat = faces.find(f => f.postscriptName === 'Arial-BoldMT') || candidateFaces(faces, 'SUMMER', 'Arial')[0];
  if (!cjk || !lat) throw new Error('本机缺少测试字体。');
  const texts = [
    { id: 'title', face: cjk, text: '夏日新品 限时特惠', size: 76, x: 90, y: 200, color: [255, 255, 255] },
    { id: 'tagline', face: lat, text: 'SUMMER SALE 2026', size: 44, x: 200, y: 1120, color: [20, 20, 40] }
  ];

  // ---- ground-truth source ----
  const src = createImage(W, H);
  const truthBottle = new Float32Array(W * H), truthCard = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const b = bg(x + 0.5, y + 0.5, 1);
    const sh = cardShadow(x + 0.5, y + 0.5);
    src.data[i * 4] = b[0] * sh; src.data[i * 4 + 1] = b[1] * sh; src.data[i * 4 + 2] = b[2] * sh; src.data[i * 4 + 3] = 255;
    truthBottle[i] = coverage(inBottle, x, y); truthCard[i] = coverage(inCard, x, y);
    if (truthBottle[i]) blend(src, i, bottleColor(x, y), truthBottle[i]);
    if (truthCard[i]) blend(src, i, cardColor(x, y), truthCard[i]);
  }
  const textAlpha = {};
  for (const t of texts) {
    // render with origin/baseline (not ink-aligned) to get ground truth metrics
    const { alpha } = renderLineAt(t, W, H);
    textAlpha[t.id] = alpha;
    for (let i = 0; i < W * H; i++) if (alpha[i]) blend(src, i, t.color, alpha[i]);
  }
  writePng(join(work, 'source.png'), src);

  // ---- fake generations: 1024x1536, cover-scaled and outpainted, drifted, recoloured ----
  const GW = 1024, GH = 1536, s = GW / W, oy = (GH - H * s) / 2;
  const toCanvas = (gx, gy, drift = { dx: 0, dy: 0, k: 1 }) => {
    const cx = (gx / s), cy = ((gy - oy) / s);
    // drift is applied in canvas space around the canvas centre
    return [(cx - W / 2 - drift.dx) / drift.k + W / 2, (cy - H / 2 - drift.dy) / drift.k + H / 2];
  };
  const genBg = createImage(GW, GH);
  for (let gy = 0; gy < GH; gy++) for (let gx = 0; gx < GW; gx++) {
    const [cx, cy] = toCanvas(gx + 0.5, gy + 0.5);
    const b = bg(cx, cy, 7); // different noise realisation
    const k = (gy * GW + gx) * 4;
    genBg.data[k] = b[0] * 0.97 + 5; genBg.data[k + 1] = b[1] * 0.97; genBg.data[k + 2] = b[2] * 0.97 - 3; genBg.data[k + 3] = 255;
  }
  writePng(join(work, 'gen', 'background.png'), genBg);
  const objects = [
    { id: 'bottle', inside: inBottle, color: bottleColor, drift: { dx: 5, dy: -4, k: 1.01 } },
    { id: 'card', inside: inCard, color: cardColor, drift: { dx: -3, dy: 2, k: 0.995 } }
  ];
  for (const o of objects) {
    const g = createImage(GW, GH, [0, 255, 0, 255]);
    for (let gy = 0; gy < GH; gy++) for (let gx = 0; gx < GW; gx++) {
      const cov = coverage((x, y) => { const [cx, cy] = toCanvas(x, y, o.drift); return o.inside(cx, cy); }, gx, gy, 3);
      if (!cov) continue;
      const [cx, cy] = toCanvas(gx + 0.5, gy + 0.5, o.drift);
      const col = o.color(cx, cy).map(v => v * 1.03 + 2);
      const k = (gy * GW + gx) * 4;
      for (let c = 0; c < 3; c++) g.data[k + c] = g.data[k + c] * (1 - cov) + col[c] * cov;
    }
    writePng(join(work, 'gen', o.id + '.png'), g);
  }

  // ---- plan with slightly imprecise boxes, like a vision model would write ----
  const plan = {
    background: '蓝到橙的竖向渐变，带斜条纹',
    elements: [
      { id: 'bottle', kind: 'image', name: '瓶子', box: [0.31, 0.36, 0.385, 0.44] },
      { id: 'card', kind: 'image', name: '价格卡', box: [0.57, 0.68, 0.34, 0.17] },
      { id: 'title', kind: 'text', name: '主标题', text: texts[0].text, box: [0.09, 0.11, 0.78, 0.07], color: '#ffffff', fontFamily: '微软雅黑', fontStyle: 'bold' },
      { id: 'tagline', kind: 'text', name: '英文标语', text: texts[1].text, box: [0.21, 0.9, 0.5, 0.04], color: '#141428', fontFamily: 'Arial', fontStyle: 'bold' }
    ]
  };
  writeFileSync(join(work, 'plan.json'), JSON.stringify(plan, null, 2));

  // ---- run ----
  const t0 = Date.now();
  const manifest = await buildLayers(work, { log: () => {} });
  const out = join(work, 'result.psd');
  writePsd(work, out);
  const report = verifyPsd(out, join(work, 'source.png'), { work });
  const seconds = (Date.now() - t0) / 1000;

  // ---- checks ----
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok, detail });
  const layerAlpha = id => { const l = manifest.layers.find(x => x.id === id); const img = readImage(join(work, l.file)); return Float32Array.from({ length: W * H }, (_, i) => img.data[i * 4 + 3] / 255); };
  for (const [id, truth] of [['bottle', truthBottle], ['card', truthCard]]) {
    const a = layerAlpha(id);
    let inter = 0, uni = 0, edgeErr = 0, edgeN = 0;
    for (let i = 0; i < W * H; i++) {
      inter += Math.min(a[i], truth[i]); uni += Math.max(a[i], truth[i]);
      if (truth[i] > 0 && truth[i] < 1) { edgeErr += Math.abs(a[i] - truth[i]); edgeN++; }
    }
    check(`${id} 轮廓 IoU`, inter / uni > 0.97, +(inter / uni).toFixed(4));
    check(`${id} 边缘 alpha 平均误差`, edgeErr / edgeN < 0.15, +(edgeErr / edgeN).toFixed(3));
  }
  for (const t of texts) {
    const m = manifest.layers.find(l => l.id === t.id)?.text;
    check(`${t.id} 字体`, m?.font === t.face.postscriptName, m?.font);
    check(`${t.id} 字号 (真值 ${t.size})`, m && Math.abs(m.size / t.size - 1) < 0.03, m?.size);
    check(`${t.id} 起点/基线 (真值 ${t.x},${t.y})`, m && Math.abs(m.x - t.x) < 2.5 && Math.abs(m.y - t.y) < 2.5, m && [m.x, m.y]);
  }
  // background behind removed elements vs. the true clean background
  const bgL = readImage(join(work, 'layers', '00-background.png'));
  let err = 0, n = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (truthBottle[i] < 1 && truthCard[i] < 1) continue;
    const b = bg(x + 0.5, y + 0.5, 1);
    for (let c = 0; c < 3; c++) err += Math.abs(bgL.data[i * 4 + c] - b[c]);
    n += 3;
  }
  {
    const info = manifest.qa.elements.find(e => e.id === "card");
    check("价格卡投影被提取为正片叠底层", !!info.shadow && manifest.layers.some(l => l.id === "card-shadow" && l.blend === "multiply"), info.shadow);
    const bottleInfo = manifest.qa.elements.find(e => e.id === "bottle");
    check("瓶子没有误报投影", !bottleInfo.shadow, bottleInfo.shadow || null);
    const card = manifest.layers.find(l => l.id === 'card-shadow');
    const shadow = card && readImage(join(work, card.file));
    const bands = { strong: { sum: 0, count: 0, encoded: 0 }, tail: { sum: 0, count: 0, encoded: 0 } };
    let e2 = 0, n2 = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (truthCard[i] > 0 || truthBottle[i] > 0) continue;
      const t = cardShadow(x + 0.5, y + 0.5);
      const band = t <= 0.8 ? bands.strong : t >= 0.96 && t < 0.995 ? bands.tail : null;
      if (band) {
        const k = i * 4, d = shadow?.data;
        const got = d?.[k + 3] ? 1 - d[k + 3] / 255 * (1 - (d[k] + d[k + 1] + d[k + 2]) / 765) : 1;
        band.sum += Math.abs(t - got);
        band.count++;
        if (got < 1) band.encoded++;
      }
      if (t > 0.9) continue;
      const b = bg(x + 0.5, y + 0.5, 1);
      for (let c = 0; c < 3; c++) e2 += Math.abs(bgL.data[i * 4 + c] - b[c]);
      n2 += 3;
    }
    check("背景层里投影已去除（投影区平均误差 < 12）", e2 / n2 < 12, +(e2 / n2).toFixed(2));
    // The noisy legacy plate absorbs a share of the wide shadow. Keep bounds close to
    // its measured baseline and require actual encoded signal in the weak truth band.
    for (const [name, band, max] of [['强影', bands.strong, 0.095], ['弱影尾', bands.tail, 0.022]]) {
      const mae = band.sum / band.count;
      check(`cardShadow() ${name}区透射率 MAE < ${max}`, !!shadow && band.encoded >= 3 && mae < max,
        { mae: +mae.toFixed(5), pixels: band.count, encoded: band.encoded });
    }
  }
  check('物件后方背景平均误差（纹理噪声不同，<12 视为正常）', err / n < 12, +(err / n).toFixed(2));
  check('图层叠回 PSNR > 35 dB', manifest.qa.recomposite.psnr > 35, manifest.qa.recomposite.psnr);
  check('PSD 读回 PSNR > 35 dB', report.recompositePsnr > 35, report.recompositePsnr);
  check('PSD 含两个可编辑文字层', report.texts.length === 2, report.texts.map(t => `${t.font} ${t.size}`));
  check('PSD 读回的移位对照与 QA 图逐像素一致', report.movement.length >= 6 && report.movement.every(v => v.differentPixels === 0), report.movement);
  await checkSplitBoxes(join(work, 'split-boxes'), lat, check);
  await checkShortShadows(join(work, 'short-shadow'), [[56, 63]], '小物件真短影', check);
  await checkShortShadows(join(work, 'split-shadow'), [[55, 63], [78, 86]], '同一物件两片分离真影', check);
  const ok = checks.every(c => c.ok);
  console.log(JSON.stringify({ ok, seconds, work, warnings: manifest.qa.warnings, checks }, null, 2));
  if (!ok) process.exitCode = 1;
}

async function checkShortShadows(work, xRanges, label, check) {
  const size = 160;
  const plate = createImage(size, size, [220, 220, 220, 255]);
  const src = createImage(size, size, [220, 220, 220, 255]);
  const gen = createImage(size, size, [0, 255, 0, 255]);
  for (const [x0, x1] of xRanges) {
    for (let y = 60; y < 64; y++) for (let x = x0; x < x1; x++) blend(src, y * size + x, [165, 165, 165], 1);
  }
  for (let y = 35; y < 60; y++) for (let x = 52; x < 89; x++) {
    blend(src, y * size + x, [160, 55, 40], 1);
    blend(gen, y * size + x, [160, 55, 40], 1);
  }
  mkdirSync(join(work, 'gen'), { recursive: true });
  writePng(join(work, 'source.png'), src);
  writePng(join(work, 'gen/background.png'), plate);
  writePng(join(work, 'gen/card.png'), gen);
  writeFileSync(join(work, 'plan.json'), JSON.stringify({ elements: [{ id: 'card', kind: 'image', name: '小卡片', box: [52 / size, 35 / size, 37 / size, 29 / size] }] }));
  const result = await buildLayers(work, { log: () => {} });
  const info = result.qa.elements[0].shadow;
  const layer = result.layers.find(l => l.id === 'card-shadow');
  const img = layer && readImage(join(work, layer.file));
  const pixel = (x, y) => {
    const k = (y * size + x) * 4;
    return img?.data[k + 3] ? img.data[k] : 255;
  };
  const centers = xRanges.map(([x0, x1]) => pixel(Math.floor((x0 + x1) / 2), 61));
  const retained = info?.domains?.filter(d => d.retained).length ?? 0;
  check(label, retained === xRanges.length && centers.every(t => t < 220) && pixel(70, 61) === 255,
    { retained, centers, gap: pixel(70, 61), freePixels: info?.pixels });
}

async function checkSplitBoxes(work, face, check) {
  const size = 160, rect = (x, y, w, h) => [x, y, w, h].map(v => v / size);
  const plate = createImage(size, size, [220, 220, 220, 255]);
  const src = createImage(size, size, [220, 220, 220, 255]);
  const gen = createImage(size, size, [0, 255, 0, 255]);
  for (let y = 78; y < 109; y++) for (let x = 42; x < 119; x++) blend(src, y * size + x, [163, 163, 163], 1);
  for (let y = 40; y < 80; y++) for (let x = 50; x < 90; x++) {
    blend(src, y * size + x, [160, 55, 40], 1);
    blend(gen, y * size + x, [160, 55, 40], 1);
  }
  const { alpha: ink } = renderLine(face, 'HI', 13, 0, 98, 88, size, size);
  for (let i = 0; i < ink.length; i++) if (ink[i]) blend(src, i, [20, 20, 20], ink[i]);
  const object = { id: 'card', name: '价格卡', kind: 'image', objectBox: rect(50, 40, 40, 40), shadowBox: rect(60, 74, 63, 43) };
  const caption = { id: 'caption', name: '标签字', kind: 'text', text: 'HI', box: rect(97, 87, 21, 14), color: '#141414', editable: false };
  const plan = { elements: [object, caption] };
  const jobs = generationJobs(plan, src);
  const altered = generationJobs({ elements: [{ ...object, shadowBox: rect(59, 74, 64, 43) }, caption] }, src);
  check('仅影框相交时文字不进遮挡提示，改影框复用生成任务',
    !jobs[1].prompt.includes('挡住了一部分') && JSON.stringify(jobs) === JSON.stringify(altered), jobs[1].id);
  mkdirSync(join(work, 'gen'), { recursive: true });
  writePng(join(work, 'source.png'), src);
  writePng(join(work, 'gen/background.png'), plate);
  writePng(join(work, 'gen/card.png'), gen);
  writeFileSync(join(work, 'plan.json'), JSON.stringify(plan));
  const result = await buildLayers(work, { log: () => {} });
  const shadow = result.layers.find(l => l.id === 'card-shadow');
  const sh = shadow && readImage(join(work, shadow.file));
  const bg = readImage(join(work, 'layers/00-background.png'));
  let inkPixels = 0, shadowOnInk = 0, outside = 0;
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] > 0.5) { inkPixels++; if (sh?.data[i * 4 + 3]) shadowOnInk++; }
    if (sh?.data[i * 4 + 3] && (i % size < 60 || i % size >= 123 || Math.floor(i / size) < 74 || Math.floor(i / size) >= 117)) outside++;
  }
  const k = (106 * size + 115) * 4;
  check('影框内的上层文字不进入投影', !!sh && inkPixels > 0 && !shadowOnInk, { inkPixels, shadowOnInk });
  check('影框伸出实体框时仍提取投影、修补底图，且影框外无投影',
    sh?.data[k + 3] === 255 && Math.abs(bg.data[k] - 220) < 8 && !outside, { shadowT: sh?.data[k], background: bg.data[k], outside });
}

function renderLineAt(t, width, height) {
  // renderLine aligns by ink box; recover origin-based placement by rendering once and shifting
  const probe = renderLine(t.face, t.text, t.size, 0, 0, 0, width, height);
  const dx = t.x - probe.originX, dy = t.y - probe.baselineY;
  return renderLine(t.face, t.text, t.size, 0, dx, dy, width, height);
}

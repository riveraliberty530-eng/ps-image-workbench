#!/usr/bin/env node
// psd-layer-split CLI
//   prepare <image> <work>     copy source, write grid.png + plan template
//   check-plan <work>          validate plan.json, draw plan-preview.png, write gen/PROMPTS.md
//   build <work>               turn source + plan + gen/*.png into layers/, preview.png, diff.png, qa.json
//   psd <work> [out.psd]       write the layered PSD (default <work>/result.psd)
//   verify <file.psd> [source] read the PSD back and report layers / text / recomposite PSNR
//   selftest [work]            synthetic end-to-end test of the deterministic pipeline
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createImage, readImage, writePng, boxMask } from './lib/raster.mjs';
import { fontIndex, renderLine, candidateFaces } from './lib/fonts.mjs';
import { generationJobs } from './lib/prompts.mjs';
import { objectBox, readPlan } from './lib/plan.mjs';
import { buildLayers } from './lib/pipeline.mjs';
import { writePsd, verifyPsd } from './lib/psd.mjs';

const [command, ...args] = process.argv.slice(2);

function labelDrawer(image) {
  const faces = fontIndex();
  const face = candidateFaces(faces, 'A0', 'Arial,Segoe UI,Helvetica,DejaVu Sans')[0];
  const cjkFace = candidateFaces(faces, '中', 'Microsoft YaHei,PingFang SC,Noto Sans SC')[0];
  return (text, x, y, size, rgb) => {
    const f = /[^\x00-\x7f]/.test(text) ? cjkFace : face;
    if (!f) return;
    const { alpha } = renderLine(f, text, size, 0, x, y, image.width, image.height);
    for (let i = 0; i < alpha.length; i++) {
      const a = alpha[i]; if (!a) continue;
      for (let c = 0; c < 3; c++) image.data[i * 4 + c] = image.data[i * 4 + c] * (1 - a) + rgb[c] * a;
    }
  };
}

function line(img, x0, y0, x1, y1, rgb, alpha = 1, width = 1) {
  for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(img.height - 1, Math.floor(y1) + width - 1); y++)
    for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(img.width - 1, Math.floor(x1) + width - 1); x++) {
      const k = (y * img.width + x) * 4;
      for (let c = 0; c < 3; c++) img.data[k + c] = img.data[k + c] * (1 - alpha) + rgb[c] * alpha;
    }
}

function rect(img, box, rgb, width) {
  const W = img.width, H = img.height;
  const x0 = box[0] * W, y0 = box[1] * H, x1 = (box[0] + box[2]) * W, y1 = (box[1] + box[3]) * H;
  line(img, x0, y0, x1, y0, rgb, 1, width); line(img, x0, y1, x1, y1, rgb, 1, width);
  line(img, x0, y0, x0, y1, rgb, 1, width); line(img, x1, y0, x1, y1, rgb, 1, width);
}

function prepare(input, work) {
  if (!input || !work) throw new Error('用法：prepare <图片> <工作目录>');
  work = resolve(work);
  mkdirSync(join(work, 'gen'), { recursive: true });
  const src = readImage(resolve(input));
  for (let i = 3; i < src.data.length; i += 4) src.data[i] = 255; // flatten: layers are rebuilt on an opaque canvas
  writePng(join(work, 'source.png'), src);
  const info = { width: src.width, height: src.height, aspect: +(src.width / src.height).toFixed(4), input: resolve(input) };
  writeFileSync(join(work, 'info.json'), JSON.stringify(info, null, 2));
  // grid helper for estimating normalised boxes
  const grid = { width: src.width, height: src.height, data: new Uint8ClampedArray(src.data) };
  const draw = labelDrawer(grid);
  const size = Math.max(12, Math.round(Math.min(src.width, src.height) * 0.022));
  for (let t = 1; t < 10; t++) {
    const x = src.width * t / 10, y = src.height * t / 10;
    line(grid, x, 0, x, src.height - 1, [255, 0, 80], 0.55);
    line(grid, 0, y, src.width - 1, y, [255, 0, 80], 0.55);
    draw('0.' + t, x + 3, 3, size, [255, 0, 80]);
    draw('0.' + t, 3, y + 3, size, [255, 0, 80]);
  }
  writePng(join(work, 'grid.png'), grid);
  const planPath = join(work, 'plan.json');
  if (!existsSync(planPath)) {
    writeFileSync(planPath, JSON.stringify({
      background: '去掉前景后背景应如何延续（材质、渐变、花纹、光照）',
      elements: [
        { id: 'product', kind: 'image', name: '主商品', box: [0.2, 0.3, 0.5, 0.45] },
        { id: 'title', kind: 'text', name: '主标题', text: '原文照抄', box: [0.1, 0.05, 0.8, 0.1], color: '#ffffff', fontFamily: 'Microsoft YaHei', fontStyle: 'bold' }
      ]
    }, null, 2));
  }
  console.log(JSON.stringify({ work, ...info, next: '查看 grid.png，编写 plan.json，然后运行 check-plan' }, null, 2));
}

function checkPlan(work) {
  work = resolve(work);
  const plan = readPlan(work);
  const src = readImage(join(work, 'source.png'));
  const img = { width: src.width, height: src.height, data: new Uint8ClampedArray(src.data) };
  const draw = labelDrawer(img);
  const colors = [[255, 40, 40], [40, 200, 40], [40, 120, 255], [255, 160, 0], [200, 0, 255], [0, 200, 200]];
  const size = Math.max(12, Math.round(Math.min(src.width, src.height) * 0.02));
  plan.elements.forEach((e, i) => {
    const c = colors[i % colors.length];
    const box = objectBox(e);
    if (e.shadowBox) {
      const [x, y] = e.shadowBox;
      rect(img, e.shadowBox, [160, 100, 240], 1);
      draw(`${i}:shadow`, x * src.width + 4, (y + e.shadowBox[3]) * src.height - size - 4, size, [160, 100, 240]);
    }
    rect(img, box, c, Math.max(2, Math.round(size / 8)));
    draw(`${i}:${e.id}`, box[0] * src.width + 4, box[1] * src.height + 4, size, c);
  });
  writePng(join(work, 'plan-preview.png'), img);
  const jobs = generationJobs(plan, src);
  // an existing image made with a different prompt (plan changed since) is stale
  let previous = [];
  try { previous = JSON.parse(readFileSync(join(work, 'gen', 'jobs.json'), 'utf8')); } catch { previous = []; }
  for (const j of jobs) {
    const old = previous.find(o => o.id === j.id);
    j.stale = existsSync(join(work, j.file)) && !!old && old.prompt !== j.prompt;
  }
  const md = ['# 需要生成的图片', '', '每一张都以 source.png 作为输入图（图生图/编辑），输出 PNG，按下面的文件名保存到工作目录。提示词也单独存放在 gen/prompts/<id>.txt。', ''];
  for (const j of jobs) {
    md.push(`## ${j.file}${j.stale ? '（已存在但提示词已变，需重新生成）' : existsSync(join(work, j.file)) ? '（已存在）' : ''}`, '');
    if (j.keyColor) md.push(`背景键控色：${j.keyColor}${j.keyConflict > 0.05 ? `（注意：物件里约 ${(j.keyConflict * 100).toFixed(0)}% 的像素接近这个颜色）` : ''}`, '');
    md.push('```text', j.prompt, '```', '');
  }
  writeFileSync(join(work, 'gen', 'PROMPTS.md'), md.join('\n'));
  writeFileSync(join(work, 'gen', 'jobs.json'), JSON.stringify(jobs.map(({ stale, ...j }) => j), null, 2));
  mkdirSync(join(work, 'gen', 'prompts'), { recursive: true });
  for (const j of jobs) writeFileSync(join(work, 'gen', 'prompts', j.id + '.txt'), j.prompt);
  const missing = jobs.filter(j => !existsSync(join(work, j.file))).map(j => j.file);
  console.log(JSON.stringify({ ok: true, elements: plan.elements.length, preview: join(work, 'plan-preview.png'), prompts: join(work, 'gen', 'PROMPTS.md'),
    jobs: jobs.map(j => ({ id: j.id, out: join(work, j.file), promptFile: join(work, 'gen', 'prompts', j.id + '.txt'), keyColor: j.keyColor, exists: existsSync(join(work, j.file)), stale: j.stale })), missing, stale: jobs.filter(j => j.stale).map(j => j.file) }, null, 2));
}

async function main() {
  switch (command) {
    case 'prepare': return prepare(args[0], args[1]);
    case 'check-plan': return checkPlan(args[0]);
    case 'build': {
      const work = resolve(args[0]);
      const m = await buildLayers(work);
      console.log(JSON.stringify({ layers: m.layers.map(l => l.name), qa: { recomposite: m.qa.recomposite, warnings: m.qa.warnings } }, null, 2));
      return;
    }
    case 'psd': {
      const work = resolve(args[0]);
      const out = resolve(args[1] || join(work, 'result.psd'));
      writePsd(work, out, { editableText: !args.includes('--raster-text') });
      console.log(JSON.stringify(verifyPsd(out, join(work, 'source.png'), { work }), null, 2));
      return;
    }
    case 'verify': return console.log(JSON.stringify(verifyPsd(resolve(args[0]), args[1] && resolve(args[1])), null, 2));
    case 'selftest': { const { selftest } = await import('./lib/selftest.mjs'); return selftest(args[0]); }
    default:
      console.log('用法：node psdsplit.mjs prepare|check-plan|build|psd|verify|selftest ...');
      process.exit(command ? 1 : 0);
  }
}

main().catch(error => { console.error('错误：' + (error?.message || error)); process.exit(1); });

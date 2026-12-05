// Prompt templates for the image model. Kept in one module so the Photoshop plugin
// can reuse the exact wording that was validated in Codex.
import { boxMask, readImage } from './raster.mjs';
import { objectBox } from './plan.mjs';

export const KEY_COLORS = [
  { hex: '#00FF00', name: '纯绿色' },
  { hex: '#FF00FF', name: '品红色' },
  { hex: '#0000FF', name: '纯蓝色' },
  { hex: '#00FFFF', name: '青色' },
  { hex: '#FF8000', name: '橙色' }
];

// Pick the key colour whose nearest object colour is farthest away (2nd percentile distance).
export function chooseKey(source, box) {
  const { width: W, height: H, data } = source;
  const m = boxMask(W, H, box, 0);
  const idx = [];
  for (let i = 0; i < W * H; i += 3) if (m[i] > 0.5) idx.push(i);
  let best = null;
  for (const key of KEY_COLORS) {
    const k = [1, 3, 5].map(i => parseInt(key.hex.slice(i, i + 2), 16));
    const d = Float32Array.from(idx, i => Math.hypot(data[i * 4] - k[0], data[i * 4 + 1] - k[1], data[i * 4 + 2] - k[2])).sort();
    const p2 = d.length ? d[Math.floor(d.length * 0.02)] : 255;
    const close = d.length ? d.findIndex(v => v >= 120) : 0;
    const conflict = d.length ? (close < 0 ? 1 : close / d.length) : 0;
    if (!best || p2 > best.p2) best = { ...key, p2, conflictShare: +conflict.toFixed(3) };
  }
  return best;
}

const intersects = (a, b) => a && b && a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
const label = e => e.kind === 'text' ? `文字「${e.text ?? e.name}」` : `「${e.name}」`;
const pct = v => Math.round(v * 100) + '%';
// position hint in words + percentages so the model keeps the object where it is
function where(box) {
  if (!box) return '';
  const cx = box[0] + box[2] / 2, cy = box[1] + box[3] / 2;
  const h = cx < 0.36 ? '左' : cx > 0.64 ? '右' : '中';
  const v = cy < 0.36 ? '上' : cy > 0.64 ? '下' : '中';
  const area = h === '中' && v === '中' ? '中央' : (v === '中' ? '' : (v === '上' ? '上' : '下')) + (h === '中' ? '方' : h === '左' ? '左' : '右') + (v === '中' ? '侧' : '');
  return `它位于画面${area}，大约占据横向 ${pct(box[0])}–${pct(box[0] + box[2])}、纵向 ${pct(box[1])}–${pct(box[1] + box[3])} 的范围。`;
}

export function backgroundPrompt(plan) {
  const removed = plan.elements.map(label).join('、');
  return [
    '这是一张平面设计稿（海报/电商主图）。请输出同一画面的“干净背景”版本。',
    `完全移除这些前景元素以及它们的投影、发光和描边：${removed}。画面上其他任何文字、标志、价格标签也一并移除。`,
    '被移除的位置，按周围背景的材质、纹理、花纹、渐变、光照和透视自然延续补全，不留痕迹、不糊。',
    '严格保持原图的画幅比例、构图和机位：背景中保留下来的内容（底色、场景、装饰底纹）位置、大小、颜色都不变。',
    '不要新增任何物体或文字，不要重新设计，不要裁切、缩放或改变视角。',
    plan.background ? `背景说明：${plan.background}` : ''
  ].filter(Boolean).join('\n');
}

export function objectPrompt(plan, index, key) {
  const e = plan.elements[index];
  const occluders = plan.elements.slice(index + 1).filter(o => intersects(objectBox(o), objectBox(e)) && o.parentIndex !== index && o.parent !== e.id);
  const children = plan.elements.filter((o, j) => j !== index && (o.parentIndex === index || o.parent === e.id));
  return [
    `这是一张平面设计稿。请只保留其中的${label(e)}这一个物件本体，把画面里其他所有内容（背景、文字、其他物件，以及所有投影和倒影，包括这个物件自己投在地面/背景上的影子）全部替换成${key.name}（${key.hex}）纯色背景：完全平涂，没有渐变、阴影、纹理或噪点。`,
    where(objectBox(e)) + '这个物件必须保持在原图中完全相同的位置、大小、角度、颜色和外观。不要居中，不要放大缩小，不要重画成别的样子。物件上的镂空/缝隙处也填成纯色背景。',
    occluders.length ? `它被${occluders.map(label).join('、')}挡住了一部分：去掉这些遮挡物，按物件自身的形状、结构、材质、图案和光照把被挡住的部分补完整。${e.restore || ''}` : '',
    children.length ? `物件表面的${children.map(label).join('、')}会另外做成可编辑图层：请把它们从物件表面去掉，并补全下面干净的表面材质。` : '',
    `物件本身不要出现${key.name}。输出与原图相同的画幅比例。`
  ].filter(Boolean).join('\n');
}

export function generationJobs(plan, source) {
  const jobs = [{ id: 'background', file: 'gen/background.png', prompt: backgroundPrompt(plan) }];
  plan.elements.forEach((e, i) => {
    if (e.kind === 'text' || e.generate === false) return;
    const key = e.keyColor ? { hex: e.keyColor, name: e.keyColor } : chooseKey(source, objectBox(e));
    jobs.push({ id: e.id, file: e.gen || `gen/${e.id}.png`, keyColor: key.hex, keyConflict: key.conflictShare, prompt: objectPrompt(plan, i, key) });
  });
  return jobs;
}

export function loadSource(work) { return readImage(work + '/source.png'); }

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const objectBox = element => element.kind === 'text' ? element.box : (element.objectBox ?? element.box);

function validBox(box) {
  return Array.isArray(box) && box.length === 4 &&
    box.every(v => Number.isFinite(v) && v >= 0 && v <= 1) &&
    box[2] > 0 && box[3] > 0 && box[0] + box[2] <= 1.001 && box[1] + box[3] <= 1.001;
}

export function readPlan(work) {
  const plan = JSON.parse(readFileSync(join(work, 'plan.json'), 'utf8'));
  if (!Array.isArray(plan?.elements) || !plan.elements.length) throw new Error('elements 必须是非空数组（从后到前）。');
  const errors = [], ids = new Set();
  for (const [i, e] of plan.elements.entries()) {
    const where = `elements[${i}]${e?.id ? '(' + e.id + ')' : ''}`;
    if (!e || typeof e !== 'object') { errors.push(`${where} 不是对象。`); continue; }
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(e.id || '')) errors.push(`${where} 缺少 id（英文/数字/下划线）。`);
    if (ids.has(e.id)) errors.push(`${where} id 重复。`);
    ids.add(e.id);
    if (e.id === 'background') errors.push(`${where} id 不能叫 background（保留给背景）。`);
    if (!['image', 'shape', 'text'].includes(e.kind)) errors.push(`${where} kind 只能是 image / shape / text。`);
    for (const field of ['box', 'objectBox', 'shadowBox']) {
      if (e[field] !== undefined && !validBox(e[field]))
        errors.push(`${where} ${field} 必须是画布内的 [x, y, w, h]，0–1 之间的小数。`);
    }
    if (!objectBox(e)) errors.push(`${where} 缺少 ${e.kind === 'text' ? 'box' : 'objectBox 或 box'}。`);
    if (e.kind !== 'text') continue;
    if (e.objectBox !== undefined || e.shadowBox !== undefined) errors.push(`${where} 文字层只使用 box。`);
    if (typeof e.text !== 'string' || !e.text.trim()) errors.push(`${where} 文字层需要 text（照抄原文，单行）。`);
    if (/\n/.test(e.text || '')) errors.push(`${where} 文字层一行一个元素，不要换行。`);
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return plan;
}

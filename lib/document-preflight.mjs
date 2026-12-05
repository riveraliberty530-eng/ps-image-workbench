import { WorkbenchError } from './service-utils.mjs';

const pageSize = 160;
const maxLayers = 6400;
const maxOverlapDetails = 10000;
const pixelContent = new Set(['normal', 'text', 'smartobject', 'solidfill', 'gradientfill', 'patternfill']);

export function inspectLayerLayout(document, layers, partial = false) {
  const groups = new Map();
  const findings = [];
  const previewWidth = Math.min(375, document.width);
  let textCount = 0;
  let overlapCount = 0;
  const visibleTextBoxes = [];
  for (const layer of layers) {
    const parent = groups.get(layer.parentId);
    const visible = layer.visible !== false && layer.opacity !== 0 && (!parent || parent.visible);
    if (layer.kind === 'group') {
      groups.set(layer.id, {visible, path:[...(parent?.path ?? []), layer.name]});
      continue;
    }
    if (!visible) continue;
    const isText = layer.kind === 'text';
    if (isText) textCount++;
    if (!pixelContent.has(layer.kind) || !Array.isArray(layer.bounds) ||
        layer.bounds.length !== 4 || !layer.bounds.every(Number.isFinite)) continue;
    const [left, top, right, bottom] = layer.bounds;
    if (right <= left || bottom <= top) continue;
    const report = (code, message) => findings.push({
      code, layerId:layer.id, layerName:layer.name, groupPath:parent?.path ?? [], message,
      ...(isText && layer.text && {sampleText:layer.text.slice(0,60)})
    });
    if (right <= 0 || bottom <= 0 || left >= document.width || top >= document.height) {
      report('outside-canvas', '整层位于画布外。检查导出时是否需要保留它。');
      continue;
    }
    // Photography and backgrounds often intentionally extend past the trim.
    // Flag partial clipping only on editable type.
    if (!isText) continue;
    const edges = [[-left,'左'],[-top,'上'],[right-document.width,'右'],[bottom-document.height,'下']]
      .filter(([excess]) => excess >= 1).map(([excess, side]) => side + '侧 ' + Math.round(excess) + ' px');
    if (edges.length) report('text-clipped', '文字边界超出画布' + edges.join('、') + '。请确认裁切符合设计。');
    const bounds = [Math.max(0,left), Math.max(0,top), Math.min(document.width,right), Math.min(document.height,bottom)];
    visibleTextBoxes.push({layer, bounds, area:(bounds[2]-bounds[0])*(bounds[3]-bounds[1]), path:parent?.path ?? []});
    // Use the measured glyph bounds. Font point size alone misses transformed type;
    // a multiline paragraph's overall height does not measure one line.
    if (typeof layer.text !== 'string' || !layer.text.trim() || /[\r\n\u0003]/.test(layer.text)) continue;
    const projectedHeight = (bottom - top) * previewWidth / document.width;
    if (projectedHeight < 10) {
      report('small-type', '按 ' + previewWidth + ' px 宽预览，这行文字约高 ' +
        (Math.round(projectedHeight * 10) / 10) + ' px。请核对小图可读性。');
    }
  }
  for (let i = 0; i < visibleTextBoxes.length; i++) {
    const a = visibleTextBoxes[i];
    for (let j = i + 1; j < visibleTextBoxes.length; j++) {
      const b = visibleTextBoxes[j];
      const ox = Math.min(a.bounds[2], b.bounds[2]) - Math.max(a.bounds[0], b.bounds[0]);
      const oy = Math.min(a.bounds[3], b.bounds[3]) - Math.max(a.bounds[1], b.bounds[1]);
      if (ox < 8 || oy < 8) continue;
      if (ox * oy < Math.min(a.area, b.area) * 0.35) continue;
      overlapCount++;
      // A stack of 6,400 coincident text layers has over 20 million pairs.
      if (overlapCount <= maxOverlapDetails) findings.push({
        code:'text-overlap', layerId:b.layer.id, layerName:b.layer.name, groupPath:b.path,
        relatedLayerId:a.layer.id, relatedLayerName:a.layer.name,
        message:'文字与「' + a.layer.name + '」存在明显重叠遮挡，请检查层级与行距排版。',
        ...(b.layer.text && {sampleText:b.layer.text.slice(0,60)})
      });
    }
  }
  const coverage = (partial ? '已检查前 ' : '已检查 ') + layers.length + ' 个图层，其中可见文字层 ' + textCount + ' 个。';
  const omittedOverlaps = Math.max(0, overlapCount - maxOverlapDetails);
  return {document, layerCount:layers.length, textCount, partial, findings, omittedOverlaps,
    summary:coverage + (findings.length ? '有 ' + (findings.length + omittedOverlaps) + ' 处值得复核。' :
      '当前范围内未发现越界内容、明显文字重叠或过小的单行文字。') +
      (omittedOverlaps ? '文字重叠共 ' + overlapCount + ' 对，下方列出前 ' + maxOverlapDetails + ' 对。' : '')};
}

export async function preflightDocument(photoshop, major) {
  let page = await photoshop.inspectAgentDocument({major, includePreview:false, offset:0, limit:pageSize});
  if (page.documentId == null) throw new WorkbenchError(409, '请先在 Photoshop 打开要检查的文档。');
  if (!(page.width > 0 && page.height > 0)) throw new WorkbenchError(409, '无法读取画布尺寸，请重新检查。');
  const {pid, processStart, documentId, historyId, activeLayerId} = page;
  const target = {major, pid, processStart, documentId, historyId, activeLayerId};
  const document = {name:page.name, width:page.width, height:page.height, resolution:page.resolution};
  const layers = [];
  for (;;) {
    if (!Array.isArray(page.layers) || page.layerOffset !== layers.length) {
      throw new WorkbenchError(409, '图层分页记录不完整，请重新检查。');
    }
    layers.push(...page.layers);
    const next = page.nextLayerOffset;
    if (next === null) return inspectLayerLayout(document, layers);
    if (!page.layers.length || next !== layers.length) throw new WorkbenchError(409, '图层分页发生变化，请重新检查。');
    if (layers.length >= maxLayers) return inspectLayerLayout(document, layers, true);
    page = await photoshop.inspectAgentDocument({major, target, includePreview:false, offset:next, limit:pageSize});
    if (Object.keys(target).some(key => page[key] !== target[key])) {
      throw new WorkbenchError(409, '检查期间文档或图层已切换，请重新检查当前画布。');
    }
  }
}

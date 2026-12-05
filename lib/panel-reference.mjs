import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { panelDocumentTarget, selectionReferencePng } from './photoshop.mjs';
import { supportedPhotoshop } from './photoshop-versions.mjs';
import { WorkbenchError } from './service-utils.mjs';

export async function capturePanelReference(photoshop, dataDirectory, { major, scope = 'auto', expectedTarget }) {
  if (!supportedPhotoshop(major) || !['auto', 'layer', 'selection', 'layerSelection'].includes(scope)) {
    throw new WorkbenchError(400, '请选择 Photoshop 版本和参考图来源。');
  }
  const state = await photoshop.photoshopStatus({ major });
  if (!state.connected || !state.document) throw new WorkbenchError(409, state.error || '请先在 Photoshop 打开文档。');
  const doc = state.document;
  const target = panelDocumentTarget(doc, expectedTarget);
  if (scope === 'auto') scope = state.hasSelection ? 'selection' : 'layer';
  if (['selection','layerSelection'].includes(scope) && !state.hasSelection) throw new WorkbenchError(409, '请先在 Photoshop 建立选区。');
  const base = join(dataDirectory, 'reference-preview');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'capture-'));
  try {
    const snapshot = await photoshop.capturePhotoshop({ scope, directory, major, expectedTarget:target });
    const source = await readFile(snapshot.inputPath);
    const image = scope === 'selection' ? selectionReferencePng(source, await readFile(snapshot.maskPath), snapshot.bounds) : source;
    if (image.length > 8 * 1024 * 1024) throw new WorkbenchError(413, '参考图超过 8 MiB，请缩小取图范围或导入压缩后的图片。');
    const name = scope === 'selection' ? doc.name + ' · 选区' : (doc.layerName || doc.name) +
      (scope === 'layerSelection' ? ' · 选区矩形' : '');
    return { scope, file: { name: name + '.png', mime: 'image/png', data: image.toString('base64') } };
  } catch (error) {
    if (String(error.code || '').startsWith('photoshop_')) throw new WorkbenchError(409, error.message);
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

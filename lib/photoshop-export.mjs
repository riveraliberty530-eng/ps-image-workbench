import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkbenchError } from './service-utils.mjs';

// Photoshop saves into a private directory. Only a completed render may claim
// a delivery filename, including when multiple Photoshop hosts export at once.
export async function savePhotoshopExport(photoshop, folder, prefix, title, options) {
  const stem = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 64) || '画布';
  const extension = options.format === 'jpeg' ? 'jpg' : 'png';
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  await mkdir(folder, { recursive: true });
  const staging = await mkdtemp(join(folder, '.pswb-export-'));
  const rendered = join(staging, 'render.' + extension);
  try {
    const result = await photoshop.exportPhotoshopDocument({ ...options, outputPath: rendered });
    if (result.documentId !== options.target.documentId) {
      throw new WorkbenchError(409, 'Photoshop 返回的文档与导出目标不一致，请重新读取画布。');
    }
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : '-' + n;
      const outputPath = join(folder, prefix + '-' + stem + '-' + stamp + suffix + '.' + extension);
      try {
        await copyFile(rendered, outputPath, constants.COPYFILE_EXCL);
        return { ...result, outputPath };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

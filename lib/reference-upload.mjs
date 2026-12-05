import { basename } from 'node:path';
import { completeImageType, extensions } from './images.mjs';
import { WorkbenchError } from './service-utils.mjs';

export const referenceByteLimit = 8 * 1024 * 1024;

export function decodeReferenceUpload(file, index = 0) {
  const data = typeof file?.data === 'string' ? file.data.replace(/^data:image\/[a-z]+;base64,/i, '') : '';
  if (!data || data.length > Math.ceil(referenceByteLimit / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new WorkbenchError(400, '每张参考图需要是 8 MiB 以内的 PNG、JPEG 或 WebP。');
  }
  const bytes = Buffer.from(data, 'base64');
  const mime = completeImageType(bytes);
  if (!mime) throw new WorkbenchError(400, '第 ' + (index + 1) + ' 张参考图格式无效或文件不完整，请重新选择图片。');
  if (bytes.length > referenceByteLimit) throw new WorkbenchError(400, '每张参考图最多 8 MiB。');
  const originalName = basename(typeof file.name === 'string' ? file.name.trim() : '').replace(/[\r\n]/g, '').slice(0, 100);
  return {name:originalName || 'reference-' + (index + 1) + '.' + extensions[mime], mime, bytes};
}

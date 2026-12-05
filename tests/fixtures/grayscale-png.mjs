import { deflateSync } from 'node:zlib';
import { pngChunk } from '../../lib/images.mjs';

export function grayscalePng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const pixels = deflateSync(Buffer.alloc((width + 1) * height));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', pixels), pngChunk('IEND', Buffer.alloc(0))]);
}

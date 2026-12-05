import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { pngChunk } from '../lib/images.mjs';
import { photoshopPixelHash, prepareSplitReconstruction, splitPreview } from '../lib/photoshop.mjs';
import { reconstructSplit } from '../lib/split-reconstruction.mjs';

test('a product against the edge of an opaque card can reveal the card without filling its transparent margin', async t => {
  const width = 64, height = 48;
  function render(showProduct, missingPixel = false) {
    const stride = width * 4 + 1;
    const rows = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) for (let x = 16; x < width; x++) {
      if (missingPixel && x === 22 && y === 21) continue;
      const product = showProduct && x < 40 && y >= 12 && y < 32;
      rows.set(product ? [180,35,65,255] : [210,200,171,255], y * stride + 1 + x * 4);
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))]);
  }
  const directory = await mkdtemp(join(tmpdir(), 'pswb-card-edge-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const source = {bytes:render(true)}, inputPath = join(directory, 'input.png');
  await writeFile(inputPath, source.bytes);
  const parts = [{kind:'image', name:'边缘的包装盒', rectangle:true, box:[16/width,12/height,24/width,20/height]}];
  const masks = await prepareSplitReconstruction({snapshot:{inputPath, pixelHash:photoshopPixelHash(source.bytes)}, parts});
  const mask = splitPreview(masks.backgroundMask).rgba;
  assert.equal(mask[(21 * width + 15) * 4 + 3], 0, 'the image editor receives a context margin');
  const args = {source, parts, masks, directory, image:{model:'fixture'}, progress:async () => {}};
  await assert.rejects(reconstructSplit({...args, generateImage:async () => ({bytes:render(false, true)})}), /背景补图.*透明区域/);
  const plate = render(false);
  const result = await reconstructSplit({...args, generateImage:async () => ({bytes:plate})});
  assert.deepEqual(await readFile(result.backgroundPath), plate);
});

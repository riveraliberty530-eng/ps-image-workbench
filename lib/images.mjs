import { crc32, inflateSync } from 'node:zlib';

export function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(data, crc32(name)));
  return Buffer.concat([length, name, data, checksum]);
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngEnd = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
const jpegScan = Buffer.from([255, 218]);
const jpegEnd = Buffer.from([255, 217]);
const maximumPixels = 16_000_000;

export function imageType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

// Check the container boundaries before spending a generation request or publishing
// a result. Decoding arbitrary image pixels belongs to the image host.
export function completeImageType(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  const type = imageType(bytes);
  if (type === 'image/png') {
    if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
        !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return null;
    let hasData = false;
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(offset);
      if (offset + size + 12 > bytes.length) return null;
      const chunk = bytes.toString('ascii', offset + 4, offset + 8);
      if (chunk === 'IDAT' && size > 0) hasData = true;
      if (chunk === 'IEND') return hasData && bytes.subarray(offset, offset + 12).equals(pngEnd) ? type : null;
      offset += size + 12;
    }
    return null;
  }
  if (type === 'image/jpeg') {
    const scan = bytes.indexOf(jpegScan, 2);
    return scan >= 2 && bytes.indexOf(jpegEnd, scan + 4) >= 0 ? type : null;
  }
  if (type === 'image/webp' && bytes.length >= 20) {
    const end = bytes.readUInt32LE(4) + 8;
    const chunkEnd = bytes.readUInt32LE(16) + 20;
    return end <= bytes.length && chunkEnd > 20 && chunkEnd <= end &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16)) ? type : null;
  }
  return null;
}

export function rasterSize(bytes, type = completeImageType(bytes)) {
  if (type === 'image/png') return bytes.readUInt32BE(16) + 'x' + bytes.readUInt32BE(20);
  if (type === 'image/jpeg') {
    for (let offset = 2; offset + 4 <= bytes.length;) {
      if (bytes[offset++] !== 255) break;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker) && length >= 7) {
        return bytes.readUInt16BE(offset + 5) + 'x' + bytes.readUInt16BE(offset + 3);
      }
      offset += length;
    }
  }
  if (type === 'image/webp') {
    const chunk = bytes.toString('ascii',12,16), length = bytes.readUInt32LE(16);
    if (chunk === 'VP8X' && length >= 10) return (1 + bytes.readUIntLE(24,3)) + 'x' + (1 + bytes.readUIntLE(27,3));
    if (chunk === 'VP8L' && length >= 5 && bytes[20] === 0x2f) {
      const size = bytes.readUInt32LE(21);
      return (1 + (size & 0x3fff)) + 'x' + (1 + ((size >>> 14) & 0x3fff));
    }
    if (chunk === 'VP8 ' && length >= 10 && bytes.toString('hex',23,26) === '9d012a') {
      return (bytes.readUInt16LE(26) & 0x3fff) + 'x' + (bytes.readUInt16LE(28) & 0x3fff);
    }
  }
  return null;
}

function paeth(left, above, diagonal) {
  const estimate = left + above - diagonal;
  const a = Math.abs(estimate - left);
  const b = Math.abs(estimate - above);
  const c = Math.abs(estimate - diagonal);
  if (a <= b && a <= c) return left;
  return b <= c ? above : diagonal;
}

export function hasUsableAlpha(bytes) {
  if (imageType(bytes) !== 'image/png' || bytes.length < 33 || bytes.toString('ascii', 12, 16) !== 'IHDR') return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width * height > maximumPixels || bytes[24] !== 8 || bytes[28] !== 0) return false;
  const channels = ({ 4: 2, 6: 4 })[bytes[25]];
  if (!channels) return false;
  const compressed = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    if (offset + 12 + size > bytes.length) return false;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') compressed.push(bytes.subarray(offset + 8, offset + 8 + size));
    if (type === 'IEND') break;
    offset += size + 12;
  }
  const rowBytes = width * channels;
  const expected = (rowBytes + 1) * height;
  let data;
  try { data = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected }); }
  catch { return false; }
  if (data.length !== expected) return false;
  let hasTransparent = false;
  let hasVisible = false;
  let previous = Buffer.alloc(width);
  let row = Buffer.alloc(width);
  for (let y = 0; y < height; y++) {
    const start = y * (rowBytes + 1);
    const filter = data[start];
    if (filter > 4) return false;
    for (let x = 0; x < width; x++) {
      const left = x === 0 ? 0 : row[x - 1];
      const above = previous[x];
      const diagonal = x === 0 ? 0 : previous[x - 1];
      const correction = [0, left, above, Math.floor((left + above) / 2), paeth(left, above, diagonal)][filter];
      const alpha = (data[start + (x + 1) * channels] + correction) & 255;
      row[x] = alpha;
      hasTransparent ||= alpha === 0;
      hasVisible ||= alpha > 0;
      if (hasTransparent && hasVisible) return true;
    }
    [previous, row] = [row, previous];
  }
  return false;
}

import { deflateSync } from 'node:zlib';
import { pngChunk } from './images.mjs';

// Interpolate between the original background pixels on either side of each
// masked run. Endpoints outside the canvas use the only available sample.
function fillRuns(rgba, labels, rows, confidence, start, length, step, byteStart, byteStep, vertical) {
  let position = 0;
  let hasSample = false;
  while (position < length) {
    const index = start + position * step;
    if (!labels[index]) {
      if (!vertical) {
        const dst = byteStart + position * byteStep;
        for (let c = 0; c < 3; c++) rows[dst + c] = rgba[index * 4 + c];
      }
      hasSample = true;
      position++;
      continue;
    }
    const first = position;
    while (position < length && labels[start + position * step]) position++;
    if (first === 0 && position === length) break;
    const before = first > 0 ? first - 1 : position;
    const after = position < length ? position : before;
    const a = 4 * (start + before * step);
    const b = 4 * (start + after * step);
    const gap = Math.max(1, after - before);
    const red = rgba[b] - rgba[a], green = rgba[b + 1] - rgba[a + 1], blue = rgba[b + 2] - rgba[a + 2];
    // A pair of similar boundary samples is a better guide than one faraway
    // sample, or two samples separated by a strong colour edge.
    const contrast = Math.max(Math.abs(red), Math.abs(green), Math.abs(blue));
    const support = (before === after ? 0.25 : 1) / (1 + contrast / 16);
    for (let p = first; p < position; p++) {
      const i = start + p * step;
      const dst = byteStart + p * byteStep;
      const near = Math.min(Math.abs(p - before), Math.abs(after - p));
      const weight = support / (1 + near / 4);
      const mix = vertical ? weight / (confidence[i] + weight) : 1;
      const t = before === after ? 0 : (p - before) / gap;
      rows[dst] = Math.round(rows[dst] * (1 - mix) + (rgba[a] + red * t) * mix);
      rows[dst + 1] = Math.round(rows[dst + 1] * (1 - mix) + (rgba[a + 1] + green * t) * mix);
      rows[dst + 2] = Math.round(rows[dst + 2] * (1 - mix) + (rgba[a + 2] + blue * t) * mix);
      if (!vertical) confidence[i] = weight;
    }
  }
  return hasSample;
}

// An entire row and column can both be covered (e.g. an object cut by the
// canvas). Seed empty rows from neighbours so that their intersection still
// has an estimate. A genuine vertical background sample takes precedence.
function fillEmptyRows(rows, rowHasSample, stride) {
  let y = 0;
  while (y < rowHasSample.length) {
    if (rowHasSample[y]) { y++; continue; }
    const first = y;
    while (y < rowHasSample.length && !rowHasSample[y]) y++;
    const before = first > 0 ? first - 1 : y;
    const after = y < rowHasSample.length ? y : before;
    for (let row = first; row < y; row++) {
      const t = before === after ? 0 : (row - before) / (after - before);
      for (let byte = 1; byte < stride; byte++) {
        const left = rows[before * stride + byte], right = rows[after * stride + byte];
        rows[row * stride + byte] = Math.round(left + (right - left) * t);
      }
    }
  }
}

// Returns a full-canvas opaque RGB PNG for the bottom "推测背景" layer.
// The original artwork owns every visible pixel; predictions only replace the
// colours at labelled positions on this separate layer.
export function estimateSemanticBackground({width, height, rgba, labels, minKnownFraction = 0}) {
  const pixels = width * height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      labels?.length !== pixels || rgba?.length !== pixels * 4) throw new TypeError('补底像素或标签尺寸不匹配。');
  if (!Number.isFinite(minKnownFraction) || minKnownFraction < 0 || minKnownFraction > 1) {
    throw new RangeError('已知背景占比应在 0 到 1 之间。');
  }
  let known = 0;
  for (let i = 0; i < pixels; i++) {
    if (rgba[i * 4 + 3] !== 255) return null;
    if (!labels[i]) known++;
  }
  if (!known || known === pixels || known < pixels * minKnownFraction) return null;

  const stride = 1 + width * 3;
  const rows = Buffer.alloc(stride * height);
  const confidence = new Float32Array(pixels);
  const rowHasSample = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    rowHasSample[y] = fillRuns(rgba, labels, rows, confidence, y * width, width, 1, y * stride + 1, 3, false);
  }
  fillEmptyRows(rows, rowHasSample, stride);
  for (let x = 0; x < width; x++) {
    fillRuns(rgba, labels, rows, confidence, x, height, width, x * 3 + 1, stride, true);
  }
  // PNG Sub filtering is lossless and keeps smooth product backgrounds small.
  for (let y = 0; y < height; y++) {
    const start = y * stride;
    for (let i = start + stride - 1; i > start + 3; i--) rows[i] -= rows[i - 3];
    rows[start] = 1;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows, {level:1})), pngChunk('IEND', Buffer.alloc(0))]);
}

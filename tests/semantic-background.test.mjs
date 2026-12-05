import assert from 'node:assert/strict';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { estimateSemanticBackground } from '../lib/semantic-background.mjs';
import { completeImageType } from '../lib/images.mjs';

function source(width, height, color, label) {
  const rgba = Buffer.alloc(width * height * 4);
  const labels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    labels[i] = label(x, y);
    rgba.set(labels[i] ? [255,0,210] : color(x,y), i * 4);
    rgba[i * 4 + 3] = 255;
  }
  return {width,height,rgba,labels};
}

function readRgb(png) {
  assert.equal(completeImageType(png), 'image/png');
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  assert.deepEqual([...png.subarray(24,29)], [8,2,0,0,0]);
  const compressed = [];
  for (let offset = 8; offset < png.length; ) {
    const length = png.readUInt32BE(offset);
    if (png.toString('ascii',offset+4,offset+8) === 'IDAT') compressed.push(png.subarray(offset+8,offset+8+length));
    offset += 12 + length;
  }
  const data = inflateSync(Buffer.concat(compressed)), stride = width * 3 + 1;
  assert.equal(data.length, height*stride);
  for (let y=0; y<height; y++) {
    const row=y*stride;
    assert.equal(data[row],1);
    for (let i=row+4; i<row+stride; i++) data[i]+=data[i-3];
  }
  return (x,y)=>[...data.subarray(y*stride+1+x*3, y*stride+4+x*3)];
}

test('the estimated backing preserves all known colours and continues a gradient beneath different foreground labels', () => {
  const color=(x,y)=>[9+2*x+y, 70+x+2*y, 180-x-y];
  const input=source(40,32,color,(x,y)=> x>3 && x<34 && y>4 && y<26 ? (x<19 ? 1 : 2) : 0);
  const original=input.rgba.toString('hex');
  const read=readRgb(estimateSemanticBackground(input));
  for (let y=0;y<input.height;y++) for (let x=0;x<input.width;x++) {
    assert.deepEqual(read(x,y), color(x,y), 'pixel '+x+','+y);
  }
  assert.equal(input.rgba.toString('hex'), original);
});

test('runs touching the canvas and fully covered rows and columns receive background without reusing the foreground', () => {
  for (const [w,h] of [[17,8], [1,18], [19,1]]) {
    const input=source(w,h,()=>[54,96,143],(x,y)=>x||y ? 5 : 0);
    const read=readRgb(estimateSemanticBackground(input));
    for (let y=0;y<h;y++) for (let x=0;x<w;x++) assert.deepEqual(read(x,y),[54,96,143]);
  }
});

test('semi-transparent documents, empty masks, and insufficient background evidence produce no layer', () => {
  const input=source(14,10,()=>[31,73,97],(x,y)=>x&&y ? 1 : 0);
  assert.equal(estimateSemanticBackground({...input,minKnownFraction:0.8}),null);
  input.rgba[3]=254;
  assert.equal(estimateSemanticBackground(input),null);
  input.rgba[3]=255;
  input.labels.fill(0);
  assert.equal(estimateSemanticBackground(input),null);
  input.labels.fill(4);
  assert.equal(estimateSemanticBackground(input),null);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {deflateSync} from 'node:zlib';
import {pngChunk} from '../lib/images.mjs';
import {splitPreview} from '../lib/photoshop.mjs';
import {alignRepeatingBackground} from '../lib/repeating-background.mjs';
import {semanticEditMask} from '../lib/semantic-split.mjs';

function rgb(width, pixel, height=width) {
  const rows=Buffer.alloc(height*(width*3+1));
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
    const i=y*(width*3+1)+1+x*3;
    rows.set(pixel(x,y),i);
  }
  const h=Buffer.alloc(13);
  h.writeUInt32BE(width); h.writeUInt32BE(height,4);h[8]=8;h[9]=2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',h),
    pngChunk('IDAT',deflateSync(rows)),pngChunk('IEND',Buffer.alloc(0))]);
}
test('anchors repeated wallpaper to the original phase while retaining generated lighting',()=>{
  const width=256, grid=(x,y) => x%32===0 || y%32===0 ? 95 : x%8===0 || y%8===0 ? 155 : 195;
  const region=new Uint8Array(width*width);
  const source=rgb(width,(x,y)=>{
    if(x>70 && x<200 && y>65 && y<180) {region[y*width+x]=1;return [64,43,28];}
    if(y===84 && x>=46 && x<=52) return [66,43,29];
    return Array(3).fill(grid(x,y));
  });
  const generated=rgb(width,(x,y)=>Array(3).fill(grid(x+1,y+1)));
  const mask=semanticEditMask(region,width,width);
  const aligned=alignRepeatingBackground(source,generated,mask,splitPreview);
  assert.ok(aligned);
  const pixels=splitPreview(aligned).rgba;
  assert.ok(Math.abs(pixels[(128*width+128)*4]-95)<4);
  assert.ok(Math.abs(pixels[(129*width+129)*4]-195)<4);
  assert.ok(Math.abs(pixels[(84*width+51)*4]-195)<6);
  const flat=rgb(width,()=>[165,165,165]);
  assert.equal(alignRepeatingBackground(source,flat,mask,splitPreview),null);
  assert.equal(alignRepeatingBackground(flat,generated,mask,splitPreview),null);
});

test('a faint tint silhouette on a gradient studio background disappears for a same-aspect higher resolution plate',()=>{
  const width=192, height=128, region=new Uint8Array(width*height);
  const tone=(x,y)=>[Math.round(172+12*x+9*y),Math.round(147+7*x+18*y),Math.round(123+6*x+10*y)];
  const source=rgb(width,(x,y)=>{
    if (x>=61 && x<=133 && y>=28 && y<=94) {region[y*width+x]=1;return [47,36,65];}
    return tone(x/width,y/height);
  },height);
  const generated=rgb(288,(x,y)=>{
    const dx=x/288-.51, dy=y/192-.50;
    const tint=Math.round(5*Math.exp(-15*(dx*dx+dy*dy)));
    return tone(x/288,y/192).map(v=>v+tint);
  },192);
  const mask=semanticEditMask(region,width,height);
  const bytes=alignRepeatingBackground(source,generated,mask,splitPreview);
  assert.ok(bytes);
  const aligned=splitPreview(bytes);
  assert.deepEqual([aligned.width,aligned.height],[width,height]);
  for(let i=0;i<region.length;i++) if(region[i]) {
    const expected=tone((i%width)/width,Math.floor(i/width)/height);
    for(let c=0;c<3;c++) assert.ok(Math.abs(aligned.rgba[i*4+c]-expected[c])<=1);
  }
});

test('flat backdrop correction defers to real artwork, translucent borders and detail in the generated patch',()=>{
  const width=192, height=128, region=new Uint8Array(width*height);
  const source=fn=>rgb(width,(x,y)=>{
    if(x>=67 && x<122 && y>=40 && y<91) {region[y*width+x]=1;return [43,65,72];}
    return fn(x,y);
  },height);
  const tone=[183,167,145];
  const plain=source(()=>tone);
  const mask=semanticEditMask(region,width,height);
  const close=rgb(width,()=>[186,170,148],height);
  assert.ok(alignRepeatingBackground(plain,close,mask,splitPreview));
  for(const reference of [
    source((x,y)=>x===15 && y===18 ? [163,140,128] : tone),
    source((x,y)=>tone.map(v=>v+((x^y)&1)*2))
  ]) assert.equal(alignRepeatingBackground(reference,close,mask,splitPreview),null);
  const detail=rgb(width,(x,y)=>x===88 && y>=50 && y<=57 ? [179,163,141] : [186,170,148],height);
  assert.equal(alignRepeatingBackground(plain,detail,mask,splitPreview),null);
  const key=Buffer.alloc(6); tone.forEach((v,c)=>key.writeUInt16BE(v,c*2));
  const transparent=Buffer.concat([plain.subarray(0,33),pngChunk('tRNS',key),plain.subarray(33)]);
  assert.equal(alignRepeatingBackground(transparent,close,mask,splitPreview),null);
  assert.equal(alignRepeatingBackground(plain,rgb(192,()=>tone),mask,splitPreview),null);
});

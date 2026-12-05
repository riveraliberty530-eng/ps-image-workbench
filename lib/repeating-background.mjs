import { deflateSync } from 'node:zlib';
import { pngChunk } from './images.mjs';

// Detect both periods from untouched original pixels. Signed edge correlation
// distinguishes the repeat of a ruled grid from a similarly coloured wall.
function period(axis, points, edges, known, width, height) {
  const step = axis === 'x' ? 1 : width;
  const scores = [];
  const limit = Math.min(192, Math.floor((axis === 'x' ? width : height) / 4));
  for (let shift = 1; shift <= limit; shift++) {
    let xy = 0, xx = 0, yy = 0, pairs = 0;
    for (const pos of points) {
      const at = axis === 'x' ? pos % width : Math.floor(pos / width);
      if (at <= shift) continue;
      const other = pos - step * shift;
      if (!known[other] || !known[other-step] || !known[pos-step]) continue;
      const a = edges[pos], b = edges[other];
      xx += a*a; yy += b*b; xy += a*b; pairs++;
    }
    scores[shift] = pairs >= 220 && Math.min(xx, yy) > 9 * pairs ? xy / Math.sqrt(xx*yy) : 0;
  }
  const peak = Math.max(0, ...scores.slice(4));
  if (peak < 0.94) return 0;
  return scores.findIndex((score, n) => n >= 4 && score >= peak - 0.012 && scores[n-1] < score - 0.15);
}

function rgbPng(width, height, data) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc(height * (3*width+1));
  for (let y=0; y<height; y++) {
    const offset = y*(3*width+1);
    rows[offset]=1;
    for (let x=0; x<width; x++) {
      const i=(y*width+x)*3;
      for (let c=0; c<3; c++) rows[offset+1+x*3+c] = data[i+c] - (x ? data[i+c-3] : 0);
    }
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),pngChunk('IHDR',header),
    pngChunk('IDAT',deflateSync(rows,{level:2})),pngChunk('IEND',Buffer.alloc(0))]);
}

// On a studio sweep, even a three-level tint shift can reveal a silhouette.
// Fit RGB planes to original background samples and validate the entire
// observed surface before using them to register the generated clean plate.
function smoothStudioPlate(original, known, points, width, height, generated, decode) {
  if (points.length < 640) return null;
  const quadrants = [0,0,0,0], mean = [0,0,0,0,0];
  for (const p of points) {
    const x=p%width/width, y=Math.floor(p/width)/height;
    quadrants[Number(x>=.5)+2*Number(y>=.5)]++;
    mean[0]+=x; mean[1]+=y;
    for (let c=0;c<3;c++) mean[2+c]+=original[p*4+c];
  }
  if (Math.min(...quadrants) < points.length*.05) return null;
  for (let i=0;i<mean.length;i++) mean[i]/=points.length;
  const xr=[0,0,0], yr=[0,0,0];
  let xx=0, yy=0, xy=0;
  for (const p of points) {
    const x=p%width/width-mean[0], y=Math.floor(p/width)/height-mean[1];
    xx+=x*x; yy+=y*y; xy+=x*y;
    for (let c=0;c<3;c++) {
      const v=original[p*4+c]-mean[2+c];
      xr[c]+=x*v; yr[c]+=y*v;
    }
  }
  const determinant=xx*yy-xy*xy;
  if (determinant <= xx*yy*.05 || xx<=0 || yy<=0) return null;
  const dx=xr.map((v,c)=>(v*yy-yr[c]*xy)/determinant);
  const dy=yr.map((v,c)=>(v*xx-xr[c]*xy)/determinant);
  const base=dx.map((v,c)=>mean[2+c]-v*mean[0]-dy[c]*mean[1]);
  for (let c=0;c<3;c++) { dx[c]/=width; dy[c]/=height; }
  // A subtle printed mark or actual texture in even a small exposed area
  // invalidates this model. Never replace it with an estimated gradient.
  function agrees(p) {
    const x=p%width, y=Math.floor(p/width);
    for (let c=0;c<3;c++) {
      if (Math.abs(original[p*4+c]-(base[c]+dx[c]*x+dy[c]*y))>.85) return false;
    }
    return true;
  }
  if (!points.every(agrees)) return null;
  let knownCount=0;
  for (let i=0;i<known.length;i++) if (known[i]) {
    if (!agrees(i)) return null;
    knownCount++;
  }
  if (knownCount < known.length*.18 || knownCount===known.length) return null;
  const plate=decode(generated);
  // At the provider's original resolution look for competing geometry or
  // texture. Resampling first can hide a fine line supplied by the model.
  for (let y=0;y<plate.height;y++) for (let x=0;x<plate.width;x++) {
    const i=(y*plate.width+x)*4;
    if (plate.rgba[i+3]!==255) return null;
    const sx=(x+.5)*width/plate.width-.5, sy=(y+.5)*height/plate.height-.5;
    for (let c=0;c<3;c++) {
      const v=plate.rgba[i+c];
      if (Math.abs(v-(base[c]+dx[c]*sx+dy[c]*sy))>12 ||
          (x && Math.abs(v-plate.rgba[i-4+c]-dx[c]*width/plate.width)>5) ||
          (y && Math.abs(v-plate.rgba[i-4*plate.width+c]-dy[c]*height/plate.height)>5)) return null;
    }
  }
  const output=Buffer.alloc(known.length*3);
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const i=(y*width+x)*3;
    for (let c=0;c<3;c++) output[i+c]=Math.max(0,Math.min(255,Math.round(base[c]+dx[c]*x+dy[c]*y)));
  }
  return rgbPng(width,height,output);
}

// In a repeated print the image model may return crisp lines displaced by a few
// pixels. Anchor their phase to the original and keep the model's broad shading.
export function alignRepeatingBackground(source, generated, mask, decode) {
  if (![source,generated,mask].every(b => b?.length > 33 && b.toString('ascii',12,16)==='IHDR' &&
      b[24]===8 && [2,6].includes(b[25]) && b[28]===0)) return null;
  const width=source.readUInt32BE(16), height=source.readUInt32BE(20), length=width*height;
  const gw=generated.readUInt32BE(16), gh=generated.readUInt32BE(20);
  if (!mask.subarray(16,24).equals(source.subarray(16,24)) || Math.min(width,height)<128 ||
      length>4_100_000 || !gw || !gh || gw*gh>4_100_000 || Math.abs(gw/gh/(width/height)-1)>.005) return null;
  const original=decode(source).rgba, alpha=decode(mask).rgba;
  const known=new Uint8Array(length), edgesX=new Int16Array(length), edgesY=new Int16Array(length);
  const luma = i => (original[i*4]*2+original[i*4+1]*5+original[i*4+2]) >> 3;
  for(let i=0;i<length;i++) {
    if(original[i*4+3]!==255) return null;
    known[i]=alpha[i*4+3]===255 ? 1 : 0;
    const color=luma(i);
    if(i%width) edgesX[i]=color-luma(i-1);
    if(i>=width) edgesY[i]=color-luma(i-width);
  }
  const points=[];
  let random=12345;
  for(let i=0;i<16000 && points.length<3200;i++) {
    random=(Math.imul(1664525,random)+1013904223)>>>0;
    const pos=Math.floor(random/4294967296*length);
    if(known[pos] && pos%width && pos>=width) points.push(pos);
  }
  const studio=smoothStudioPlate(original,known,points,width,height,generated,decode);
  if (studio) return studio;
  if (gw!==width || gh!==height) return null;
  const px=period('x',points,edgesX,known,width,height);
  if(px<4) return null;
  const py=period('y',points,edgesY,known,width,height);
  if(py<4) return null;
  const phaseCount=px*py, sums=new Float64Array(phaseCount*3), counts=new Uint32Array(phaseCount);
  function phase(i) {return (Math.floor(i/width)%py)*px + i%width%px;}
  for(let i=0;i<length;i++) if(known[i]) {
    const k=phase(i); counts[k]++;
    for(let c=0;c<3;c++) sums[k*3+c]+=original[i*4+c];
  }
  for(let k=0;k<phaseCount;k++) {
    if(counts[k]<5) return null;
    for(let c=0;c<3;c++) sums[k*3+c]/=counts[k];
  }
  let predictable=0;
  for(const i of points) {
    const k=phase(i)*3;
    if ([0,1,2].every(c=>Math.abs(original[i*4+c]-sums[k+c])<12)) predictable++;
  }
  if(predictable < points.length*0.97) return null;
  const result=decode(generated).rgba, output=Buffer.alloc(length*3);
  for(let i=0;i<length;i++) if(result[i*4+3]!==255) return null;
  let matched=0, checked=0, referenceEdges=0, modelEdges=0;
  for(let n=0;n<18000 && checked<2400;n++) {
    random=(Math.imul(1664525,random)+1013904223)>>>0;
    const i=Math.floor(random/4294967296*length);
    if(known[i] || !i || !(i%width) || i<width || known[i-1] || known[i-width]) continue;
    const k=phase(i)*3;
    if ([0,1,2].every(c=>Math.abs(result[i*4+c]-sums[k+c])<48)) matched++;
    for(const j of [i-1,i-width]) {
      modelEdges+=Math.abs(result[i*4+1]-result[j*4+1]);
      referenceEdges+=Math.abs(sums[k+1]-sums[phase(j)*3+1]);
    }
    checked++;
  }
  if(checked<120 || matched<checked*0.87 || modelEdges<referenceEdges*0.25 || modelEdges>referenceEdges*4) return null;
  // One-period box averaging removes any displaced repetition in the model
  // result while retaining local gradients at scales larger than the tile.
  const stride=width+1, integral=new Float64Array(stride*(height+1));
  for(let c=0;c<3;c++) {
    let templateMean=0;
    for(let k=0;k<phaseCount;k++) templateMean+=sums[k*3+c]/phaseCount;
    let modelBias=0;
    for(const i of points) modelBias+=result[i*4+c]-original[i*4+c];
    modelBias/=points.length;
    for(let y=0;y<height;y++) {
      let sum=0;
      for(let x=0;x<width;x++) {
        sum+=result[(y*width+x)*4+c];
        integral[(y+1)*stride+x+1]=sum+integral[y*stride+x+1];
      }
    }
    for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
      const i=y*width+x;
      // The complete clean plate also guides edge ownership. Copying predicted
      // background pixels from the source here would copy missed foreground
      // fragments into the comparison. Photoshop preserves known pixels separately.
      const x0=Math.max(0,Math.min(width-px,x-(px>>1))), y0=Math.max(0,Math.min(height-py,y-(py>>1)));
      const x1=x0+px,y1=y0+py;
      const mean=(integral[y1*stride+x1]-integral[y1*stride+x0]-integral[y0*stride+x1]+integral[y0*stride+x0])/phaseCount;
      const tone=Math.max(-16,Math.min(16,mean-modelBias-templateMean));
      output[i*3+c]=Math.round(Math.max(0,Math.min(255,sums[phase(i)*3+c]+tone)));
    }
  }
  return rgbPng(width,height,output);
}

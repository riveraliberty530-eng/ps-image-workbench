// Turn the visual model's layout into disjoint masks on the captured pixels.
// Background ownership stays at zero. Higher layers take precedence on overlaps.
import { deflateSync } from 'node:zlib';
import { pngChunk } from './images.mjs';

const distance = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

function surroundingColor(rgba, width, height, left, top, right, bottom) {
  const samples = [], bins = new Map();
  function sample(x, y) {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const k = (y * width + x) * 4;
    if (rgba[k + 3] < 250) return;
    const color = [rgba[k], rgba[k + 1], rgba[k + 2]];
    const bin = ((color[0] >> 4) << 8) + ((color[1] >> 4) << 4) + (color[2] >> 4);
    samples.push(color);
    const group = bins.get(bin) || [];
    group.push(color);
    bins.set(bin, group);
  }
  const step = Math.max(1, Math.ceil((right - left + bottom - top) / 256));
  for (let x = left; x < right; x += step) { sample(x, top - 1); sample(x, bottom); }
  for (let y = top; y < bottom; y += step) { sample(left - 1, y); sample(right, y); }
  const largest = [...bins.values()].sort((a, b) => b.length - a.length)[0];
  if (!largest) return null;
  const rgb = [0, 1, 2].map(i => Math.round(largest.reduce((s, c) => s + c[i], 0) / largest.length));
  const errors = samples.map(c => distance(rgb, c)).sort((a, b) => a - b);
  if (errors[Math.floor(errors.length * 0.50)] > 15) return null;
  return { rgb, threshold: Math.max(3, Math.min(18, errors[Math.floor(errors.length * 0.75)] + 3)),
    plain: errors[Math.floor(errors.length * 0.90)] <= 2 };
}

function paintPolygon(mask, polygon, width, height, left, top, w, h, value) {
  const points = polygon.map(([x, y]) => [x * width - left, y * height - top]);
  for (let y = 0; y < h; y++) {
    const cy = y + 0.5, edges = [];
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[j], b = points[i];
      if ((a[1] > cy) !== (b[1] > cy)) edges.push(a[0] + (cy - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
    }
    edges.sort((a, b) => a - b);
    for (let i = 0; i + 1 < edges.length; i += 2) {
      const start = Math.max(0, Math.ceil(edges[i] - 0.5));
      const end = Math.min(w, Math.ceil(edges[i + 1] - 0.5));
      if (end > start) mask.fill(value, y * w + start, y * w + end);
    }
  }
}

function cutBackground(mask, similar, w, h) {
  // Peel similar colours only when connected to the outside of an object.
  // This keeps e.g. white details on a bag photographed against a white wall.
  const queue = new Int32Array(mask.length);
  let head = 0, tail = 0;
  function seed(i) {
    if (mask[i] && similar[i]) { mask[i] = 0; queue[tail++] = i; }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i] || !similar[i]) continue;
      if (!x || !y || x + 1 === w || y + 1 === h ||
          (!mask[i - 1] && !similar[i - 1]) || (!mask[i + 1] && !similar[i + 1]) ||
          (!mask[i - w] && !similar[i - w]) || (!mask[i + w] && !similar[i + w])) seed(i);
    }
  }
  while (head < tail) {
    const i = queue[head++], x = i % w;
    if (x) seed(i - 1);
    if (x + 1 < w) seed(i + 1);
    if (i >= w) seed(i - w);
    if (i + w < mask.length) seed(i + w);
  }
}

function hasRectangleEdges(rgba, width, height, left, top, right, bottom, rectangle) {
  // Check both sides of the predicted border. A loose rectangle placed on a
  // textured wall typically varies just as much along the wall as across it.
  const inset = Math.max(1, Math.min(4, Math.round(Math.min(right - left, bottom - top) / 32)));
  const sides = [
    [left, top, 0, 1, 1, 0, bottom - top], [right - 1, top, 0, 1, -1, 0, bottom - top],
    [left, top, 1, 0, 0, 1, right - left], [left, bottom - 1, 1, 0, 0, -1, right - left]
  ];
  let supported = 0, visibleSides = 0;
  function colour(x, y) {
    if (x < 0 || y < 0 || x >= width || y >= height) return null;
    const offset = (y * width + x) * 4;
    return rgba.subarray(offset, offset + 4);
  }
  const borderDifference = (a,b) => Math.max(Math.abs(a[3] - b[3]), distance(a,b) * Math.min(a[3], b[3]) / 255);
  for (const [leftX, topY, alongX, alongY, normalX, normalY, length] of sides) {
    let measured = 0, strong = 0;
    for (let sample = 1; sample <= 12; sample++) {
      const along = Math.floor(length * (0.08 + sample * 0.84 / 13));
      const x = leftX + alongX * along, y = topY + alongY * along;
      const normalSample = step => colour(x + normalX * inset * step, y + normalY * inset * step);
      const inside = normalSample(1), outside = normalSample(-1);
      const innerSample = normalSample(2), outerSample = normalSample(-2);
      if (!inside || !outside || !innerSample || !outerSample) continue;
      measured++;
      const sameSideDifference = Math.max(borderDifference(inside, innerSample), borderDifference(outside, outerSample));
      if (borderDifference(inside, outside) > Math.max(20, sameSideDifference * 1.4 + 6)) strong++;
    }
    if (measured >= 5) {
      visibleSides++;
      if (strong >= measured * 0.65) supported++;
    }
  }
  return supported >= 3 || (rectangle && supported >= 2 && supported === visibleSides);
}

// Maximum in a square neighbourhood, in two linear passes. The padded mask is
// guidance for the image model only; the visible PSD always uses the original ownership.
function dilate(mask, width, height, radius) {
  const horizontal = new Uint8Array(mask.length);
  const result = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    const start = y * width;
    let count = 0;
    for (let i = 0; i < Math.min(radius, width); i++) count += mask[start + i];
    for (let x = 0; x < width; x++) {
      if (x + radius < width) count += mask[start + x + radius];
      horizontal[start + x] = count > 0 ? 1 : 0;
      if (x >= radius) count -= mask[start + x - radius];
    }
  }
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let y = 0; y < Math.min(radius, height); y++) count += horizontal[y * width + x];
    for (let y = 0; y < height; y++) {
      if (y + radius < height) count += horizontal[(y + radius) * width + x];
      result[y * width + x] = count > 0 ? 1 : 0;
      if (y >= radius) count -= horizontal[(y - radius) * width + x];
    }
  }
  return result;
}

function fitContour(region, part, rgba, width, height) {
  const radius = Math.min(12, Math.max(1, Math.round(Math.min(region.w, region.h) * 0.025)));
  const pad = radius * 3;
  const left = Math.max(0, region.left - pad), top = Math.max(0, region.top - pad);
  const w = Math.min(width, region.left + region.w + pad) - left;
  const h = Math.min(height, region.top + region.h + pad) - top;
  const initial = new Uint8Array(w * h);
  for (let y = 0; y < region.h; y++) {
    initial.set(region.mask.subarray(y * region.w, (y + 1) * region.w), (region.top - top + y) * w + region.left - left);
  }
  const outer = dilate(initial, w, h, radius);
  const nearOutside = dilate(initial.map(value => 1 - value), w, h, radius);
  const fitted = initial.slice();
  const offsets = [[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[-1,1],[1,-1],[1,1]];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!outer[i] || !nearOutside[i]) continue;
    const k = ((top + y) * width + left + x) * 4;
    if (!rgba[k + 3]) { fitted[i] = 0; continue; }
    let foreground = 256, background = 256;
    for (const [dx, dy] of offsets) {
      for (const step of [radius + 1, radius * 2 + 1]) {
        const sx = x + dx * step, sy = y + dy * step;
        if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
        const j = sy * w + sx;
        if (outer[j] && nearOutside[j]) continue;
        const other = ((top + sy) * width + left + sx) * 4;
        if (rgba[other + 3] < 240) continue;
        const diff = Math.max(Math.abs(rgba[k] - rgba[other]), Math.abs(rgba[k+1] - rgba[other+1]),
          Math.abs(rgba[k+2] - rgba[other+2]));
        if (initial[j]) foreground = Math.min(foreground, diff);
        else background = Math.min(background, diff);
      }
    }
    // Snap only when both sides have trustworthy interior/exterior samples and
    // one matches distinctly better. Ambiguous texture keeps the visual plan.
    if (foreground === 256 || background === 256) continue;
    if (foreground + 20 < background * 0.8 && (foreground < 45 || foreground < background * 0.44)) fitted[i] = 1;
    if (background + 20 < foreground * 0.8 && (background < 45 || background < foreground * 0.44)) fitted[i] = 0;
  }
  for (const hole of part.holes || []) paintPolygon(fitted, hole, width, height, left, top, w, h, 0);
  return {...region, mask:fitted, left, top, w, h};
}

// Recover antialiased edges of coloured type on textured paper. A candidate
// must touch an ink core and be consistent with ink mixed over a nearby
// background sample. Pattern pixels that match their surroundings stay put.
function finishGlyphs(mask, rgba, ink, width, height, left, top, w, h, polygon) {
  const core = dilate(mask, w, h, 2);
  const allowed = polygon ? new Uint8Array(w * h) : null;
  if (allowed) paintPolygon(allowed, polygon, width, height, left, top, w, h, 1);
  const neighbors = [[-3,0],[3,0],[0,-3],[0,3],[-2,-2],[-2,2],[2,-2],[2,2]];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!core[i] || mask[i] || (allowed && !allowed[i])) continue;
    const k = ((top+y)*width+left+x)*4;
    if (!rgba[k+3]) continue;
    let backgroundDiff = 256, residual = 256;
    for (const [dx,dy] of neighbors) {
      const sx=x+dx, sy=y+dy;
      if (sx<0 || sy<0 || sx>=w || sy>=h || core[sy*w+sx]) continue;
      const j=((top+sy)*width+left+sx)*4;
      if (rgba[j+3]<240) continue;
      const dr=rgba[k]-rgba[j], dg=rgba[k+1]-rgba[j+1], db=rgba[k+2]-rgba[j+2];
      const ir=ink[0]-rgba[j], ig=ink[1]-rgba[j+1], ib=ink[2]-rgba[j+2];
      const diff=Math.max(Math.abs(dr),Math.abs(dg),Math.abs(db));
      backgroundDiff=Math.min(backgroundDiff,diff);
      const norm=ir*ir+ig*ig+ib*ib;
      if (norm<400) continue;
      const alpha=(dr*ir+dg*ig+db*ib)/norm;
      if (alpha<0.025 || alpha>1) continue;
      residual=Math.min(residual,Math.max(Math.abs(dr-alpha*ir),Math.abs(dg-alpha*ig),Math.abs(db-alpha*ib)));
    }
    if (backgroundDiff>7 && residual<=Math.min(12,backgroundDiff*0.3)) mask[i]=1;
  }
}

// A mostly uniform perimeter can surround a busy label. Only apply the
// reported ink colour if the source has solid strokes to support it.
function isolatePlainPaperGlyphs(mask, rgba, ink, paper, width, left, top, w, h) {
  const contrast = distance(ink, paper);
  if (contrast < 12) return;
  const delta = ink.map((value, c) => value - paper[c]);
  const norm = delta.reduce((sum, value) => sum + value * value, 0);
  const core = new Uint8Array(mask.length);
  const tolerance = Math.min(46, Math.max(6, contrast * .23));
  let anchors = 0, candidates = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!mask[i]) continue;
    candidates++;
    const k = ((top + y) * width + left + x) * 4;
    if (distance(rgba.subarray(k, k+3), ink) <= tolerance) {
      core[i] = 1;
      anchors++;
    }
  }
  if (!anchors || anchors < candidates * .1) return;
  const nearStroke = dilate(core, w, h, 2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!mask[i] || core[i]) continue;
    if (!nearStroke[i]) { mask[i] = 0; continue; }
    const k = ((top + y) * width + left + x) * 4;
    // Preserve antialiasing only when the observed colour is consistent
    // with this ink blended onto the paper, close to an actual stroke.
    const alpha = Math.max(0, Math.min(1, ((rgba[k] - paper[0]) * delta[0] +
      (rgba[k+1] - paper[1]) * delta[1] + (rgba[k+2] - paper[2]) * delta[2]) / norm));
    const error = Math.max(...delta.map((d, c) => Math.abs(rgba[k+c] - paper[c] - alpha*d)));
    if (error > Math.min(22, 3 + alpha*tolerance)) mask[i] = 0;
  }
}

const lineworkName = /线稿|线框|线条|边框|描边|轮廓线|印线|line\s*(?:art|work)|outline|border/i;

function inkMask(part, rgba, width, height, owners, region) {
  if (part.kind !== 'image' || !(part.style === 'linework' || lineworkName.test(part.name || '')) || !part.polygon) return null;
  const {left,top,w,h,mask,bg}=region;
  if (!bg) return null;
  const radius = Math.max(2, Math.min(8, Math.round(Math.min(w,h) * .022)));
  let search = dilate(mask,w,h,radius);
  if (part.fullPolygon) {
    // Include the projected edge, but never flood the inside of an empty frame.
    const footprint = new Uint8Array(w*h);
    paintPolygon(footprint,part.fullPolygon,width,height,left,top,w,h,1);
    const outside = dilate(footprint.map(v => 1-v),w,h,radius);
    const inside = dilate(footprint,w,h,radius);
    for (let i=0;i<search.length;i++) if (inside[i] && outside[i]) search[i]=1;
  }
  for (const hole of part.holes || []) paintPolygon(search,hole,width,height,left,top,w,h,0);
  const histogram = new Map();
  let candidates = 0;
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
    const i=y*w+x,pos=(top+y)*width+left+x;
    if (!search[i] || owners[pos] || rgba[pos*4+3]<240) continue;
    const k=pos*4;
    if (distance(rgba.subarray(k,k+3),bg.rgb)<45) continue;
    candidates++;
    const code=(rgba[k]>>4)*256+(rgba[k+1]>>4)*16+(rgba[k+2]>>4);
    const bin=histogram.get(code) || {n:0,sum:[0,0,0]};
    bin.n++;
    for (let c=0;c<3;c++) bin.sum[c]+=rgba[k+c];
    histogram.set(code,bin);
  }
  if (candidates<3) return null;
  const ranked=[...histogram.values()].sort((a,b)=>b.n-a.n);
  const dominant=ranked[0].sum.map(value=>Math.round(value/ranked[0].n));
  const nearInk=ranked.filter(bin => distance(dominant,bin.sum.map(v=>v/bin.n))<42).reduce((n,bin)=>n+bin.n,0);
  if (nearInk < candidates*.65) return null;
  const inkRgb=dominant;
  const declared = /^#[0-9a-f]{6}$/i.test(part.color) ? [1,3,5].map(i=>parseInt(part.color.slice(i,i+2),16)) : null;
  if (declared && distance(declared,inkRgb)>60) return null;
  const output = new Uint8Array(w*h);
  for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
    if (!search[y*w+x]) continue;
    const pos=(top+y)*width+left+x, k=pos*4;
    if (rgba[k+3] && !owners[pos] && inkMatch(rgba,k,inkRgb,bg.rgb)) output[y*w+x]=1;
  }
  // A product described as "with a border" is often predominantly one
  // colour. A large solid field is not evidence of isolated linework.
  const strokeRadius = Math.max(2, Math.min(24, Math.ceil(Math.max(w,h) * .035)));
  if (w > strokeRadius*2 && h > strokeRadius*2) {
    const nearPaper = dilate(output.map(value => 1 - value), w, h, strokeRadius);
    let inkPixels = 0, solidInterior = 0;
    for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
      const i=y*w+x;
      if (!output[i]) continue;
      inkPixels++;
      if (!nearPaper[i] && x>=strokeRadius && x<w-strokeRadius &&
          y>=strokeRadius && y<h-strokeRadius) solidInterior++;
    }
    if (inkPixels > w*h*.35 && solidInterior > inkPixels*.2) return null;
  }
  return {...region,mask:output,inkRgb};
}

function inkMatch(rgba, k, ink, substrate) {
  const inkDiff = Math.max(Math.abs(rgba[k]-ink[0]),Math.abs(rgba[k+1]-ink[1]),Math.abs(rgba[k+2]-ink[2]));
  const substrateDiff = Math.max(Math.abs(rgba[k]-substrate[0]),Math.abs(rgba[k+1]-substrate[1]),Math.abs(rgba[k+2]-substrate[2]));
  return inkDiff <= 64 && inkDiff+12 < substrateDiff;
}

function elementMask(part, rgba, width, height, owners) {
  const [x, y, dx, dy] = part.box;
  const padding = part.kind === 'text' && !part.polygon ? Math.min(7, Math.max(1, Math.round(dy * height * 0.10))) : 0;
  const left = Math.max(0, Math.floor(x * width) - padding), top = Math.max(0, Math.floor(y * height) - padding);
  const right = Math.min(width, Math.ceil((x + dx) * width) + padding), bottom = Math.min(height, Math.ceil((y + dy) * height) + padding);
  const w = right - left, h = bottom - top;
  if (w < 1 || h < 1) return null;
  const mask = new Uint8Array(w * h);
  if (part.polygon) paintPolygon(mask, part.polygon, width, height, left, top, w, h, 1);
  else mask.fill(1);
  for (const hole of part.holes || []) paintPolygon(mask, hole, width, height, left, top, w, h, 0);
  const bg = surroundingColor(rgba, width, height, left, top, right, bottom);
  const linework = inkMask(part, rgba, width, height, owners, {left,top,w,h,mask,bg});
  if (linework) return linework;
  const ink = part.color && [1, 3, 5].map(i => parseInt(part.color.slice(i, i + 2), 16));
  const similar = new Uint8Array(mask.length);
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const i = row * w + col;
      if (!mask[i]) continue;
      const k = ((top + row) * width + left + col) * 4;
      if (!rgba[k + 3]) { mask[i] = 0; continue; }
      const rgb = rgba.subarray(k, k + 3);
      if (part.kind === 'text' && ink && !bg?.plain &&
          distance(rgb, ink) > Math.min(68, bg ? Math.max(22, distance(ink, bg.rgb) * 0.66) : 68)) {
        mask[i] = 0;
      } else if (bg && distance(rgb, bg.rgb) <= bg.threshold) {
        if (part.kind === 'text') mask[i] = 0;
        else similar[i] = 1;
      }
    }
  }
  if (part.kind === 'text' && ink) {
    if (bg?.plain) isolatePlainPaperGlyphs(mask, rgba, ink, bg.rgb, width, left, top, w, h);
    else finishGlyphs(mask, rgba, ink, width, height, left, top, w, h, part.polygon);
  }
  if (part.kind !== 'text' && bg) cutBackground(mask, similar, w, h);
  let count = 0;
  for (const value of mask) count += value;
  // A box without pixel evidence describes a location, not a usable cutout.
  if (!count || (count >= 0.985 * mask.length &&
      !hasRectangleEdges(rgba, width, height, left, top, right, bottom, part.rectangle))) return null;
  const region = {mask, left, top, w, h, bg};
  return part.kind === 'image' && part.polygon && !bg?.plain ? fitContour(region, part, rgba, width, height) : region;
}

export function semanticMasks(parts, {rgba, width, height}) {
  const labels = new Uint8Array(width * height), elements = [];
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index], region = elementMask(part, rgba, width, height, labels);
    if (!region) continue;
    const {mask, left, top, w, h, bg} = region;
    let count = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const pos = (top + y) * width + left + x;
        if (mask[y * w + x] && !labels[pos]) { labels[pos] = index + 1; count++; }
      }
    }
    if (count) elements.unshift({part, label: index + 1, pixels: count,
      ...(region.inkRgb && {inkRgb:region.inkRgb}),
      ...(bg?.plain && {background: bg.rgb})});
  }
  if (!elements.length) throw new Error('没有辨认出可靠的独立元素轮廓。请检查所选文档及识图模型，原稿已保留。');
  return {labels, elements, width, height};
}

// Compare the source to the model's clean plate only in a narrow band adjoining
// an established foreground. Require nearby compatible foreground colours and
// known background support; a redrawn grid on its own must not become a layer.
export function semanticCleanEdges(parts, {rgba,width,height}, masks, cleanPlate) {
  // Two bounded passes close short gaps meeting at occlusion intersections.
  // Pixels cannot grow beyond two small edge bands or without fresh evidence.
  const preview={rgba,width,height};
  const first=refineCleanBand(parts,preview,masks,cleanPlate);
  return first===masks ? first : refineCleanBand(parts,preview,first,cleanPlate);
}

function insideCutout(x, y, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [a,b]=polygon[i], [c,d]=polygon[j];
    if ((b>y)!==(d>y) && x < (c-a)*(y-b)/(d-b)+a) inside=!inside;
  }
  return inside;
}

function refineCleanBand(parts, {rgba,width,height}, masks, cleanPlate) {
  const before=masks.labels, labels=before.slice(), additions=new Uint32Array(parts.length+1);
  const radius=Math.max(2,Math.min(8,Math.round(Math.max(width,height)*.005)));
  const neighborhood=dilate(before.map(v => v?1:0),width,height,radius);
  const directions=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
    const p=y*width+x, k=p*4;
    if (before[p] || !neighborhood[p] || rgba[k+3]!==255) continue;
    const ck=sampleIndex(x,y,width,height,cleanPlate);
    if (cleanPlate.rgba[ck+3]!==255) continue;
    const color=rgba.subarray(k,k+3), clean=cleanPlate.rgba.subarray(ck,ck+3);
    const diff=distance(color,clean);
    if(diff<22) continue;
    let bestMatch=Infinity, bestLabel=0, neighborhoodSupport=256, sourceMatch=256;
    let nearestPlateColor=diff, foregroundNeighbors=0, textLabel=0;
    for(const [dx,dy] of directions) {
      for(let step=1;step<=radius+1;step++) {
        const sx=x+dx*step, sy=y+dy*step;
        if(sx<0 || sy<0 || sx>=width || sy>=height) break;
        const j=sy*width+sx, sk=j*4;
        if(rgba[sk+3]!==255) continue;
        const sample=rgba.subarray(sk,sk+3);
        const modelK=sampleIndex(sx,sy,width,height,cleanPlate);
        nearestPlateColor=Math.min(nearestPlateColor,distance(color,cleanPlate.rgba.subarray(modelK,modelK+3)));
        if(before[j]) {
          if(step===1) foregroundNeighbors++;
          if(step<=2 && parts[before[j]-1]?.kind==='text') textLabel=before[j];
          const difference=distance(color,sample) + step*1.5;
          if(difference<bestMatch) { bestMatch=difference; bestLabel=before[j]; }
        } else {
          neighborhoodSupport=Math.min(neighborhoodSupport,distance(clean,sample));
          if(distance(sample,cleanPlate.rgba.subarray(modelK,modelK+3))<18) {
            sourceMatch=Math.min(sourceMatch,distance(color,sample));
          }
        }
      }
    }
    const supportedBoundary=neighborhoodSupport<30 && bestMatch<Math.min(35,diff*.46);
    // A thin crack between two foreground silhouettes has no nearby exposed
    // backdrop to sample. Fill it only if it touches foreground and none of
    // the clean plate's nearby colours could plausibly explain the pixel.
    const foregroundCrack=foregroundNeighbors>=2 && nearestPlateColor>50 &&
      bestMatch<Math.min(38,nearestPlateColor*.42);
    const pinhole=foregroundNeighbors>=5 && bestMatch<8 && diff>32 && sourceMatch>12;
    const matchesNeighbor=(supportedBoundary || foregroundCrack) && sourceMatch>Math.max(9,bestMatch);
    let owner=matchesNeighbor || pinhole ? bestLabel : 0;
    if (!owner && textLabel && neighborhoodSupport<20 && sourceMatch>4 && diff>24) {
      const hex=parts[textLabel-1]?.color;
      if (/^#[a-f0-9]{6}$/i.test(hex)) {
        const ink=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16));
        const dir=ink.map((v,i)=>v-clean[i]);
        const norm=dir.reduce((sum,v)=>sum+v*v,0);
        const alpha=dir.reduce((sum,v,i)=>sum+v*(color[i]-clean[i]),0)/norm;
        if(alpha>.07 && alpha<.99 && dir.every((v,i)=>Math.abs(color[i]-clean[i]-v*alpha)<6)) owner=textLabel;
      }
    }
    if(owner && !parts[owner-1].holes?.some(hole=>insideCutout((x+.5)/width,(y+.5)/height,hole))) {
      labels[p]=owner;
      additions[owner]++;
    }
  }
  if(!additions.some(Boolean)) return masks;
  return {...masks,labels,elements:masks.elements.map(e=>({...e,pixels:e.pixels+additions[e.label]}))};
}

// Region bytes are 1 for writable pixels, 0 for protected pixels. The image
// model receives a wider edit mask; only the unexpanded regions are pasted.
function constrainHollowPrint(footprint,labels,label,width,left,top,w,h) {
  // Some vision plans describe only the outer path of a frame. Measure how
  // deeply its actual visible strokes extend into that path before including
  // a covered pixel. Separate artwork inside the frame stays independent.
  const depth=new Uint16Array(footprint.length);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const i=y*w+x;
    if(footprint[i]) depth[i]=1+Math.min(x ? depth[i-1] : 0,y ? depth[i-w] : 0);
  }
  const histogram=new Uint32Array(Math.min(w,h)+1);
  let visible=0;
  for(let y=h-1;y>=0;y--) for(let x=w-1;x>=0;x--) {
    const i=y*w+x;
    if(!depth[i]) continue;
    depth[i]=Math.min(depth[i],1+Math.min(x+1<w ? depth[i+1] : 0,y+1<h ? depth[i+w] : 0));
    if(labels[(top+y)*width+left+x]===label) { histogram[depth[i]]++; visible++; }
  }
  if(visible<4) return;
  let contained=0,limit=0;
  while(limit+1<histogram.length && contained<visible*.995) contained+=histogram[++limit];
  if(limit>Math.max(3,Math.min(w,h)*.12)) return;
  for(let i=0;i<footprint.length;i++) if(depth[i]>limit+2) footprint[i]=0;
}

function supportOutline(part) {
  if (part.fullPolygon || part.polygon) return part.fullPolygon || part.polygon;
  if (!part.box) return null;
  const [x,y,w,h] = part.box;
  return [[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
}

// A box may contain a separate item resting on a design. Only the planner's
// explicit attachment, or visible ink surrounded by that material, can attach it.
function findAttachments(parts, labels, elements, width, height) {
  const parents = new Map();
  const candidates = elements.filter(({label,inkRgb}) => {
    const parent = parts[label-1].parentIndex;
    return Number.isInteger(parent) ? parent >= 0 && parent < label-1 : Boolean(inkRgb);
  });
  if (!candidates.length) return parents;
  const size = parts.length+1, areas = new Uint32Array(size), edges = new Uint32Array(size*size);
  function touch(a,b) {
    if (a !== b) { edges[a*size+b]++; edges[b*size+a]++; }
  }
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const i=y*width+x, label=labels[i];
    areas[label]++;
    if (x) touch(label,labels[i-1]);
    if (y) touch(label,labels[i-width]);
  }
  const support = new Uint8Array(labels.length);
  for (let i=elements.length-1;i>=0;i--) {
    const {label,inkRgb}=elements[i], parent=parts[label-1];
    if (parent.kind !== 'image' || inkRgb) continue;
    const eligible = candidates.filter(child => {
      if (child.label<=label || parents.has(child.label-1)) return false;
      const requested = parts[child.label-1].parentIndex;
      if (Number.isInteger(requested)) return requested===label-1;
      return Boolean(parent.polygon || parent.fullPolygon || parent.rectangle);
    });
    const outline = supportOutline(parent);
    if (!eligible.length || !outline) continue;
    support.fill(0);
    paintPolygon(support,outline,width,height,0,0,width,height,1);
    for (const hole of parent.holes || []) paintPolygon(support,hole,width,height,0,0,width,height,0);
    const inside = new Uint32Array(size);
    for (let pos=0;pos<labels.length;pos++) if (support[pos]) inside[labels[pos]]++;
    for (const child of eligible) {
      const explicit=Number.isInteger(parts[child.label-1].parentIndex);
      const border=edges.subarray(child.label*size,(child.label+1)*size);
      const contact=border[label], total=border.reduce((a,b)=>a+b,0);
      if (contact>0 && contact>=total*(explicit ? .12 : .7) &&
          inside[child.label]>=areas[child.label]*(explicit ? .98 : .995)) {
        parents.set(child.label-1,label-1);
      }
    }
  }
  return parents;
}

export function semanticRepairRegions(parts, {width, height, rgba}, {labels, elements}) {
  const length = width * height;
  if (labels.length !== length || rgba.length !== length * 4) throw new TypeError('拆层图像与蒙版尺寸不匹配。');
  let knownOpaque = 0, uncovered = 0, foregroundOpaque = 0;
  for (let i = 0; i < length; i++) {
    const opaque = rgba[i * 4 + 3] === 255;
    if (!labels[i]) {
      uncovered++;
      if (opaque) knownOpaque++;
    } else if (opaque) foregroundOpaque++;
  }
  // Fully transparent artboards have no backing to reconstruct. A tiny fringe
  // of uncovered opaque pixels on a cutout is insufficient evidence of one.
  let background = null;
  if (foregroundOpaque && knownOpaque && (knownOpaque === uncovered ||
      knownOpaque > Math.min(uncovered * 0.08, (knownOpaque + foregroundOpaque) * 0.04))) {
    background = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      if (labels[i] && rgba[i * 4 + 3] === 255) background[i] = 1;
    }
  }
  const parents=findAttachments(parts,labels,elements,width,height);
  const objects = [];
  const footprints = new Map();
  for (const {label,inkRgb} of elements) {
    const index = label - 1;
    const part = parts[index];
    const attached = new Set([...parents].filter(([,parent])=>parent===index).map(([child])=>child+1));
    if (part.kind !== 'image' || (!part.fullPolygon && !attached.size) || label===parts.length) continue;
    const outline = supportOutline(part);
    const xs = outline.map(([x]) => x * width), ys = outline.map(([,y]) => y * height);
    const left = Math.max(0, Math.floor(Math.min(...xs))), top = Math.max(0, Math.floor(Math.min(...ys)));
    const w = Math.min(width, Math.ceil(Math.max(...xs))) - left;
    const h = Math.min(height, Math.ceil(Math.max(...ys))) - top;
    if (w < 1 || h < 1) continue;
    const footprint = new Uint8Array(w * h);
    paintPolygon(footprint, outline, width, height, left, top, w, h, 1);
    for (const hole of part.holes || []) paintPolygon(footprint, hole, width, height, left, top, w, h, 0);
    if (inkRgb) constrainHollowPrint(footprint,labels,label,width,left,top,w,h);
    let count = 0, visible = 0;
    const inFront = new Set();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const j = y * w + x;
      if (!footprint[j]) continue;
      const pos = (top + y) * width + left + x;
      if (labels[pos] === label) visible++;
      const covered = part.fullPolygon ? labels[pos] > label : attached.has(labels[pos]);
      if (covered && rgba[pos * 4 + 3] === 255) {
        count++;
        inFront.add(labels[pos]);
      }
      else footprint[j] = 0;
    }
    if (!count || !visible) continue;
    const pixels = new Uint8Array(length);
    for (let y = 0; y < h; y++) {
      pixels.set(footprint.subarray(y * w, (y + 1) * w), (top + y) * width + left);
    }
    objects.push({index, pixels, count, ...(inkRgb && {inkRgb})});
    footprints.set(index,{left,top,right:left+w,bottom:top+h,inFront});
  }
  const byIndex=new Map(objects.map(object=>[object.index,object]));
  // Nesting a foreground inside an earlier layer changes its stacking order.
  // Keep the original order when an intervening independent repair would
  // paint over the visible attachment or its reconstructed strokes.
  for (const [child,parent] of [...parents].sort(([a],[b])=>a-b)) {
    for (const middle of objects) {
      if (middle.index<=parent || middle.index>=child) continue;
      let ancestor=middle.index;
      while (parents.has(ancestor) && ancestor!==parent) ancestor=parents.get(ancestor);
      if (ancestor===parent) continue;
      const stencil=footprints.get(middle.index), other=footprints.get(child);
      let intersects=stencil.inFront.has(child+1);
      if (!intersects && other) {
        const childRepair=byIndex.get(child).pixels;
        const x0=Math.max(stencil.left,other.left), x1=Math.min(stencil.right,other.right);
        for(let y=Math.max(stencil.top,other.top); y<Math.min(stencil.bottom,other.bottom) && !intersects; y++) {
          for(let pos=y*width+x0;pos<y*width+x1;pos++) {
            if (middle.pixels[pos] && childRepair[pos]) { intersects=true; break; }
          }
        }
      }
      if (intersects) {
        parents.delete(child);
        break;
      }
    }
  }
  for (const child of objects) {
    if (!child.inkRgb) continue;
    const parent=byIndex.get(parents.get(child.index));
    if (!parent) continue;
    let covered=0;
    for (let i=0;i<length;i++) if (child.pixels[i] && parent.pixels[i]) covered++;
    if (covered>=child.count*.995) child.reuseFrom=parent.index;
  }
  return {background, objects, parents};
}

function sampleIndex(x,y,width,height,image) {
  const sx=Math.min(image.width-1,Math.floor((x+.5)*image.width/width));
  const sy=Math.min(image.height-1,Math.floor((y+.5)*image.height/height));
  return (sy*image.width+sx)*4;
}

// A line or frame's outer contour includes its transparent interior. Keep
// only pixels consistent with the visible ink when revealing the hidden mark.
export function semanticLineworkPatch(region, inkRgb, generated, width, height) {
  if (region.length !== width*height || generated.rgba.length !== generated.width*generated.height*4) {
    throw new TypeError('线稿补片尺寸不匹配。');
  }
  const result = new Uint8Array(region.length);
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const pos=y*width+x;
    if (!region[pos]) continue;
    const k=sampleIndex(x,y,width,height,generated);
    if (generated.rgba[k+3] && distance(inkRgb,generated.rgba.subarray(k,k+3))<=62) result[pos]=1;
  }
  return result;
}

// Remove thin duplicate print from the generated portion of a support, using
// the same ink test as the independently movable printed layer. For each
// erased stroke choose the shortest, most similar pair of substrate samples
// across it so weave direction and brightness can continue locally.
export function semanticSubstratePng(generated, ownerRegion, children, masks, width, height) {
  const length=width*height;
  if (ownerRegion.length!==length || masks.labels.length!==length || generated.rgba.length!==generated.width*generated.height*4) {
    throw new TypeError('承载图像与印花蒙版的尺寸不匹配。');
  }
  const visibleInks = new Map(masks.elements.filter(e=>e.inkRgb).map(e=>[e.label,e.inkRgb]));
  for (const child of children) visibleInks.set(child.index+1,child.inkRgb);
  if (!children.length && !visibleInks.size) return null;
  const erase=new Uint8Array(length);
  let changed=0;
  for (let i=0;i<length;i++) {
    if (!ownerRegion[i]) continue;
    const inkRgb=visibleInks.get(masks.labels[i]);
    if (!inkRgb) continue;
    const k=sampleIndex(i%width,Math.floor(i/width),width,height,generated);
    if (generated.rgba[k+3] && distance(inkRgb,generated.rgba.subarray(k,k+3))<=62) {
      erase[i]=masks.labels[i];
      changed++;
    }
  }
  for (const child of children) {
    for (let i=0;i<length;i++) {
      if (!ownerRegion[i] || erase[i] || (masks.labels[i]!==child.index+1 && !child.pixels[i])) continue;
      const k=sampleIndex(i%width,Math.floor(i/width),width,height,generated);
      if (generated.rgba[k+3] && distance(child.inkRgb,generated.rgba.subarray(k,k+3))<=62) {
        erase[i]=child.index+1;
        changed++;
      }
    }
  }
  if (!changed) return null;
  const stride=1+width*4;
  const data=Buffer.alloc(stride*height);
  const directions=[[1,0],[0,1],[1,1],[1,-1]];
  const radius=Math.min(48,Math.max(8,Math.round(Math.max(width,height)*.025)));
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const k=sampleIndex(x,y,width,height,generated), target=y*stride+1+x*4;
    data.set(generated.rgba.subarray(k,k+4),target);
    if (!erase[y*width+x]) continue;
    const ink=visibleInks.get(erase[y*width+x]);
    let best=Infinity;
    for (const [dx,dy] of directions) {
      const sides=[];
      for (const sign of [-1,1]) {
        for (let step=1;step<=radius;step++) {
          const sx=x+dx*sign*step, sy=y+dy*sign*step;
          if (sx<0 || sy<0 || sx>=width || sy>=height) break;
          if (erase[sy*width+sx]) continue;
          const j=sampleIndex(sx,sy,width,height,generated);
          if (distance(ink,generated.rgba.subarray(j,j+3))<=62) continue;
          if (generated.rgba[j+3]===255) sides.push({step,offset:j});
          break;
        }
      }
      if (!sides.length) continue;
      const [a,b=a]=sides;
      const cost=(sides.length===1 ? 120 : 0)+(a.step+b.step)*(dx&&dy?1.414:1)+
        distance(generated.rgba.subarray(a.offset,a.offset+3),generated.rgba.subarray(b.offset,b.offset+3))*.2;
      if (cost>=best) continue;
      best=cost;
      for (let c=0;c<3;c++) data[target+c]=Math.round((b.step*generated.rgba[a.offset+c]+a.step*generated.rgba[b.offset+c])/(a.step+b.step));
    }
  }
  return rgbaPng(width,height,data);
}

function rgbaPng(width,height,data) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header),
    pngChunk('IDAT',deflateSync(data, {level:1})),pngChunk('IEND',Buffer.alloc(0))]);
}

export function semanticEditMask(region, width, height) {
  if (region.length !== width * height || width < 1 || height < 1) throw new TypeError('编辑蒙版尺寸不匹配。');
  const radius = Math.max(1, Math.min(10, Math.round(Math.max(width, height) * 0.004)));
  let editable = dilate(region, width, height, radius);
  // Some edge-to-edge subjects leave very little context. Preserve the actual
  // surrounding pixels when expansion alone would make the whole canvas editable.
  if (!editable.includes(0)) editable = region;
  const stride = width * 4 + 1;
  const data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * stride + x * 4 + 4] = editable[y * width + x] ? 0 : 255;
  }
  return rgbaPng(width,height,data);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { semanticCleanEdges, semanticEditMask, semanticLineworkPatch, semanticMasks, semanticRepairRegions, semanticSubstratePng } from '../lib/semantic-split.mjs';

test('a loose model box yields an object silhouette and a glyph with a counter instead of two tiles', () => {
  const width = 80, height = 50, rgba = Buffer.alloc(width * height * 4, 255);
  const expected = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const letter = x >= 52 && x < 64 && y >= 12 && y < 32 &&
      (x < 55 || x >= 61 || y < 15 || y >= 29);
    const bag = (x - 25) ** 2 / 15 ** 2 + (y - 25) ** 2 / 12 ** 2 < 1;
    if (!bag && !letter) continue;
    const pos = y * width + x;
    expected[pos] = letter ? 2 : 1;
    rgba.set(letter ? [21, 32, 43] : [56, 78, 55], pos * 4);
    // A white logo surrounded by fabric is still part of the bag.
    if (x >= 23 && x < 26 && y >= 25 && y < 28) rgba.set([255,255,255], pos * 4);
  }
  const {labels, elements} = semanticMasks([
    {kind:'image', name:'通勤包', box:[0.05,0.12,0.51,0.77]},
    {kind:'text', name:'O', box:[0.61,0.16,0.23,0.55], text:'O',color:'#15202b'}
  ], {rgba,width,height});
  assert.deepEqual(Buffer.from(labels), expected);
  assert.deepEqual(elements.map(e => e.part.name), ['通勤包','O']);
});

test('overlapping layers have unique ownership, intentional holes and a preserved remainder', () => {
  const width=20, height=20, rgba=Buffer.alloc(width*height*4, 255);
  for (let y=3;y<17;y++) for(let x=3;x<17;x++) rgba.set([75,24,11,255], (y*width+x)*4);
  for (let y=13;y<17;y++) for(let x=13;x<17;x++) rgba.set([20,140,166,255], (y*width+x)*4);
  const outside=[[0.15,0.15],[0.85,0.15],[0.85,0.85],[0.15,0.85]];
  const hole=[[0.4,0.4],[0.6,0.4],[0.6,0.6],[0.4,0.6]];
  const result=semanticMasks([
    {kind:'image',name:'框',rectangle:true,box:[0.15,0.15,0.7,0.7],polygon:outside,holes:[hole]},
    {kind:'image',name:'前牌',rectangle:true,box:[0.65,0.65,0.2,0.2]}
  ],{rgba,width,height});
  const pixel=(x,y)=>result.labels[y*width+x];
  assert.equal(pixel(1,1),0); assert.equal(pixel(5,5),1); assert.equal(pixel(10,10),0); assert.equal(pixel(15,15),2);
});

test('a texture guessed by a model as an unsupported full bounding box does not become a cut tile', () => {
  const w=20,h=20,rgba=Buffer.alloc(w*h*4);
  for(let p=0;p<w*h;p++){rgba[p*4]=p%251;rgba[p*4+1]=(p*37)%251;rgba[p*4+2]=(p*103)%251;rgba[p*4+3]=255;}
  for (const rectangle of [true, false]) {
    assert.throws(()=>semanticMasks([{kind:'image',name:'猜测区域',rectangle,box:[0.2,0.2,0.5,0.5]}],{rgba,width:w,height:h}),/独立元素轮廓/);
  }
});

test('a nearly rectangular material swatch with measured edges and a slightly clipped text label both remain editable', () => {
  const width = 100, height = 80, rgba = Buffer.alloc(width * height * 4, 255);
  for (let y = 12; y < 62; y++) {
    for (let x = 8; x < 58; x++) rgba.set([85 + ((x + y) % 4), 55, 33], (y * width + x) * 4);
  }
  for (let y = 24; y < 45; y++) rgba.set([23, 46, 53], (y * width + 76) * 4);
  const result = semanticMasks([
    {kind:'image', name:'材质', box:[0.08,0.15,0.50,0.625]},
    {kind:'text', name:'标注', box:[0.74,25/80,0.05,19/80]}
  ], {rgba, width, height});
  assert.equal(result.elements.length, 2);
  assert.equal(result.labels[25 * width + 25], 1);
  assert.equal(result.labels[24 * width + 76], 2);
  assert.equal(result.labels[44 * width + 76], 2);
});

test('text on a patterned paper takes the actual strokes even when the border is mostly the paper colour', () => {
  const width = 60, height = 40, rgba = Buffer.alloc(width * height * 4,255);
  const expected = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    // The watermark lies both within the text box and on its border.
    const paper = (x + y) % 5 === 0 ? [114,165,100] : [205,196,180];
    const stroke = x >= 20 && x < 39 && y >= 10 && y < 29 && (x < 23 || y >= 26);
    const i = y * width + x;
    rgba.set(stroke ? [42,31,55] : paper,i * 4);
    expected[i] = stroke ? 1 : 0;
  }
  const result = semanticMasks([{kind:'text',name:'L',box:[0.30,0.20,0.40,0.59],color:'#2a1f37'}],{width,height,rgba});
  assert.deepEqual(result.labels,expected);
});

test('moving a price on mostly plain packaging leaves sparse design rules and adjacent artwork on the card', () => {
  const width=120, height=80, rgba=Buffer.alloc(width*height*4,255);
  const expected=new Uint8Array(width*height);
  const paper=[241,234,210], ink=[44,28,73], edge=[192,183,176];
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const i=y*width+x;
    // A pale neutral rule sits on the same colour ramp as the lettering.
    let rgb=y===21 ? edge : (x===38 || y===46) ? [66,153,119] : paper;
    if (x>=61 && x<65 && y>=35 && y<39) rgb=[178,74,29];
    if (x>=49 && x<52 && y>=25 && y<44) { rgb=ink; expected[i]=1; }
    if (x===52 && y>=25 && y<44) { rgb=edge; expected[i]=1; }
    rgba.set(rgb,i*4);
  }
  const part={kind:'text',name:'价签',text:'1',color:'#2c1c49',box:[.30,.25,.30,.35]};
  const {labels}=semanticMasks([part],{width,height,rgba});
  assert.deepEqual(labels,expected);

  // An inaccurate colour guess can point at a tiny speck of the design.
  // It must not cause an otherwise legible line of type to disappear.
  rgba.set([210,62,95],(29*width+65)*4);
  const uncertain=semanticMasks([{...part,color:'#d23e5f'}],{width,height,rgba});
  for (let i=0;i<expected.length;i++) if (expected[i]) assert.equal(uncertain.labels[i],1);
});

test('hidden reconstruction uses only overlapping front layers, preserves holes, and protects source transparency', () => {
  const width = 20, height = 16, rgba = Buffer.alloc(width * height * 4,255);
  const rect = (l,t,r,b) => [[l/width,t/height],[r/width,t/height],[r/width,b/height],[l/width,b/height]];
  const parts = [
    {kind:'image',fullPolygon:rect(3,3,15,12),holes:[rect(8,6,10,8)]},
    {kind:'image',fullPolygon:rect(15,12,18,15)}, {kind:'text'}
  ];
  const labels = new Uint8Array(width * height);
  for (let y=3; y<12; y++) for (let x=3; x<17; x++) labels[y*width+x] = x < 7 ? 1 : 3;
  labels[13*width+16] = 2;
  rgba[(8*width+12)*4+3] = 128;
  const {background,objects} = semanticRepairRegions(parts,{width,height,rgba},{labels,elements:[{label:1},{label:2},{label:3}]});
  assert.equal(objects.length,1);
  assert.equal(objects[0].index,0);
  let expected = 0;
  for(let y=0; y<height; y++) for(let x=0; x<width; x++) {
    const i = y*width+x;
    const isBehind = labels[i] === 3 && x < 15 && !(x>=8 && x<10 && y>=6 && y<8) && rgba[i*4+3] === 255;
    assert.equal(objects[0].pixels[i],Number(isBehind));
    expected += Number(isBehind);
    assert.equal(background[i], Number(Boolean(labels[i]) && rgba[i*4+3]===255));
  }
  assert.equal(objects[0].count,expected);
  const png = semanticEditMask(objects[0].pixels,width,height);
  assert.equal(png[25],6);
  const bytes = inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
  const alpha = (x,y) => bytes[y*(4*width+1)+4*x+4];
  assert.equal(alpha(5,4),255);
  assert.equal(alpha(7,4),0);
  assert.equal(alpha(6,4),0);
  assert.equal(objects[0].pixels[4*width+6],0);

  for(let i=0; i<labels.length; i++) if(!labels[i]) rgba[i*4+3]=0;
  assert.equal(semanticRepairRegions(parts,{width,height,rgba},{labels,elements:[{label:1}]}).background,null);
});

test('on a textured backdrop a slightly displaced visual outline follows the photographed edges', () => {
  const width = 100, height = 80;
  const rgba = Buffer.alloc(width * height * 4,255), expected = new Uint8Array(width * height);
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    const inside = Math.abs(x + .5 - 48) / 25 + Math.abs(y + .5 - 38) / 24 < 1;
    const i = y*width+x;
    rgba.set(inside ? [176+(x%5),48+(y%7),29] : ((x+y)%3 ? [47,94,138] : [89,119,164]), i*4);
    expected[i] = Number(inside);
  }
  const polygon = [[47,14],[72,38],[47,62],[22,38]].map(([x,y]) => [x/width,y/height]);
  const {labels} = semanticMasks([{kind:'image',name:'前景',polygon,box:[.22,14/height,.5,48/height]}],{width,height,rgba});
  let wrong = 0;
  for (let i=0; i<labels.length; i++) if (labels[i] !== expected[i]) wrong++;
  // Allow cusp pixels for which the narrow object supplies no interior sample.
  assert.ok(wrong <= 6, 'Incorrect ownership at ' + wrong + ' pixels');
});

test('a printed frame keeps its hollow interior when the visual plan supplies only the outer silhouette', () => {
  const width=64, height=64, rgba=Buffer.alloc(width*height*4,255);
  const paper=[158,66,44], ink=[213,193,120];
  const polygon=[[.25,.25],[.75,.25],[.75,.75],[.25,.75]];
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
    const interior=x>=16 && x<48 && y>=16 && y<48;
    const line=interior && (x===16 || x===47 || y===16 || y===47);
    rgba.set(line ? ink : paper,(y*width+x)*4);
  }
  const part={kind:'image',name:'封面轮廓线',polygon,fullPolygon:polygon,box:[.25,.25,.5,.5]};
  const result=semanticMasks([part],{rgba,width,height});
  assert.deepEqual(result.elements[0].inkRgb,ink);
  const region=new Uint8Array(width*height);
  for(let y=24;y<40;y++) region.fill(1,y*width+5,y*width+55);
  const patch=semanticLineworkPatch(region,ink,{rgba,width,height},width,height);
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
    const i=y*width+x;
    assert.equal(Boolean(result.labels[i]),rgba[i*4]===ink[0]);
    assert.equal(Boolean(patch[i]),Boolean(region[i] && result.labels[i]));
  }
  const blank=Buffer.alloc(width*height*4,0);
  assert.equal(semanticLineworkPatch(region,ink,{rgba:blank,width,height},width,height).some(Boolean),false);
});

test('a material described as including a border keeps its contrasting faces and printed art', () => {
  const width=144, height=112, rgba=Buffer.alloc(width*height*4,255);
  const expected=new Uint8Array(width*height);
  for (let y=20;y<92;y++) for (let x=24;x<120;x++) {
    const p=y*width+x;
    const art=(x>=45 && x<68 && y>=44 && y<60) || (y===38 && x>=34 && x<96);
    const rgb=art ? [246,185,113] : y<30 ? [75,181,167] : x>=110 ? [19,68,83] : [33,120,87];
    rgba.set(rgb,p*4);
    expected[p]=1;
  }
  const polygon=[[24,20],[120,20],[120,92],[24,92]].map(([x,y])=>[x/width,y/height]);
  const part={kind:'image',name:'礼品包装，含双色侧面、镀金边框和商标',polygon,box:[24/width,20/height,96/width,72/height]};
  const {labels,elements}=semanticMasks([part],{rgba,width,height});
  assert.equal(elements[0].inkRgb,undefined);
  assert.deepEqual(labels,expected);
});

test('a restored support and independently movable printed layer share one image without duplicate ink', () => {
  const width=64, height=64;
  const norm=(l,t,r,b)=>[[l/width,t/height],[r/width,t/height],[r/width,b/height],[l/width,b/height]];
  const parts=[
    {kind:'image',fullPolygon:norm(4,4,61,61)}, {kind:'image',fullPolygon:norm(10,10,55,55)}, {kind:'image'}
  ];
  const inkRgb=[210,178,100], surface=[34,88,130];
  const rgba=Buffer.alloc(width*height*4,255), labels=new Uint8Array(width*height);
  for (let y=4;y<61;y++) for (let x=4;x<61;x++) {
    const i=y*width+x;
    const print=(x===10 || x===54 || y===10 || y===54) && x>=10 && y>=10 && x<55 && y<55;
    rgba.set(print ? inkRgb : surface,i*4);
    labels[i]=x>=26 && x<35 ? 3 : print ? 2 : 1;
  }
  const preview={width,height,rgba};
  const masks={labels,elements:[{label:1},{label:2,inkRgb},{label:3}]};
  const {objects,parents}=semanticRepairRegions(parts,preview,masks);
  assert.equal(parents.get(1),0);
  assert.equal(objects[1].reuseFrom,0);
  // A thin frame does not take the entire interior under the foreground bar.
  assert.equal(objects[1].pixels[30*width+30],0);
  const stamp=semanticLineworkPatch(objects[1].pixels,inkRgb,preview,width,height);
  const png=semanticSubstratePng(preview,objects[0].pixels,[objects[1]],masks,width,height);
  const raw=inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
  function pixel(x,y) {const k=y*(4*width+1)+x*4+1; return [...raw.subarray(k,k+3)];}
  assert.equal(stamp[10*width+30],1);
  assert.deepEqual(pixel(30,10),surface);
  assert.deepEqual(pixel(11,10),surface);
  assert.deepEqual(pixel(19,39),surface);
  assert.deepEqual(pixel(2,2),[255,255,255]);
});

test('attached artwork stays with its carrier and gets a substrate even without an occlusion outline', () => {
  const width=48, height=40;
  const parts=[
    {kind:'image',polygon:[[.125,.125],[.875,.125],[.875,.875],[.125,.875]]},
    {kind:'image'},                          // visible printed rule, inferred from ink and surrounding surface
    {kind:'text',parentIndex:0},             // lettering printed on the same material
    {kind:'image',parentIndex:0},            // mistaken hint: a separate object extending off the material
    {kind:'image',parentIndex:-1}            // the model explicitly identified a separate overlay
  ];
  const labels=new Uint8Array(width*height),rgba=Buffer.alloc(width*height*4,255);
  const inkRgb=[200,180,110];
  for(let y=5;y<35;y++) for(let x=6;x<42;x++) labels[y*width+x]=1;
  for(let x=10;x<36;x++) labels[10*width+x]=2;
  for(let y=13;y<17;y++) for(let x=20;x<24;x++) labels[y*width+x]=3;
  for(let x=31;x<48;x++) labels[22*width+x]=4;
  for(let x=10;x<24;x++) labels[29*width+x]=5;
  const elements=[{label:1},{label:2,inkRgb},{label:3},{label:4},{label:5,inkRgb}];
  const {parents,objects}=semanticRepairRegions(parts,{width,height,rgba},{labels,elements});
  assert.deepEqual([...parents],[[1,0],[2,0]]);
  assert.deepEqual(objects.map(item=>item.index),[0]);
  const repair=objects[0];
  assert.equal(repair.count,42);
  for(let i=0;i<labels.length;i++) assert.equal(repair.pixels[i],Number(labels[i]===2 || labels[i]===3));
});

test('an intervening independent repair cannot cover a marking by pulling it back into its carrier', () => {
  const width=40, height=40, rgba=Buffer.alloc(width*height*4,255);
  const polygon=(l,t,r,b)=>[[l/width,t/height],[r/width,t/height],[r/width,b/height],[l/width,b/height]];
  const parts=[{kind:'image',polygon:polygon(1,1,39,39)},
    {kind:'image',fullPolygon:polygon(22,3,30,37)},
    {kind:'image',parentIndex:0}];
  const labels=new Uint8Array(width*height);
  for(let y=1;y<39;y++) for(let x=1;x<39;x++) labels[y*width+x]=1;
  for(let y=3;y<37;y++) for(let x=22;x<30;x++) labels[y*width+x]=2;
  for(let x=6;x<34;x++) labels[18*width+x]=3;
  const elements=[{label:1},{label:2},{label:3,inkRgb:[180,130,82]}];
  const regions=semanticRepairRegions(parts,{width,height,rgba},{labels,elements});
  assert.equal(regions.objects.find(r=>r.index===1).pixels[18*width+24],1);
  assert.equal(regions.parents.has(2),false);
});

test('source-supported thin edge correction cannot rewrite a remote change in the clean plate', () => {
  const width=21,height=21,rgba=Buffer.alloc(width*height*4,255);
  const clean=Buffer.from(rgba),labels=new Uint8Array(width*height),ink=[21,74,110];
  for(let y=6;y<15;y++) for(let x=5;x<15;x++) {
    rgba.set(ink,(y*width+x)*4);
    if(x!==14) labels[y*width+x]=1;
  }
  clean.set(ink,0);
  const result=semanticCleanEdges([{kind:'image'}],{rgba,width,height},{labels,elements:[{label:1,pixels:81}]},{rgba:clean,width,height});
  assert.equal(result.labels[10*width+14],1);
  assert.equal(result.labels[10*width+15],0);
  assert.equal(result.labels[0],0);
  assert.equal(labels[10*width+14],0);
});

test('two meeting silhouettes do not leave a diagonal trace in their clean background', () => {
  const width=40, height=32;
  const rgba=Buffer.alloc(width*height*4,255), clean=Buffer.from(rgba);
  const labels=new Uint8Array(width*height);
  for(let y=3;y<29;y++) for(let x=3;x<37;x++) {
    const i=y*width+x;
    rgba.set(x>y ? [169,61,48] : [24,70,120],i*4);
    if (Math.abs(x-y)>1) labels[i]=x>y ? 2 : 1;
  }
  const hole=[[.15,.18],[.21,.18],[.21,.26],[.15,.26]];
  const result=semanticCleanEdges([{kind:'image',holes:[hole]},{kind:'image',holes:[hole]}],{rgba,width,height},
    {labels,elements:[{label:1,pixels:200},{label:2,pixels:300}]},{rgba:clean,width,height});
  for(let k=10;k<27;k++) assert.notEqual(result.labels[k*width+k],0);
  assert.equal(result.labels[7*width+7],0);
  assert.equal(result.labels[width+18],0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { photoshopPixelHash, selectionEditMask, selectionReferencePng, selectPhotoshop, splitLatinWeight } from '../lib/photoshop.mjs';

function chunk(type, bytes) {
  const name = Buffer.from(type, 'ascii');
  const data = Buffer.concat([name, bytes]);
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  checksum.writeUInt32BE(crc32(data));
  return Buffer.concat([length, data, checksum]);
}

function fixture(rows, referenceFilter, changeMetadata) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  header[9] = 2;
  const pixelStream = Buffer.concat(rows.map((row, y) => {
    const compressedRow = row.map((value, x) => {
      if (referenceFilter === 1) return (value - (x >= 3 ? row[x - 3] : 0) + 256) % 256;
      if (referenceFilter === 2) return (value - (y ? rows[y - 1][x] : 0) + 256) % 256;
      return value;
    });
    return Buffer.from([referenceFilter, ...compressedRow]);
  }));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('tEXt', Buffer.from('Title\0' + changeMetadata)),
    chunk('IDAT', deflateSync(pixelStream)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const pixels = [
  [255, 0, 20, 114, 180, 20],
  [4, 150, 25, 0, 5, 66]
];

test('selects the intended Photoshop COM host across versions and refuses ambiguous or stale targets', () => {
  const old = { pid: 2020, major: 21, progId: 'Photoshop.Application.140' };
  const modern = { pid: 2026, major: 27, progId: 'Photoshop.Application.200' };
  const both = [old, modern];
  assert.equal(selectPhotoshop(both, { major: 21 }), old);
  assert.equal(selectPhotoshop(both, { expectedPid: modern.pid }), modern);
  assert.throws(() => selectPhotoshop(both, { expectedPid: old.pid, major: modern.major }), { code: 'photoshop_version' });
  assert.throws(() => selectPhotoshop(both), { code: 'photoshop_ambiguous' });
  assert.throws(() => selectPhotoshop(both, { expectedPid: 2000 }), { code: 'photoshop_restarted' });
  assert.throws(() => selectPhotoshop([old, { ...old, pid: 2001 }], { expectedPid: old.pid }), { code: 'photoshop_ambiguous' });
  assert.throws(() => selectPhotoshop([{ ...old, progId: null }]), { code: 'photoshop_com_unavailable' });
});

test('same capture pixels give the same digest across PNG filters and metadata', () => {
  const first = photoshopPixelHash(fixture(pixels, 0, 'first Photoshop snapshot'));
  assert.equal(photoshopPixelHash(fixture(pixels, 1, 'another name')), first);
  assert.equal(photoshopPixelHash(fixture(pixels, 2, 'another timestamp')), first);
});

test('changed source pixels are distinguishable from the captured image', () => {
  const edited = [pixels[0], [...pixels[1]]];
  edited[1][4] += 1;
  assert.notEqual(
    photoshopPixelHash(fixture(pixels, 1, 'original')),
    photoshopPixelHash(fixture(edited, 2, 'original'))
  );
});

test('non-PNG and malformed Photoshop capture data are rejected', () => {
  assert.throws(() => photoshopPixelHash(Buffer.from('not an image')), /PNG/);
  assert.throws(() => photoshopPixelHash(fixture(pixels, 0, '').subarray(0, 45)), /PNG|文件不完整/);
});
test('active-layer capture never toggles an already visible Photoshop Background', async () => {
  const script = await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8');
  const context = {};
  runInNewContext(script, context);
  const background = {
    get visible() { return true; },
    set visible(value) { throw new Error('Photoshop Show is unavailable for this Background'); }
  };
  assert.doesNotThrow(() => context.pswbIsolate({ layers: [background] }, [0]));
});

test('isolating a nested group keeps its child visibility and excludes siblings at each level', async () => {
  const host = {};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), host);
  const visibleChild = {id:4,visible:true}, hiddenChild = {id:5,visible:false};
  const target = {id:3,typename:'LayerSet',visible:false,layers:[visibleChild,hiddenChild]};
  const sibling = {id:6,visible:true}, rootSibling = {id:1,visible:true};
  const group = {id:2,typename:'LayerSet',visible:false,layers:[sibling,target]};
  const copy = {layers:[rootSibling,group]};
  const indices = host.pswbFindLayerPath(copy.layers,3,[]);
  assert.deepEqual(Array.from(indices),[1,1]);
  host.pswbIsolate(copy,indices);
  assert.deepEqual([rootSibling,group,sibling,target,visibleChild,hiddenChild].map(layer => layer.visible),
    [false,true,false,true,true,false]);
});

async function placeSmartObject({ sourceSize, initialFrame, target, fit }) {
  const host = {File:class {}, ActionDescriptor:class {putPath() {}}, AnchorPosition:{MIDDLECENTER:1,TOPLEFT:2},
    ElementPlacement:{INSIDE:1}, DialogModes:{NO:1}, stringIDToTypeID:s=>s};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), host);
  const group = {typename:'LayerSet',id:8};
  host.pswbPx = n => n;
  host.pswbFrame = layer => layer.frame;
  host.pswbSourceSize = () => sourceSize;
  const doc = {}, placed = {
    parent: {typename:'Document'}, frame:initialFrame,
    move(parent) { this.parent = parent; },
    resize(percentX,percentY,anchor) {
      const [left,top,right,bottom] = this.frame;
      const width = Math.round((right-left)*percentX/100);
      const height = Math.round((bottom-top)*percentY/100);
      const x = anchor === host.AnchorPosition.MIDDLECENTER ? Math.round(left+(right-left-width)/2) : left;
      const y = anchor === host.AnchorPosition.MIDDLECENTER ? Math.round(top+(bottom-top-height)/2) : top;
      this.frame = [x,y,x+width,y+height];
    },
    translate(x,y) { this.frame = this.frame.map((n,i) => n + Math.round(i % 2 ? y : x)); }
  };
  host.executeAction = () => { doc.activeLayer = placed; };
  assert.equal(host.pswbPlace(doc,group,'result.png',target,'result',fit),placed);
  assert.equal(placed.parent,group);
  assert.equal(placed.name,'result');
  return placed.frame;
}

test('smart-object placement uses its full transformed frame and centers portrait outputs for cover and contain', async () => {
  for (const [fit,expected] of [['cover',[20,-50,100,110]],['contain',[55,20,65,40]]]) {
    const frame = await placeSmartObject({fit,sourceSize:[20,40],initialFrame:[244,145,264,185],target:[20,20,100,40]});
    assert.deepEqual(frame,expected);
  }
});

test('FJ-07 selection receives the same 559x355 smart object from both Photoshop placement previews', async () => {
  const target = [212,362,771,717];
  for (const previewHeight of [812,813]) {
    const frame = await placeSmartObject({fit:'cover',sourceSize:[1574,999],initialFrame:[0,74,1280,74+previewHeight],target});
    assert.deepEqual(frame,target,'Preview height '+previewHeight+' must not alter the final pixel coordinates');
  }
});

test('reconstruction fits tiny provider rounding isotropically and rejects a different composition ratio', async () => {
  assert.deepEqual(await placeSmartObject({fit:'reconstruction',sourceSize:[1000,496],
    initialFrame:[0,0,1000,496],target:[0,0,1000,500]}), [-4,0,1004,500]);
  await assert.rejects(placeSmartObject({fit:'reconstruction',sourceSize:[1024,1024],
    initialFrame:[0,0,1024,1024],target:[0,0,1200,800]}), {code:'photoshop_split_aspect'});
});

test('linework sampling uses the same cover and centre crop as the PSD on a rounded provider canvas', async () => {
  const steps=[];
  const doc={width:{as:()=>1000},height:{as:()=>496},mode:'RGB',convertProfile(){},
    resizeImage(w,h){steps.push([w,h]);},crop(rect){steps.push(Array.from(rect));},
    close(){steps.push('closed');}};
  const host={app:{open:()=>doc},File:class{},DocumentMode:{RGB:'RGB'},BitsPerChannelType:{EIGHT:8},
    Intent:{RELATIVECOLORIMETRIC:1},ResampleMethod:{BICUBIC:1},SaveOptions:{DONOTSAVECHANGES:0}};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url),'utf8'),host);
  host.pswbPx=v=>v;
  host.pswbSavePng=(_,path)=>steps.push(path);
  host.pswbSplitRepairPreview({imagePath:'candidate.jpg',inputPath:'preview.png',width:1000,height:500});
  assert.deepEqual(steps,[[1008,500],[4,0,1004,500],'preview.png','closed']);
});

test('opening a generated image leaves its independent copy active and releases the transport document', async () => {
  const closed = [], copy = {id:222,close() { closed.push(this.id); }};
  const transport = {id:211,duplicate(name,merged) {
    assert.equal(name,'Result'); assert.equal(merged,false);
    return copy;
  },close() { closed.push(this.id); }};
  const host = {File:class {constructor(name) { this.name = name; }},SaveOptions:{DONOTSAVECHANGES:1},
    app:{open(file) { assert.equal(file.name,'private.png'); return transport; }}};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), host);
  host.pswbDocumentInfo = doc => ({id:doc.id});
  const request = {name:'Result',imagePath:'private.png'};
  assert.equal(host.pswbOpenResult(request).document.id,copy.id);
  assert.equal(host.app.activeDocument,copy);
  assert.deepEqual(closed,[transport.id]);
  closed.length = 0;
  host.pswbDocumentInfo = () => { throw Error('Unable to inspect document'); };
  assert.throws(() => host.pswbOpenResult(request),/Unable to inspect/);
  assert.deepEqual(closed,[transport.id,copy.id]);
});

test('unreadable WebP identifies the 23.2 native format threshold only after the installed decoder fails', async () => {
  const host = { app: { version: '20.0.10' } };
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), host);
  const nativeError = new Error('Unsupported format');
  for (const version of ['20.0.10', '21.2', '22.3', '23.0.1', '23.1.0']) {
    host.app.version = version;
    assert.throws(() => host.pswbReportImportError(nativeError, 'mask.WEBP'), {code:'photoshop_webp'});
  }
  for (const [version, file] of [['23.2.0', 'input.webp'], ['28.0.0', 'input.webp'], ['20.0.0', 'input.png']]) {
    host.app.version = version;
    assert.throws(() => host.pswbReportImportError(nativeError, file), error => error === nativeError);
  }
});

test('split places overlay text above its background and returns IDs in plan order', async () => {
  const host = {};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), host);
  const group = { id: 6, layers: [] };
  const doc = { id: 4, selection: {deselect() {}}, layerSets: {add: () => group} };
  const place = name => {
    const layer = { name, id: group.layers.length + 1 };
    group.layers.unshift(layer);
    return layer;
  };
  host.pswbPlace = (_doc, _group, _path, _target, name) => place(name);
  host.pswbText = (_group, part) => place(part.name);
  const plan = [{kind:'image', name:'Background', box:[0,0,1,1]}, {kind:'text', name:'Title', box:[0,0,1,1]}];
  const result = host.pswbSplit(doc, {parts: plan, bounds:[0,0,10,10], name:'Layers'});
  assert.deepEqual(group.layers.map(layer => layer.name), ['Title', 'Background']);
  assert.deepEqual(Array.from(result.layerIds), [1, 2]);
});

test('native split detection ignores blank and hidden layers while preserving native text in nested PSD groups', async () => {
  const host = {LayerKind:{NORMAL:'normal', TEXT:'text'}};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), host);
  function layer(name, size, kind='normal', visible=true) {
    return { name, kind, visible, typename:'ArtLayer', bounds:[0,0,size,size].map(n => ({as:()=>n})) };
  }
  const roots=[layer('隐藏备份',4,'normal',false), layer('空白',0), layer('平面',4)];
  assert.equal(host.pswbSplitInventory(roots).layered, false);
  roots.push({typename:'LayerSet', visible:true, layers:[layer('标题',1,'text')]});
  const info=host.pswbSplitInventory(roots);
  assert(info.layered); assert.equal(info.visibleCount,2); assert.deepEqual(Array.from(info.names),['平面','标题']);
  const points=host.pswbRegionPoints([5,10,105,210], {box:[0,0,1,1],polygon:[[0.1,0.5],[0.2,0.6],[0.9,0.5]]});
  assert.deepEqual(JSON.parse(JSON.stringify(points)), [[15,110],[25,130],[95,110]]);
});

test('one-click analysis recognizes a single placed flat image and the older unmasked region result', async () => {
  const host = {LayerKind:{NORMAL:'normal', SMARTOBJECT:'smart', TEXT:'text'}};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), host);
  function layer(name, kind, id) {
    return {name, kind, id, typename:'ArtLayer',visible:true, bounds:[0,0,512,512].map(n=>({as:()=>n}))};
  }
  const smart = layer('置入海报','smart',2);
  assert.equal(host.pswbSplitInventory([smart],true).layered,false);
  assert.equal(host.pswbSplitInventory([smart],false).layered,true);
  const doc = {name:'海报 · 分层副本.psd',layers:[layer('背包','normal',8), layer('其余原图像素','normal',4)]};
  host.pswbHasMask = () => false;
  assert.equal(host.pswbOldRegionCopy(doc),true);
  host.pswbHasMask = id => id === 8;
  assert.equal(host.pswbOldRegionCopy(doc),false);
  const previous={name:'用户重命名.psd',layers:[...doc.layers,layer('推测背景 · 移开元素后可见','normal',1)]};
  assert.equal(host.pswbOldSemanticCopy(previous),true);
  previous.layers[2].name='AI 重构 · 背景';
  assert.equal(host.pswbOldSemanticCopy(previous),false);
});

test('AI reconstruction belongs to the same movable group and is masked below the original pixels', async () => {
  const host = {ElementPlacement:{PLACEBEFORE:'before',PLACEAFTER:'after',INSIDE:'in'}};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), host);
  const moves = [], masks = [];
  const group = {move(anchor,placement){moves.push(['group',anchor.id,placement]);}};
  const layer = {id:10,move(anchor,placement){assert.equal(anchor,group);moves.push(['original',placement]);}};
  const generated={id:11,move(anchor,placement){moves.push(['patch',anchor.id,placement]);}};
  const doc={layerSets:{add:()=>group},width:{as:()=>600},height:{as:()=>400},selection:{deselect(){}}};
  host.pswbPlace=(dest,owner,path,target,name,fit)=>{
    assert.equal(dest,doc); assert.equal(owner,group); assert.equal(path,'repair.png');
    assert.deepEqual(Array.from(target),[0,0,600,400]); assert.equal(fit,'reconstruction');
    return generated;
  };
  host.pswbLoadElementMask=(_,mask)=>masks.push(mask);
  host.pswbSelectLayer=id=>masks.push(id);
  host.pswbAddSelectionMask=()=>masks.push('apply');
  assert.equal(host.pswbAddReconstruction(doc,layer,'背包','repair.png','occlusion.png',null),group);
  assert.deepEqual(moves,[['group',10,'before'],['original','in'],['patch',10,'after']]);
  assert.deepEqual(masks,['occlusion.png',11,'apply']);
});

test('stacks parent artwork inside one movable asset, preserving independent overlying elements', async () => {
  const host={ElementPlacement:{PLACEBEFORE:'before',INSIDE:'inside'}};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url),'utf8'),host);
  const parent={typename:'LayerSet',layers:[{id:10}]}, moves=[];
  const parts=[{name:'书',kind:'image'}, {name:'框',kind:'image',parentIndex:0},
    {name:'章',kind:'image',parentIndex:0}, {name:'笔',kind:'image'}, {name:'标题',kind:'text',text:'ABC'}];
  const units=[parent,{id:12},{id:13},{id:14},{id:15}];
  host.pswbEmbedUnit=(_,layer,name)=>({
    id:layer.id || 20, name,
    move(anchor,placement) {
      assert.equal(placement,'before'); assert.equal(anchor,parent.layers[0]); moves.push(name); parent.layers.unshift(this);
    }
  });
  const result=host.pswbObjectStack({},parts,units);
  assert.deepEqual(moves,['框','章']);
  assert.deepEqual(parent.layers.slice(0,2).map(layer=>layer.name),['章','框']);
  assert.deepEqual(Array.from(result.ids),[20,14,15]);
  assert.deepEqual(Array.from(result.names),['书','笔','标题']);
  assert.equal(result.attachedCount,2);
});

test('recognizes the generated compound backdrop and locks its combined pixels at the bottom', async () => {
  const host={LayerKind:{NORMAL:'normal',SMARTOBJECT:'smart'}};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url),'utf8'),host);
  function art(kind,name) { return {kind,name,typename:'ArtLayer'}; }
  const merged={};
  const original=art('normal','其余原图像素'), repair=art('smart','AI 重构 · 背景');
  const back={typename:'LayerSet',id:31,name:'背景',visible:false,layers:[original,repair],merge() {
    assert.equal(this.visible,true); return merged;
  }};
  const doc={layers:[art('normal','前景'),back]};
  assert.equal(host.pswbLegacyMovableCopy(doc),true);
  const keys=[];
  host.pswbSelectLayer=id=>keys.push(id);
  host.pswbLockBackground(doc,back);
  assert.deepEqual(keys,[31]);
  assert.deepEqual(merged,{name:'背景',visible:false,allLocked:true});
  repair.name='其他补图';
  assert.equal(host.pswbLegacyMovableCopy(doc),false);
  const remainder=art('normal','其余原图像素');
  const pair={typename:'LayerSet',name:'玻璃瓶',layers:[art('normal','原图可见部分'),art('smart','AI 重构 · 玻璃瓶')]};
  assert.equal(host.pswbLegacyMovableCopy({layers:[pair,remainder]}),true);
  assert.equal(host.pswbLegacyMovableCopy({layers:[art('normal','玻璃瓶'),remainder]}),false);
  pair.layers[1].name='不同图层';
  assert.equal(host.pswbLegacyMovableCopy({layers:[pair,remainder]}),false);
});

test('linking original glyphs to replacement text preserves all previous visibility choices', async () => {
  const host={};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url),'utf8'),host);
  for (const showGroup of [true,false]) for (const showType of [true,false]) {
    const group={visible:showGroup}, type={visible:showType};
    const glyph={visible:!showType,link() { type.visible=true; glyph.visible=true; group.visible=true; }};
    host.pswbLinkType(group,glyph,type);
    assert.equal(group.visible,showGroup); assert.equal(type.visible,showType); assert.equal(glyph.visible,!showType);
  }
});

test('editable text chooses an installed face, preserving requested family and using weight evidence for Latin fallbacks', async () => {
  const host={};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx',import.meta.url),'utf8'),host);
  const fonts=[
    {family:'Arial',style:'Regular',postScriptName:'ArialMT'},
    {family:'Arial',style:'Bold',postScriptName:'Arial-BoldMT'},
    {family:'My Serif',style:'Regular',postScriptName:'MySerif-Regular'},
    {family:'My Serif',style:'Bold Italic',postScriptName:'MySerif-BoldItalic'}];
  fonts.getByName = name => {const f=fonts.find(row=>row.postScriptName===name);if(!f)throw Error();return f;};
  const face=part=>host.pswbTextFont(fonts,{text:'FIELD NOTES',...part})?.postScriptName;
  assert.equal(face({fontFamily:'My Serif',fontStyle:'bold italic'}),'MySerif-BoldItalic');
  assert.equal(face({fontFamily:'MySerif-BoldItalic'}),'MySerif-BoldItalic');
  assert.equal(face({fontFamily:'Missing Face',inferredWeight:'bold'}),'Arial-BoldMT');
  assert.equal(face({}),'ArialMT');
  assert.equal(face({text:'标题',fontFamily:'缺失字体'}),undefined);
  const h=30,w=100,part={text:'FIELD NOTES',box:[0,0,1,1]};
  function stems(stroke) {
    const labels=new Uint8Array(w*h);
    for(let x=2;x<w-10;x+=12) for(let y=2;y<h-2;y++) labels.fill(1,y*w+x,y*w+x+stroke);
    return {width:w,height:h,labels};
  }
  assert.equal(splitLatinWeight(part,stems(6),1),'bold');
  assert.equal(splitLatinWeight(part,stems(2),1),undefined);
});

test('cropped editing mask inverts grayscale to RGBA alpha and preserves feather values', () => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(5);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  // An unselected first row, then a Sub-filtered row decoding to 30, 0, 128, 255, 12.
  const source = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0, 0, 1, 30, 226, 128, 127, 13]))),
    chunk('IEND', Buffer.alloc(0))]);
  const mask = selectionEditMask(source, [1, 1, 4, 2]);
  assert.equal(mask.readUInt32BE(16), 3);
  assert.equal(mask.readUInt32BE(20), 1);
  assert.equal(mask[25], 6);
  const dataIndex = mask.indexOf(Buffer.from('IDAT')) + 4;
  const pixels = inflateSync(mask.subarray(dataIndex, dataIndex + mask.readUInt32BE(dataIndex - 8)));
  assert.deepEqual([...pixels], [0, 0, 0, 0, 255, 0, 0, 0, 127, 0, 0, 0, 0]);
  assert.throws(() => selectionEditMask(source, [0, 1, 6, 2]), /裁剪范围/);
});

test('selection reference removes unselected RGB and multiplies layer alpha by the feathered mask', () => {
  function png(width, type, rows) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(1, 4);
    header[8] = 8; header[9] = type;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
      chunk('IDAT', deflateSync(Buffer.from([0, ...rows]))), chunk('IEND', Buffer.alloc(0))]);
  }
  const photo = png(3, 6, [255, 50, 50, 255, 120, 40, 30, 128, 4, 5, 6, 255]);
  const mask = png(5, 0, [80, 0, 128, 255, 80]);
  const result = selectionReferencePng(photo, mask, [1, 0, 4, 1]);
  const start = result.indexOf(Buffer.from('IDAT')) + 4;
  assert.deepEqual([...inflateSync(result.subarray(start, start + result.readUInt32BE(start - 8)))],
    [0, 0, 0, 0, 0, 120, 40, 30, 64, 4, 5, 6, 255]);
});

test('transparent-key RGB pixels remain invisible in the feathered selection reference', () => {
  function png(type, row, transparency) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(2); header.writeUInt32BE(1,4);
    header[8] = 8; header[9] = type;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
      ...(transparency ? [chunk('tRNS',transparency)] : []),chunk('IDAT',deflateSync(Buffer.from([0,...row]))),
      chunk('IEND',Buffer.alloc(0))]);
  }
  const reference = png(2,[12,108,254,12,108,253],Buffer.from([0,12,0,108,0,254]));
  const mask = png(0,[255,48]);
  const result = selectionReferencePng(reference,mask,[0,0,2,1]);
  const start = result.indexOf(Buffer.from('IDAT')) + 4;
  assert.deepEqual([...inflateSync(result.subarray(start,start + result.readUInt32BE(start - 8)))],
    [0,0,0,0,0,12,108,253,48]);
});

test('host compares the current document and layer before reading any image data', async () => {
  const context = {};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8'), context);
  const request = { expectedTarget: { documentId: 11, layerId: 3 } };
  for (const doc of [{ id: 13, activeLayer: { id: 3 } }, { id: 11, activeLayer: { id: 4 } }]) {
    assert.throws(() => context.pswbCapture(doc, request), error => error.code === 'photoshop_target_changed');
  }
});

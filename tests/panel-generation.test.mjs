import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { crc32, deflateSync } from 'node:zlib';
import { createJobs, describeTask } from '../lib/jobs.mjs';
import { generateImage } from '../lib/providers.mjs';
import { pngChunk } from '../lib/images.mjs';
import { reconstructSplit } from '../lib/split-reconstruction.mjs';

const role = { model: 'fixture', baseUrl: 'http://127.0.0.1', secret: 'fixture' };
const profile = { image: role, vision: role };
const store = { credentials: async () => role };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=', 'base64');
const upload = { name: 'material.png', data: png.toString('base64') };
const owner = 'local-test';

async function workDir() {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  return mkdtemp(join(work, 'panel-candidates-'));
}
function directory(work, id) {
  return join(work, 'jobs', createHash('sha256').update(owner).digest('hex'), id);
}

test('a changed Photoshop history stops Agent canvas and selection captures before provider dispatch', async () => {
  const host = {};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url),'utf8'),host);
  host.pswbHistory = () => ({id:17});
  const doc = {id:3,activeLayer:{id:8}};
  let submitted = 0;
  const jobs = createJobs(await workDir(), {photoshop:{
    async capturePhotoshop({scope,expectedTarget}) {
      return host.pswbCapture(doc,{scope,expectedTarget});
    }
  }, async generateImage() { submitted++; }},
  {async credentials() { assert.fail('stale source must not use provider credentials'); }});
  const baseTarget = {documentId:doc.id,layerId:doc.activeLayer.id,pid:123};
  const expectedTarget = {...baseTarget,historyId:16};
  for (const [action,source] of [['reference','document'],['retouch',undefined]]) {
    const task = {action,source,prompt:'调整色调',expectedTarget};
    await assert.rejects(jobs.enqueue(owner,task,profile), error => error.status === 409 && /取图前/.test(error.message));
    assert.throws(() => describeTask({...task,expectedTarget:{...baseTarget,historyId:-1}},profile),{status:400});
    assert.deepEqual(describeTask({...task,expectedTarget:baseTarget},profile).expectedTarget,baseTarget);
  }
  assert.equal(submitted,0);
  assert.equal((await jobs.list(owner)).length,0);
});
async function finished(jobs, id) {
  for (let i = 0; i < 100; i++) {
    const job = (await jobs.list(owner)).find(row => row.id === id);
    if (!['running', 'queued', 'applying'].includes(job.status)) return job;
    await delay(15);
  }
  assert.fail('Generation did not finish');
}
function maskFixture() {
  function chunk(name, data) {
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4), type = Buffer.from(name);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([size, type, data, checksum]);
  }
  const header = Buffer.from(png.subarray(16, 29));
  header[9] = 0;
  return Buffer.concat([png.subarray(0, 8), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

test('candidate options accept panel presets and preserve existing single-request digests', () => {
  const plain = { action: 'generate', prompt: 'design' };
  assert.deepEqual(describeTask(plain, profile), describeTask({ ...plain, options: { count: 1, size: 'auto' } }, profile));
  assert.equal(describeTask({ ...plain, options: { count: 3, size: '7104x2368' } }, profile).count, 3);
  for (const options of [{ count: 0 }, { count: 4 }, { size: 'not a size' }, { size: '0x1024' }]) {
    assert.throws(() => describeTask({ ...plain, options }, profile), { status: 400 });
  }
});

test('CEP requires only the models actually invoked by each workflow', () => {
  const panel = { panelWorkflows: true };
  const imageOnly = { image: role, vision: {} }, noKeys = { image: {}, vision: {} };
  const requests = [
    [{ action: 'cutout' }, noKeys],
    [{ action: 'prompt', prompt: 'copy' }, { image: {}, vision: role }],
    [{ action: 'series', prompts: ['front', 'side'] }, imageOnly],
    [{ action: 'batch', prompt: 'cover', files: [upload] }, imageOnly]
  ];
  for (const [body, settings] of requests) {
    assert.equal(describeTask(body, settings, panel).action, body.action);
    assert.throws(() => describeTask(body, settings), { status: 403 });
  }
  assert.equal(describeTask({ action: 'split' }, noKeys, panel).maxParts, 8);
  assert.throws(() => describeTask({ action: 'split', options: { splitMode: 'regions' } }, imageOnly, panel), { status: 403 });
  assert.equal(describeTask({ action: 'split', options: { splitMode: 'regions', maxParts: 24 } }, { image: {}, vision: role }, panel).maxParts, 24);
  assert.throws(() => describeTask({ action: 'split', options: { maxParts: 25 } }, profile, panel), { status: 400 });
  assert.equal(describeTask({ action: 'split' }, profile, panel).action, 'split');
});

test('native split copies existing PSD layers without exporting RGB or asking either provider', async () => {
  const work = await workDir(), calls = [];
  const snapshot = {documentId:17, nativeSplit:{visibleCount:2, names:['标题', '产品']}};
  const jobs = createJobs(work, { photoshop:{
    async capturePhotoshop(options) {
      assert.equal(options.forSplit, true); assert.equal(options.splitMode, 'auto');
      return snapshot;
    },
    async splitPhotoshop(options) { calls.push(options); return {documentId:18}; }
  }}, {credentials(){throw new Error('Native split asked for credentials');}});
  const {id} = await jobs.enqueue(owner, { action:'split' }, {image:{}, vision:{}}, {panelWorkflows:true});
  const result = await finished(jobs, id);
  assert.equal(result.splitMode, 'native'); assert.equal(result.status, 'ready');
  assert.match(result.text, /标题/);
  const applied = await jobs.apply(owner, id, {}, {localResultOnly:true});
  assert.equal(applied.status, 'applied'); assert.match(applied.message, /分层副本/);
  assert.deepEqual(calls, [{snapshot, parts:undefined, mode:'native'}]);
});

test('region split takes one vision pass, keeps whole-canvas polygons and never synthesizes a replacement', async () => {
  const work = await workDir(), images = [], visits = [], applications = [];
  const contour = [[0.1, 0.125], [0.375, 0.125], [0.25, 0.5]];
  const deps = {
    async generateImage(...args) { images.push(args); throw Error('Unexpected generation'); },
    async askVision(config, req) {
      visits.push(req); assert.equal(config, role); assert.deepEqual(req.reference.bytes, png);
      return JSON.stringify({parts:[
        {kind:'text', name:'招牌字', polygon:contour, text:'不应重排'},
        {kind:'image', name:'袋子', box:[0.1, 0.2, 0.3, 0.4], polygon:[[0,0],[0,0],[0,0]]},
        {kind:'image', name:'超过上限', box:[0.5,0.5,0.5,0.5]}
      ]});
    },
    photoshop:{
      async capturePhotoshop({directory, forSplit, splitMode}) {
        assert(forSplit); assert.equal(splitMode, 'regions');
        const inputPath = join(directory, 'source.png'); await writeFile(inputPath, png);
        return {scope:'document', inputPath};
      },
      async splitPhotoshop(args) { applications.push(args); return {documentId:10, layerIds:[1,2]}; }
    }
  };
  let jobs = createJobs(work, deps, {credentials:async credential => {assert.equal(credential, role); return role;}});
  const {id} = await jobs.enqueue(owner, {action:'split', options:{splitMode:'regions', maxParts:2}},
    {image:{}, vision:role}, {panelWorkflows:true});
  assert.equal((await finished(jobs, id)).status, 'ready');
  jobs = createJobs(work, deps, store);
  const applied = await jobs.apply(owner, id, {}, {localResultOnly:true});
  assert.equal(applied.splitMode, 'regions'); assert.match(applied.message, /2 个区域/);
  assert.equal(visits.length,1); assert.deepEqual(images,[]);
  assert.deepEqual(applications[0].parts, [
    {kind:'text', name:'招牌字', box:[0.1, 0.125, 0.375 - 0.1, 0.375], polygon:contour},
    {kind:'image', name:'袋子', box:[0.1,0.2,0.3,0.4]}
  ]);
});

test('one-click recognition opens a single layered document and reuses its plan after recoverable host failure', async () => {
  const work = await workDir(), applications = [];
  let modelCalls = 0, imageCalls = 0;
  const deps = {
    async askVision(_, request) {
      modelCalls++;
      assert(request.json && request.reference);
      return JSON.stringify({background:'横向木纹',parts:[{kind:'text', name:'品名', text:'野外\n装备', color:'#122844', fontFamily:'Microsoft YaHei', fontStyle:'Bold', box:[0.1,0.1,0.5,0.2]}]});
    },
    async generateImage(_, request) {
      imageCalls++;
      assert.deepEqual(request.references[0].bytes,png);
      assert.deepEqual(request.mask, png);
      assert.match(request.prompt,/横向木纹/);
      return {bytes:maskFixture()};
    },
    photoshop:{
      async capturePhotoshop({directory, splitMode}) {
        assert.equal(splitMode, 'semantic');
        const inputPath = join(directory, 'source.png'); await writeFile(inputPath, png);
        return {scope:'document', inputPath};
      },
      async splitPhotoshop(args) {
        applications.push(args);
        if (applications.length === 1) throw Object.assign(new Error('Photoshop busy'), {safeToRetry:true});
        return {layerIds:[8], names:['品名'], editableTextCount:1};
      },
      async prepareSplitReconstruction() {return {backgroundMask:png, objects:[]};}
    }
  };
  let jobs = createJobs(work, deps, store);
  const {id} = await jobs.enqueue(owner, {action:'split', options:{splitMode:'semantic'}}, profile, {panelWorkflows:true});
  const first = await finished(jobs, id);
  assert.equal(first.status,'ready'); assert.equal(first.canApply,true); assert.equal(applications.length,1);
  jobs = createJobs(work,deps,store);
  const result = await jobs.apply(owner, id, {}, {localResultOnly:true});
  assert.equal(result.status,'applied'); assert.equal(result.splitMode, 'semantic'); assert.match(result.message,/可修改文字/);
  assert.equal(applications[1].parts[0].text, '野外\r装备');
  assert.equal(applications[1].parts[0].color, '#122844');
  assert.equal(applications[1].parts[0].fontFamily, 'Microsoft YaHei');
  assert.equal(applications[1].parts[0].fontStyle, 'bold');
  assert.deepEqual(await readFile(applications[1].reconstruction.backgroundPath), maskFixture());
  assert.equal((await jobs.apply(owner,id,{}, {localResultOnly:true})).status,'applied');
  assert.equal(applications.length,2); assert.equal(modelCalls,1); assert.equal(imageCalls,1);
});

test('semantic reconstruction saves hidden object repairs and never substitutes interpolation for a failed model', async () => {
  const polygon=[[0.1,0.1],[0.8,0.1],[0.8,0.8],[0.1,0.8]];
  for (const rejectStep of [0,1,2]) {
    const work=await workDir(), applied=[];
    let requests=0;
    const jobs=createJobs(work,{
      askVision:async()=>JSON.stringify({parts:[{kind:'image',name:'无有效轮廓'},
        {kind:'image',name:'皮包',polygon,fullPolygon:polygon,restore:'补全皮纹'},
        {kind:'image',name:'金线',polygon,parentIndex:1,style:'linework',color:'#DBAE63'},
        {kind:'text',name:'标题',parentIndex:-1,box:[0.3,0.3,0.3,0.1]}]}),
      generateImage:async(_, input)=>{
        requests++;
        if(requests===rejectStep) throw Error('上游编辑失败');
        if(requests===2) {
          assert.match(input.prompt,/补全皮纹/);
          assert.match(input.prompt,/保留并补齐属于这个物件的「金线」/);
          assert.match(input.prompt,/「印字」会另存为可编辑层/);
        }
        return {bytes:maskFixture()};
      },
      photoshop:{
        async capturePhotoshop({directory}) {
          const inputPath=join(directory,'source.png'); await writeFile(inputPath,png);return {inputPath};
        },
        async prepareSplitReconstruction({parts}){
          assert.deepEqual(parts[0].fullPolygon,polygon);assert.equal(parts[1].style,'linework');
          assert.equal(parts[1].parentIndex,0);
          assert.equal(parts[2].parentIndex,-1);
          return {backgroundMask:png, objects:[{index:0,mask:png,sharedPrints:['金线'],separateDetails:['印字']},{index:1,mask:png,reuseFrom:0}]};
        },
        async splitPhotoshop(args){applied.push(args);return {layerIds:[1,2]};}
      }
    },store);
    const {id}=await jobs.enqueue(owner,{action:'split',options:{splitMode:'semantic'}},profile,{panelWorkflows:true});
    const state=await finished(jobs,id);
    assert.equal(state.status,['applied','failed','partial'][rejectStep]);
    if (rejectStep===1) {assert.equal(state.canApply,false);assert.equal(applied.length,0);}
    if (rejectStep===2) {assert.equal(state.canApply,true);await jobs.apply(owner,id,{}, {localResultOnly:true});}
    if (rejectStep!==1) {
      const assets=applied[0].reconstruction;
      assert.deepEqual(await readFile(assets.backgroundPath),maskFixture());
      assert.deepEqual(assets.objects.map(item=>item.index),rejectStep===0?[0,1]:[]);
      if(rejectStep===0) assert.equal(assets.objects[0].path,assets.objects[1].path);
    }
    assert.equal(requests,rejectStep===1?1:2);
  }
});

test('one-click native PSD split opens immediately, with no provider configured', async () => {
  let copies = 0;
  const jobs = createJobs(await workDir(), {photoshop:{
    async capturePhotoshop() { return {documentId:7, nativeSplit:{visibleCount:2, names:['文字','矢量']}}; },
    async splitPhotoshop({mode}) { copies++; assert.equal(mode,'native'); return {documentId:8}; }
  }}, {credentials(){throw Error('Unneeded provider');}});
  const {id} = await jobs.enqueue(owner,{action:'split',options:{splitMode:'semantic'}},{image:{},vision:{}},{panelWorkflows:true});
  const result = await finished(jobs,id);
  assert.equal(result.status,'applied'); assert.equal(result.splitMode,'native'); assert.equal(copies,1);
  assert.match(result.message, /保留原有图层，本次没有调用模型/);
});

test('a pasted poster above a base layer can be re-analysed as the whole composite or just the selected layer', async () => {
  const unit = n => ({as:() => n});
  const layers = ['置入的商品海报','底色'].map((name, i) => ({id:11+i, name, typename:'ArtLayer',
    kind:i ? 'normal' : 'smart', visible:true, bounds:[0,0,1024,768].map(unit)}));
  const doc = {id:3,name:'商品.psd',activeLayer:layers[0],layers,width:unit(1024),height:unit(768),
    duplicate() {return {layers:layers.map(layer => ({...layer})), selection:{deselect(){}},
      crop(){}, mode:'rgb', convertProfile(){}, close(){}};}};
  const host = {LayerKind:{NORMAL:'normal',SMARTOBJECT:'smart'}, app:{activeDocument:doc},
    BitsPerChannelType:{EIGHT:8}, DocumentMode:{RGB:'rgb'}, Intent:{RELATIVECOLORIMETRIC:1},
    SaveOptions:{DONOTSAVECHANGES:0}};
  runInNewContext(await readFile(new URL('../lib/ps-host.jsx', import.meta.url),'utf8'), host);
  host.pswbHistory = () => ({id:8});
  host.pswbPx = n => n;
  const captures = [];
  host.pswbSavePng = copy => captures.push(copy.layers.filter(layer=>layer.visible).map(layer=>layer.name));
  let visionCalls = 0;
  const jobs = createJobs(await workDir(), {
    async askVision() {
      visionCalls++;
      return JSON.stringify({parts:[{kind:'image',name:'瓶子',box:[0.1,0.1,0.4,0.7]}]});
    },
    photoshop: {
      async capturePhotoshop({directory, scope, splitMode, forSplit, expectedTarget}) {
        const inputPath = join(directory,'poster.png');
        const captured = host.pswbCapture(doc, {inputPath,scope,splitMode,forSplit,expectedTarget});
        if (captured.nativeSplit) return captured;
        await writeFile(inputPath,png);
        assert.equal(captured.layerId, scope === 'layer' ? doc.activeLayer.id : null);
        return {...captured,inputPath,scope};
      },
      async prepareSplitReconstruction() {return {backgroundMask:null,objects:[]};},
      async splitPhotoshop() {return {layerIds:[10]};}
    }
  }, store);
  for (const [scope,requestedMode,expectedMode] of [
    ['document','semantic','native'], ['layer','rebuild','semantic'], ['document','rebuild','semantic']
  ]) {
    const {id} = await jobs.enqueue(owner,{action:'split', source:scope,
      expectedTarget:{documentId:doc.id,layerId:doc.activeLayer.id},options:{splitMode:requestedMode}},profile,{panelWorkflows:true});
    const job = await finished(jobs,id);
    assert.equal(job.status,'applied',job.error);
    assert.equal(job.splitMode,expectedMode);
  }
  assert.equal(visionCalls,2);
  assert.deepEqual(captures,[['置入的商品海报'],['置入的商品海报','底色']]);
  assert.deepEqual(doc.layers.map(layer => layer.visible), [true,true]);
  assert.equal(host.app.activeDocument, doc);
});

test('an image editor returning a transparent hole stops before billing for object repair; transparency outside the patch is valid', async () => {
  function rgba(alphas, red) {
    const header=Buffer.alloc(13);
    header.writeUInt32BE(2); header.writeUInt32BE(1,4); header[8]=8; header[9]=6;
    const row=Buffer.from([0, red,40,60,alphas[0], red,45,65,alphas[1]]);
    return Buffer.concat([png.subarray(0,8),pngChunk('IHDR',header),pngChunk('IDAT',deflateSync(row)),pngChunk('IEND',Buffer.alloc(0))]);
  }
  const mask=rgba([0,255],0);
  const base={source:{bytes:rgba([255,0],10)}, parts:[{name:'商品'}], masks:{backgroundMask:mask,
    objects:[{index:0,mask}]}, image:role, progress:async()=>{}};
  let calls=0;
  await assert.rejects(reconstructSplit({...base, directory:await workDir(), generateImage:async()=>{
    calls++; return {bytes:rgba([0,255],80)};
  }}),/背景补图.*透明区域/);
  assert.equal(calls,1);
  const result=await reconstructSplit({...base, directory:await workDir(), generateImage:async()=>({bytes:rgba([255,0],80)})});
  assert.equal(result.objects.length,1);
});

test('unapplied legacy split reuses saved source regions and retains downloadable generated assets', async () => {
  const work = await workDir(), id = randomUUID(), folder = directory(work, id);
  await mkdir(folder, {recursive:true});
  const snapshot = {documentId:9, historyId:2, scope:'document', bounds:[0,0,1,1],
    pixelHash:'a'.repeat(64), inputPath:join(folder,'source.png')};
  const parts = [{kind:'image', name:'旧素材', imagePath:join(folder,'result-1.png'), box:[0,0,1,1]}];
  await writeFile(snapshot.inputPath,png); await writeFile(parts[0].imagePath,png);
  await writeFile(join(folder,'job.json'),JSON.stringify({id,status:'ready',action:'split',canApply:true,snapshot,parts,
    outputs:[{file:'result-1.png',name:'旧素材.png',mime:'image/png'}]}));
  let mode;
  const jobs = createJobs(work,{photoshop:{async splitPhotoshop(args){mode=args.mode;return {layerIds:[1]};}}},store);
  assert.equal((await jobs.list(owner))[0].splitMode,'regions');
  assert.deepEqual((await jobs.getOutput(owner,id,0)).bytes,png);
  assert.equal((await jobs.apply(owner,id,{}, {localResultOnly:true})).status,'applied');
  assert.equal(mode,'regions'); assert.deepEqual((await jobs.getOutput(owner,id,0)).bytes,png);
});

test('generation without an open document remembers which Photoshop should open the chosen result', async () => {
  let applied;
  const jobs = createJobs(await workDir(), { generateImage: async () => ({ bytes: png }),
    photoshop: { applyPhotoshop: async data => { applied = data; } } }, store);
  const { id } = await jobs.enqueue(owner, { action: 'generate', prompt: 'design', hostMajor: 21 }, profile);
  assert.equal((await finished(jobs, id)).status, 'ready');
  await jobs.apply(owner, id, {}, { localResultOnly: true });
  assert.equal(applied.major, 21);
  assert.equal(applied.snapshot, null);
  assert.equal(applied.expectedPid, undefined);
});

test('three masked candidates are sequential, keep the selection first, and apply only the chosen image', async () => {
  const work = await workDir(), captured = [], applied = [];
  let inFlight = 0;
  const deps = {
    async generateImage(_role, parameters) {
      assert.equal(++inFlight, 1);
      captured.push(parameters);
      await delay(5);
      inFlight--;
      if (captured.length === 2) throw Error('fixture middle failure');
      return { bytes: png };
    },
    photoshop: {
      async capturePhotoshop({ scope, directory: dest }) {
        assert.equal(scope, 'selection');
        const inputPath = join(dest, 'source.png'), maskPath = join(dest, 'mask.png');
        await Promise.all([writeFile(inputPath, png), writeFile(maskPath, maskFixture())]);
        return { scope, inputPath, maskPath, bounds: [0, 0, 1, 1], documentId: 132 };
      },
      async applyPhotoshop(data) { applied.push(data); }
    }
  };
  const body = { action: 'retouch', prompt: 'design', requestId: randomUUID(), files: [upload],
    options: { count: 3, size: '832x1248' } };
  let jobs = createJobs(work, deps, store);
  const created = await jobs.enqueue(owner, body, profile);
  await jobs.enqueue(owner, body, profile);
  const result = await finished(jobs, created.id);
  assert.equal(captured.length, 3);
  for (const request of captured) {
    assert.deepEqual(request.references.map(file => file.name), ['photoshop-source.png', 'material.png']);
    assert.equal(request.mask[25], 6);
    assert.equal(request.size, '832x1248');
  }
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.progress, { current: 3, total: 3 });
  assert.deepEqual(result.outputs.map(item => item.name), ['候选图 1.png', '候选图 3.png']);
  assert.ok((await jobs.getOutput(owner, created.id, 1)).bytes.equals(png));
  const choice = { localResultOnly: true, outputIndex: 1 };
  await assert.rejects(jobs.apply(owner, created.id, {}, { ...choice, outputIndex: 2 }), { status: 400 });
  const selected = await jobs.apply(owner, created.id, {}, choice);
  assert.equal(selected.status, 'applied');
  assert.equal(applied.length, 1);
  assert.equal(applied[0].snapshot.documentId, 132);
  assert.match(applied[0].imagePath, /result-2\.png$/);
  assert.deepEqual(selected.outputs.map(item => item.applied), [false, true]);
  jobs = createJobs(work, deps, store);
  assert.equal((await jobs.apply(owner, created.id, {}, choice)).status, 'applied');
  await assert.rejects(jobs.apply(owner, created.id, {}, { ...choice, outputIndex: 0 }), { status: 409 });
  assert.equal(applied.length, 1);
  assert.equal(captured.length, 3);
});

async function checkpoint(work, fields) {
  const id = randomUUID(), dir = directory(work, id);
  await mkdir(dir, { recursive: true });
  const outputs = [];
  for (let i = 0; i < 2; i++) {
    const file = 'result-' + (i + 1) + '.png';
    outputs.push({ file, name: file, mime: 'image/png' });
    await writeFile(join(dir, file), png);
  }
  await writeFile(join(dir, 'job.json'), JSON.stringify({ id, outputs, ...fields }));
  return id;
}

test('restart retains saved candidates and distinguishes acknowledged, pending and unknown paste', async () => {
  const work = await workDir();
  const seed = fields => checkpoint(work, { action: 'generate', requestedCount: 2, ...fields });
  const complete = await seed({ status: 'running' });
  const partial = await seed({ status: 'running', requestedCount: 3 });
  const ack = await seed({ status: 'applying', applyingIndex: 1, appliedCount: 1, appliedOutputIndex: 1 });
  const unknown = await seed({ status: 'applying', applyingIndex: 0 });
  let selected;
  const jobs = createJobs(work, { photoshop: { applyPhotoshop: async input => { selected = input; } } }, store);
  const rows = new Map((await jobs.list(owner)).map(row => [row.id, row]));
  assert.equal(rows.get(complete).status, 'ready');
  assert.equal(rows.get(partial).status, 'partial');
  assert.equal(rows.get(partial).canApply, true);
  assert.equal(rows.get(ack).status, 'applied');
  assert.deepEqual(rows.get(ack).outputs.map(item => item.applied), [false, true]);
  assert.equal(rows.get(unknown).canApply, false);
  assert.equal(rows.get(unknown).outputs[0].applyUncertain, true);
  await jobs.apply(owner, complete, profile);
  assert.match(selected.imagePath, /result-1\.png$/);
});

test('interrupted series and batches recover complete or partial groups without regenerating images', async () => {
  const work = await workDir();
  for (const action of ['series', 'batch']) {
    for (const total of [2, 3]) {
      const id = await checkpoint(work, { action, status: 'running', progress: { current: 1, total } });
      const opened = [];
      const deps = { photoshop: { applyPhotoshop: async ({ imagePath }) => opened.push(imagePath) } };
      const jobs = createJobs(work, deps, store);
      const recovered = (await jobs.list(owner)).find(row => row.id === id);
      assert.equal(recovered.status, total === 2 ? 'ready' : 'partial');
      assert.equal(recovered.canApply, true);
      assert.deepEqual(recovered.progress, { current: 2, total });
      if (total === 3) assert.match(recovered.message, /2 \/ 3/);
      const saved = await jobs.getOutput(owner, id, 1);
      assert.ok(saved.bytes.equals(png));
      assert.equal((await jobs.apply(owner, id, {}, { localResultOnly: true })).status, 'applied');
      const restart = createJobs(work, deps, store);
      await restart.apply(owner, id, {}, { localResultOnly: true });
      assert.deepEqual(opened, ['result-1.png', 'result-2.png'].map(name => join(directory(work, id), name)));
    }
  }
});

test('group paste resumes between confirmed outputs and marks only an in-flight output uncertain', async () => {
  const work = await workDir();
  const between = await checkpoint(work, { action: 'batch', status: 'applying', appliedCount: 1, applyingIndex: null });
  const interrupted = await checkpoint(work, { action: 'series', status: 'applying', appliedCount: 1, applyingIndex: 1 });
  const opened = [];
  const jobs = createJobs(work, { photoshop: { async applyPhotoshop({ imagePath }) { opened.push(imagePath); } } }, store);
  const rows = new Map((await jobs.list(owner)).map(row => [row.id, row]));
  assert.equal(rows.get(between).canApply, true);
  assert.equal(rows.get(between).outputs[0].applied, true);
  assert.equal((await jobs.apply(owner, between, {}, { localResultOnly: true })).status, 'applied');
  assert.deepEqual(opened, [join(directory(work, between), 'result-2.png')]);
  assert.equal(rows.get(interrupted).canApply, false);
  assert.equal(rows.get(interrupted).outputs[0].applied, true);
  assert.equal(rows.get(interrupted).outputs[1].applyUncertain, true);
  await assert.rejects(jobs.apply(owner, interrupted, {}, { localResultOnly: true }), { status: 409 });
});

test('custom sizes reach compatible upstream generation JSON and edit multipart', async () => {
  const observed = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const raw = Buffer.concat(chunks);
    const body = req.headers['content-type'].startsWith('application/json') ? JSON.parse(raw) :
      Object.fromEntries(await new Response(raw, { headers: { 'content-type': req.headers['content-type'] } }).formData());
    observed.push([req.url, body.size, Number(body.n)]);
    res.writeHead(200, { 'content-type': 'image/png' }).end(png);
  });
  await new Promise(ok => upstream.listen(0, '127.0.0.1', ok));
  try {
    const config = { baseUrl: 'http://127.0.0.1:' + upstream.address().port, model: 'local-image', key: 'fixture' };
    await generateImage(config, { prompt: 'design', size: '1024x1024' });
    await generateImage(config, { prompt: 'edit', size: '832x1248', references: [{ name: 'test.png', bytes: png }] });
    assert.deepEqual(observed, [['/v1/images/generations', '1024x1024', 1], ['/v1/images/edits', '832x1248', 1]]);
  } finally { await new Promise(ok => upstream.close(ok)); }
});

test('series and batch retain their independent inputs and forward the selected output size', async () => {
  const calls = [];
  const jobs = createJobs(await workDir(), {
    async generateImage(_config, params) {
      calls.push({ size: params.size, references: params.references.map(item => item.name), prompt: params.prompt });
      return { bytes: png };
    }
  }, store);
  const series = { action: 'series', prompt: 'red', prompts: ['front', 'side'], source: 'files', files: [upload],
    options: { size: '2048x2048' } };
  const batch = { action: 'batch', prompt: 'red', files: [upload, { ...upload, name: 'leather.png' }],
    options: { size: '3328x4992' } };
  for (const input of [series, batch]) {
    const { id } = await jobs.enqueue(owner, input, profile);
    assert.equal((await finished(jobs, id)).outputs.length, 2);
  }
  assert.deepEqual(calls, [
    { size: '2048x2048', references: ['material.png'], prompt: 'red\nfront' },
    { size: '2048x2048', references: ['material.png'], prompt: 'red\nside' },
    { size: '3328x4992', references: ['material.png'], prompt: 'red' },
    { size: '3328x4992', references: ['leather.png'], prompt: 'red' }
  ]);
});

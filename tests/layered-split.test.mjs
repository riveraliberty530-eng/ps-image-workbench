import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { pngChunk } from '../lib/images.mjs';
import { analyzeLayers, generateLayers } from '../lib/layered-split.mjs';
import { layerRequests } from '../lib/layered-split-prompts.mjs';
import { generatedAlphaBox } from '../lib/photoshop.mjs';
import { createJobs, describeTask } from '../lib/jobs.mjs';

function pixels(alpha, red=0) {
  const header=Buffer.alloc(13);
  header.writeUInt32BE(alpha.length); header.writeUInt32BE(1,4); header[8]=8; header[9]=6;
  const row=Buffer.from([0,...alpha.flatMap(value=>[red,40,60,value])]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',header),
    pngChunk('IDAT',deflateSync(row)),pngChunk('IEND',Buffer.alloc(0))]);
}

test('one joint analysis retains all 43 poster elements, component geometry, editable styles and occluding text',async()=>{
  const image={kind:'image',name:'卡片组',description:'三张独立悬浮卡片',box:[100,200,500,800],
    components:[{name:'右侧卡片',box:[150,600,350,750],notes:'保留缺口'}]};
  const text={kind:'text',text:'夏日特调',box:[200,300,300,500],fontSize:45,angle:-12,
    gradient:{from:'#112233',to:'#ffffff',stops:[{at:0.5,color:'#3388cc'}]}};
  const reference={bytes:pixels([255])};
  const data={coordinate_system:'normalized_1000',background:'展厅',layers:[...Array(15).fill(image),...Array(28).fill(text)]};
  let calls=0;
  const plan=await analyzeLayers(async(_,request)=>{
    calls++; assert.equal(request.reference,reference); assert.equal(request.json,true);return JSON.stringify(data);
  },{},reference);
  assert.equal(calls,1); assert.equal(plan.parts.length,43);
  assert.equal(plan.parts.at(-1).angle,-12); assert.equal(plan.parts.at(-1).gradient.stops[0].at,0.5);
  const requests=layerRequests(plan,2000,800);
  assert.equal(requests.length,16); assert.match(requests[1].prompt,/\[1200,120,1500,280\]/);
  assert.match(requests[1].prompt,/夏日特调/);
  data.layers=[{...image,box:[50,40,40,90]}];
  await assert.rejects(analyzeLayers(async()=>JSON.stringify(data),{},reference),/坐标无效/);
});

test('resume skips completed edits, rejects opaque or blank objects, and retains transparent padding',async t=>{
  await mkdir('work',{recursive:true});
  const directory=await mkdtemp(join('work','test-layered-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const source={bytes:pixels([255,255,255])}, image={}, calls=[];
  const requests=['底图','左图','右图'].map((name,index)=>({name,prompt:name,index:index-1}));
  const foreground=pixels([0,255,0]); let first=true;
  const generateImage=async(_,args)=>{
    calls.push(args.prompt); assert.deepEqual(args.references,[source]); assert.equal(args.transparent,args.prompt!=='底图');
    if (!args.transparent) return {bytes:pixels([255,255,255],90)};
    if (args.prompt==='右图' && first) { first=false; return {bytes:source.bytes}; }
    return {bytes:foreground};
  };
  const args={requests,source,image,generateImage,directory,progress:async()=>{}};
  await assert.rejects(generateLayers(args),/完全不透明或为空/);
  const saved=await generateLayers(args);
  assert.deepEqual(calls,['底图','左图','右图','右图']); assert.equal(saved.objects.length,2);
  assert.deepEqual(saved.objects[0].alphaBox,[1/3,0,1/3,1]);
  assert.throws(()=>generatedAlphaBox(pixels([0,0,0])),/完全不透明或为空/);
});

test('a fixed output maps the group and its members through the same letterboxed canvas',()=>{
  const plan={background:'摄影棚',parts:[{kind:'image',name:'组合',description:'左、右卡片',box:[.25,.1,.25,.2],
    components:[{name:'左卡片',box:[.25,.1,.05,.1]},{name:'右卡片',box:[.45,.2,.05,.1]}]}]};
  const [background, object]=layerRequests(plan,1600,1000,'1024x1024');
  assert.equal(background.size,'1024x1024');
  assert.deepEqual(background.contentBox,[0,.1875,1,.625]);
  assert.match(object.prompt,/"reference":\{"bounds_px":\[400,100,800,300\]/);
  assert.match(object.prompt,/"output":\{"bounds_px":\[256,256,512,384\]/);
  assert.match(object.prompt,/"output":\{"bounds_px":\[256,256,307,320\]/);
  assert.match(object.prompt,/"output":\{"bounds_px":\[461,320,512,384\]/);
  const [, landscape]=layerRequests(plan,1600,1000,'1600x1000');
  assert.match(landscape.prompt,/"output":\{"bounds_px":\[400,100,800,300\]/);
  const [, automatic]=layerRequests(plan,1600,1000,'auto');
  assert.equal(automatic.size,undefined);
  assert.match(automatic.prompt,/"center_pct":/);
  assert.doesNotMatch(automatic.prompt,/"output":/);
});

test('directed analysis validates the exact name list and keeps the background optional',async()=>{
  const reference={bytes:pixels([255])}, body={coordinate_system:'normalized_1000',layers:[
    {kind:'image',requested_name:'包身',description:'保留包装印字',box:[100,100,400,500]}]};
  const ask=async (_,request)=>{
    assert.deepEqual(JSON.parse(request.prompt),{指定物件:['包身'],需要干净背景:false});
    return JSON.stringify(body);
  };
  const plan=await analyzeLayers(ask,{},reference,{selection:['包身']});
  const requests=layerRequests(plan,480,320,'auto');
  assert.deepEqual(requests.map(item=>item.name),['包身']);
  assert.match(requests[0].prompt,/保留物件自身的印字/);
  await assert.rejects(analyzeLayers(async()=>JSON.stringify({...body,layers:[]}),{},reference,{selection:['包身']}),/定位到指定物件：包身/);
  await assert.rejects(analyzeLayers(async()=>JSON.stringify({...body,layers:[{...body.layers[0],requested_name:'桌椅'}]}),{},reference,
    {selection:['包身']}),/未指定或重复/);
  const withBackground=await analyzeLayers(async()=>JSON.stringify({...body,background:'展厅'}),{},reference,{selection:['包身'],background:true});
  assert.deepEqual(layerRequests(withBackground,480,320).map(item=>item.index),[-1,0]);
  assert.throws(()=>describeTask({action:'split',options:{splitMode:'layered',layeredSelection:['包','包']}},{},{}),/各不相同/);
});

test('split job blocks contradictory boxes or a known missing alpha capability before any image generation',async t=>{
  const directory=await mkdtemp(join('work','test-layered-jobs-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const profile={image:{secret:'test',model:'img',baseUrl:'http://localhost'},vision:{secret:'test',model:'vision',baseUrl:'http://localhost'}};
  let images=0, applications=0, outside=true;
  const jobs=createJobs(directory,{photoshop:{
    async capturePhotoshop({directory}) {
      const inputPath=join(directory,'source.png');
      await writeFile(inputPath,pixels([255,255,255]));
      return {inputPath};
    },
    async splitPhotoshop(){applications++;}
  },async generateImage(){images++;},async askVision(){return JSON.stringify({coordinate_system:'normalized_1000',background:'展厅',layers:[
    {kind:'image',name:'组合',description:'两卡片',box:[100,100,400,500],
      components:[{name:'右卡片',box:outside?[700,600,900,800]:[150,200,350,450]}]}
  ]});}},{async credentials(role){return role;}});
  const queued=await jobs.enqueue('owner',{action:'split',options:{splitMode:'layered'}},profile,{panelWorkflows:true});
  const result=await waitSplit(jobs,queued.id);
  assert.equal(result.status,'failed');
  assert.match(result.error,/组合.*右卡片.*超出/);
  outside=false;
  const noAlpha={...profile,image:{...profile.image,providerId:'test-provider'},
    providers:[{id:'test-provider',models:[{id:profile.image.model,limits:{transparent:false}}]}]};
  const blocked=await jobs.enqueue('owner',{action:'split',options:{splitMode:'layered'}},noAlpha,{panelWorkflows:true});
  assert.match((await waitSplit(jobs,blocked.id)).error,/无法输出透明图像/);
  assert.equal(images,0);
  assert.equal(applications,0);
});

async function waitSplit(jobs,id) {
  for (let attempt=0;attempt<100;attempt++) {
    const result=await jobs.get('owner',id);
    if (!['queued','applying','running'].includes(result.status)) return result;
    await delay(20);
  }
  assert.fail('Split task did not settle');
}

test('single-layer retry pins an existing copy and reuses the same analysis and generated assets',async t=>{
  const directory=await mkdtemp(join('work','test-layered-resume-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const profile={image:{secret:'test',model:'img',baseUrl:'http://localhost'},vision:{secret:'test',model:'vision',baseUrl:'http://localhost'}};
  const source=pixels([255,255,255]), transparent=pixels([0,255,0]), calls=[];
  let analysis=0, closes=false, failed=false;
  const adapters={
    photoshop:{
      async capturePhotoshop({directory,splitMode}){
        assert.equal(splitMode,'rebuild');
        const inputPath=join(directory,'source.png');
        await writeFile(inputPath,source);
        return {inputPath,documentId:5};
      },
      async verifyLayeredCopy({copy}){
        assert.equal(copy.documentId,7);
        if(closes) throw Error('原分层副本已关闭');
      },
      async splitPhotoshop({parts,copy,reconstruction,backgroundRequested}){
        assert.equal(backgroundRequested,false);
        if (copies.length) assert.equal(copy.documentId,7);
        const available=new Set(reconstruction.objects.map(obj=>obj.index));
        const result={documentId:7,slots:parts.map((part,index)=>({index,kind:'image',groupId:44,layerId:available.has(index)?11+index:null})),
          imageCount:available.size,editableTextCount:0,backgroundCount:0};
        copies.push(result);
        return result;
      }
    },
    async askVision(){
      analysis++;
      return JSON.stringify({coordinate_system:'normalized_1000',layers:['包身','肩带','扣环'].map(name=>({kind:'image',requested_name:name,
        description:name,box:[100,100,600,700]}))});
    },
    async generateImage(_,args){
      assert.equal(args.size,'3x1');
      const name=args.prompt.match(/只保留「(.+?)」/)[1];
      calls.push(name);
      return {bytes:name==='肩带' && !failed++ ? pixels([0,255,0,0]) : transparent};
    }
  };
  const copies=[];
  let jobs=createJobs(directory,adapters,{async credentials(role){return role;}});
  const {id}=await jobs.enqueue('owner',{action:'split',options:{splitMode:'layered',size:'3x1',layeredSelection:['包身','肩带','扣环']}},profile,{panelWorkflows:true});
  let result=await waitSplit(jobs,id);
  assert.equal(result.status,'partial');
  assert.deepEqual(result.layers.map(item=>item.status),['ready','failed','pending']);
  assert.match(result.layers[1].error,/画幅不符合 3x1/);
  assert.deepEqual((await jobs.getLayer('owner',id,0)).bytes,transparent);
  await assert.rejects(jobs.getLayer('owner',id,1),/没有保存/);
  await jobs.apply('owner',id,profile,{localResultOnly:true});
  assert.equal(copies.length,1);
  jobs=createJobs(directory,adapters,{async credentials(role){return role;}});
  closes=true;
  await jobs.retryLayers('owner',id,profile,undefined,1);
  result=await waitSplit(jobs,id);
  assert.match(result.error,/已关闭/);
  assert.deepEqual(calls,['包身','肩带']);
  closes=false;
  await jobs.retryLayers('owner',id,profile,undefined,1);
  result=await waitSplit(jobs,id);
  assert.deepEqual(result.layers.map(item=>item.status),['applied','applied','pending']);
  await jobs.retryLayers('owner',id,profile,undefined,2);
  result=await waitSplit(jobs,id);
  assert.equal(result.status,'applied');
  assert.deepEqual(result.layers.map(item=>item.status),['applied','applied','applied']);
  assert.deepEqual(calls,['包身','肩带','肩带','扣环']);
  assert.equal(analysis,1);
  assert.deepEqual(copies.map(copy=>copy.documentId),[7,7,7]);
});

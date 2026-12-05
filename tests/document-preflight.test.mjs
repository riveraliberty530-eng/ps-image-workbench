import test from 'node:test';
import assert from 'node:assert/strict';
import { preflightDocument } from '../lib/document-preflight.mjs';

const target = {major:27, pid:61, processStart:'started', documentId:17, historyId:2, activeLayerId:11};
const document = {...target, name:'春季主图', width:1500, height:1000, resolution:144};
const text = {id:11, name:'标题', kind:'text', text:'春季设计展', visible:true, opacity:100, bounds:[80,20,540,75]};
const read = layers => ({inspectAgentDocument:async () => ({...document, layers, layerOffset:0, nextLayerOffset:null})});

test('local preflight follows hidden groups across pinned pages and measures actual single-line type bounds', async () => {
  const calls = [];
  const layers = [
    {id:1,kind:'group',name:'旧稿',visible:false},
    {...text,id:2,name:'隐藏小字',parentId:1,bounds:[1501,10,1810,22]},
    {id:3,kind:'group',name:'画面',visible:true},
    {...text,parentId:3},
    {id:4,kind:'group',name:'落款',parentId:3},
    {...text,id:5,parentId:4,name:'日期',bounds:[-12,10,120,30]},
    {...text,id:6,text:'两行\r小字',bounds:[0,0,100,22]},
    {...text,id:7,kind:'smartobject',name:'备选图',bounds:[1500,400,1730,690]},
    {...text,id:8,kind:'normal',bounds:[-120,-30,1800,1100]}
  ];
  const result = await preflightDocument({async inspectAgentDocument(query) {
    calls.push(query);
    const offset=query.offset;
    return {...document, layerOffset:offset, layers:offset ? layers.slice(2) : layers.slice(0,2),
      nextLayerOffset:offset ? null : 2};
  }},27);
  assert.equal(calls.length,2);
  assert(calls.every(call => call.includePreview === false));
  assert.deepEqual(calls[1].target,target);
  assert.equal(result.layerCount,9);
  assert.equal(result.textCount,3);
  assert.equal(result.partial,false);
  assert.deepEqual(result.findings.map(f => [f.layerId,f.code]),[[5,'text-clipped'],[5,'small-type'],[7,'outside-canvas'],[6,'text-overlap']]);
  assert.deepEqual(result.findings[1].groupPath,['画面','落款']);
  assert.match(result.findings[1].message,/375 px 宽预览.*5 px/);
});

test('preflight does not mix distinct documents or accept a broken layer cursor', async () => {
  await assert.rejects(preflightDocument({inspectAgentDocument:async ({offset}) => ({...document, historyId:offset ? 3 : 2,
    layers:[text], layerOffset:offset, nextLayerOffset:offset ? null : 1})},27), /文档或图层已切换/);
  await assert.rejects(preflightDocument({inspectAgentDocument:async () => ({...document,layers:[text],
    layerOffset:0,nextLayerOffset:0})},27), /分页/);
  await assert.rejects(preflightDocument({inspectAgentDocument:async () => ({documentId:null})},27), /打开/);
  const clean=await preflightDocument(read([text]),27);
  assert.equal(clean.findings.length,0);
});

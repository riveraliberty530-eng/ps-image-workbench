import test from 'node:test';
import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkbench } from '../server.mjs';
import { createAgentSession } from '../lib/panel-agent-session.mjs';
import { createAgentRuns } from '../lib/panel-agent-runs.mjs';
import { createPlatformPanel } from '../lib/platform-panel.mjs';
import { publicSettings } from '../lib/settings.mjs';
import { grayscalePng } from './fixtures/grayscale-png.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

const initial = {major:27, pid:123, processStart:'20261120112233.000000+000',
  name:'商品主图', width:800, height:800, documentId:41, historyId:2, activeLayerId:3, layers:[]};

test('pre-consent receipts replay only their original hash; a missing recipient cannot create a run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pswb-recipient-legacy-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const scope = ['fixture', '1', 27], prompt = '合成测试', id = randomUUID();
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const dir = join(root, 'agent-runs', hash(scope));
  await mkdir(dir,{recursive:true});
  const body = {requestId:id, prompt};
  await writeFile(join(dir, id + '.json'), JSON.stringify({id, conversationId:id, hash:hash([prompt,null,false,false]),
    steps:[], reply:'已完成', error:'', status:'completed'}));
  let lookups = 0, reads = 0, calls = 0;
  const context = {scope, major:27, profileFor:async () => {lookups++;}, credentials:() => {calls++;}};
  const runs = createAgentRuns(root, {photoshop:{inspectAgentDocument:() => {reads++;}}, run:() => {calls++;}});
  const historical = await Promise.all([runs.start(context,body),runs.start(context,body)]);
  assert.deepEqual(historical.map(row => row.status), ['completed','completed']);
  await assert.rejects(runs.start(context, {...body, prompt:'不同请求'}), {status:409});
  const fresh = {...body, requestId:randomUUID()};
  const targets = [undefined, null, {}, {baseUrl:'',model:'x'}, {baseUrl:'https://example.invalid/v1',model:'  '},
    {baseUrl:'http://insecure.invalid/v1',model:'x'}, {baseUrl:'https://example.invalid/v1?key=x',model:'x'}];
  await Promise.all(targets.map(textRecipient => assert.rejects(runs.start(context, {...fresh, requestId:randomUUID(), textRecipient}), {status:400})));
  await assert.rejects(runs.start(context,{...fresh,conversationId:id}),{status:400});
  await assert.rejects(runs.get(scope,fresh.requestId),{status:404});
  assert.deepEqual([lookups,reads,calls], [0,0,0]);
});

test('a managed WD role and its credential agree with the public declaration; concurrent replay never reads twice', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pswb-recipient-wd-'));
  t.after(() => rm(directory, {recursive:true,force:true}));
  let catalogs = 0, lookups = 0, reads = 0, calls = 0;
  const base = await listen(t, createServer((req,res) => {
    assert.equal(req.url,'/wd/v1/models');
    catalogs++;
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({data:[{id:'wd/image',type:'image'},{id:'wd/text-2026.11',type:'text'}]}));
  }));
  const platform = createPlatformPanel(base + '/wd', {mode:'local'});
  const token = 'pswd_' + 'x'.repeat(38);
  const displayed = publicSettings(await platform.profile(token)).vision;
  const textRecipient = {baseUrl:displayed.baseUrl, model:displayed.model};
  assert.deepEqual(textRecipient,{baseUrl:base+'/wd/v1', model:'wd/text-2026.11'});
  const profileEntered = Promise.withResolvers(), profileGate = Promise.withResolvers(), releaseRun = Promise.withResolvers();
  const context = {scope:['wd.fixture','1',27], owner:'fixture', major:27, token,
    profileFor:async id => {lookups++;profileEntered.resolve();await profileGate.promise;return platform.profile(token,id);},
    credentials:platform.credentials};
  const runs = createAgentRuns(directory, {photoshop:{inspectAgentDocument:async () => {reads++;return initial;}},
    run:async ({config}) => {
      calls++;
      assert.equal(config.model, textRecipient.model);
      assert.equal(config.baseUrl, textRecipient.baseUrl);
      await releaseRun.promise;
      return {steps:[],status:'completed',message:'已完成'};
    }});
  const body = {requestId:randomUUID(), prompt:'合成例', textRecipient};
  const accepted = runs.start(context,body);
  await profileEntered.promise;
  const duplicate = runs.start(context,{...body});
  await assert.rejects(runs.start(context,{...body,textRecipient:undefined}),{status:409});
  await assert.rejects(runs.start(context,{...body,requestId:randomUUID(),textRecipient:undefined}),{status:400});
  assert.deepEqual([lookups,reads,calls], [1,0,0]);
  profileGate.resolve();
  assert.deepEqual((await Promise.all([accepted,duplicate])).map(row => row.id),[body.requestId,body.requestId]);
  assert.equal((await runs.start(context,body)).status, 'running');
  const misdirected = {...context, credentials:async role => ({...platform.credentials(role),baseUrl:base+'/other/v1'})};
  await assert.rejects(runs.start(misdirected,{...body,requestId:randomUUID()}), {status:409});
  releaseRun.resolve();
  let saved;
  for (let i = 0; i < 100; i++) {
    saved = await runs.get(context.scope, body.requestId);
    if (saved.status !== 'running') break;
    await delay(10);
  }
  assert.equal(saved.status,'completed');
  assert.deepEqual([catalogs,reads,calls], [1,1,1]);
  const loginGate = Promise.withResolvers(), logoutReady = Promise.withResolvers();
  const signingOut = {...context, profileFor:async id => {logoutReady.resolve();await loginGate.promise;return platform.profile(token,id);}};
  const interrupted = runs.start(signingOut,{...body,requestId:randomUUID()});
  await logoutReady.promise;
  runs.logout(token);
  loginGate.resolve();
  await assert.rejects(interrupted,{status:401});
  assert.deepEqual([reads,calls], [1,1]);
});

test('older conversations can be reopened without inventing run receipts or replaying edits', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pswb-agent-legacy-'));
  t.after(() => rm(directory, {recursive:true,force:true}));
  const scope = ['local-user','1',27], id = randomUUID();
  const folder = join(directory,'agent-runs',createHash('sha256').update(JSON.stringify(scope)).digest('hex'),'conversations');
  await mkdir(folder,{recursive:true});
  await writeFile(join(folder,id + '.json'),JSON.stringify({target:initial,messages:[
    {role:'user',content:'先看留白'},{role:'assistant',content:'标题左侧留白较紧。'}
  ]}));
  const runs = createAgentRuns(directory,{});
  assert.equal((await runs.recent(scope))[0].title,'先看留白');
  const restored = await runs.conversation(scope,id);
  assert.deepEqual(restored.turns[0],{id:id+'-legacy-0', conversationId:id, status:'history',
    prompt:'先看留白', reply:'标题左侧留白较紧。', steps:[],error:''});
  assert.deepEqual(await runs.recent(['local-user','1',21]),[]);
});

test('CEP route drives real model HTTP, pins edits, resumes conversation, isolates receipts and deduplicates', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'pswb-agent-integration-'));
  t.after(() => rm(dataDirectory, {recursive:true, force:true}));
  const frames = [], edits = [];
  const composite = grayscalePng(initial.width, initial.height);
  let captures = 0, inspections = 0;
  let target = {...initial};
  const photoshop = {
    inspectAgentDocument:async () => { inspections++; return {...target}; },
    async applyAgentSteps({major, target:pin, steps}) {
      assert.equal(pin.major, major);
      assert.equal(pin.documentId, target.documentId);
      assert.equal(pin.historyId, target.historyId);
      edits.push(steps[0]);
      target = {...target, activeLayerId:4, historyId:3};
      return {...target, steps:[{name:steps[0].name, layerId:4}]};
    },
    async capturePhotoshop({major, scope, target:pin, directory}) {
      assert.equal(scope, 'document');
      assert.equal(major, target.major);
      for (const key of ['documentId','activeLayerId','historyId','processStart','pid']) {
        assert.equal(pin[key], target[key], key);
      }
      const inputPath = join(directory, 'canvas.png');
      await writeFile(inputPath, composite);
      captures++;
      return {...target, inputPath};
    }
  };
  const model = await listen(t, createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const content = body.messages[1].content;
    const frame = JSON.parse(typeof content === 'string' ? content : content.find(el => el.type === 'text').text);
    frames.push(frame);
    const decision = frames.length === 1 ? {type:'tool', name:'create_text',
      arguments:{text:'新品', x:40, y:80, size:36, color:'#FFFFFF'}} : {type:'done', message:'标题图层已就绪'};
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(decision)}}]}));
  }));
  const config = {dataDirectory, photoshop, panel:{key:Buffer.alloc(32)}, protector:async (_, value) => value};
  let base = await listen(t, createWorkbench(config));
  let cookie = '';
  async function request(path, {method = 'GET', body, slot = '1', status = 200} = {}) {
    const response = await fetch(base + path, {method, headers:{
      ...panelHeaders, 'x-pswb-host':'27', 'x-pswb-preset':slot, cookie, origin:base, 'content-type':'application/json'},
      body:body && JSON.stringify(body)});
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return data;
  }
  const post = (path, body, status = 200) => request(path, {method:'POST', body, status});
  const route = '/api/agent/runs';
  const conversations = '/api/agent/conversations';
  async function finished(id) {
    for (let tries = 0; tries < 150; tries++) {
      const {run} = await request(route + '/' + id);
      if (run.status !== 'running') return run;
      await delay(20);
    }
    assert.fail('Agent run did not finish');
  }
  const body = {requestId:randomUUID(), major:27, prompt:'制作新品标题',
    textRecipient:{baseUrl:model + '/v1', model:'fixture-text'}};
  await post(route, body, 401);
  await request(conversations, {status:401});
  await post('/api/agent/preflight', {major:27}, 401);
  await post('/api/account/register', {username:'agent-designer', password:'fixture-pass123'});
  const inspected = photoshop.inspectAgentDocument;
  photoshop.inspectAgentDocument = async query => {
    assert.equal(query.includePreview,false);
    return {...target, layerOffset:0, nextLayerOffset:null, layers:[]};
  };
  const localOnly = await post('/api/agent/preflight', {major:27});
  assert.equal(localOnly.document.name,initial.name);
  assert.equal(localOnly.partial,false);
  assert.equal(frames.length,0);
  photoshop.inspectAgentDocument = inspected;
  await request('/api/settings', {method:'PUT', body:{vision:{baseUrl:model, model:'fixture-text', key:'fixture-key'}}});
  const {textRecipient, ...oldBody} = body;
  await Promise.all([post(route, oldBody, 400), post(route, oldBody, 400)]);
  assert.equal(inspections,0);
  assert.equal(frames.length,0);
  await Promise.all([post(route, body, 202), post(route, body, 202)]);
  const first = await finished(body.requestId);
  assert.equal(first.status, 'completed', JSON.stringify(first));
  const recent = await request(conversations);
  assert.equal(recent.conversations[0].id,first.conversationId);
  assert.equal(recent.conversations[0].title,body.prompt);
  assert.equal(recent.conversations[0].documentName,initial.name);
  const restored = await request(conversations + '/' + first.conversationId);
  assert.deepEqual(restored.turns,[{...first,prompt:body.prompt}]);
  assert.deepEqual((await request(conversations,{slot:'2'})).conversations,[]);
  await request(conversations + '/' + first.conversationId,{slot:'2',status:404});
  assert.deepEqual(first.steps.map(step => step.tool), ['inspect_document','create_text','save_design_result']);
  const saved = first.steps.at(-1);
  assert.equal(saved.status, 'completed');
  const design = (await request('/api/jobs')).jobs.find(job => job.id === saved.jobId);
  assert.equal(design?.action, 'design');
  const download = await fetch(base + design.outputs[0].url, {headers:{cookie}});
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), composite);
  assert.equal(edits.length, 1);
  assert(!frames[0].tools.some(tool => tool.name === 'generate_image'));
  await request(route + '/' + body.requestId, {slot:'2', status:404});
  await post(route, {...body, prompt:'另一条指令'}, 409);
  await post(route, {...body, intent:'advise'}, 409);
  await post(route, {...body, intent:'skip'}, 400);

  // A fresh server using the same account and data must return the original receipt on retry.
  base = await listen(t, createWorkbench(config));
  assert.equal((await post(route, {...body, intent:'execute'}, 202)).run.status, 'completed');
  const next = {...body, requestId:randomUUID(), conversationId:first.conversationId, prompt:'标题有几层？'};
  await post(route, next, 202);
  assert.equal((await finished(next.requestId)).status, 'completed');
  assert(frames.at(-1).priorConversation.some(row => row.content === body.prompt));
  const oldRecipient = {...body, requestId:randomUUID(), textRecipient:{baseUrl:model + '/v1', model:'previous-model'}};
  const framesBeforeChange = frames.length, readsBeforeChange = inspections;
  assert.match((await post(route, oldRecipient, 409)).error, /文本服务商或模型已经更改/);
  await request(route + '/' + oldRecipient.requestId, {status:404});
  assert.equal(inspections, readsBeforeChange);
  assert.equal(frames.length, framesBeforeChange);
  target = {...target, documentId:77};
  const moved = {...next, requestId:randomUUID()};
  await post(route, moved, 202);
  const failed = await finished(moved.requestId);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /文档已经切换/);
  assert.equal(edits.length, 1);
  assert.equal(captures, 1);
  const continued = await request(conversations + '/' + first.conversationId);
  assert.deepEqual(continued.turns.map(turn => turn.status),['completed','completed','failed']);
});

test('image tool reuses the job workflow, applies to the pinned host and returns the actual new document', async () => {
  let actual = {...initial};
  let submitted;
  const jobs = {
    async enqueue(owner, body, profile) {
      assert.equal(owner, 'alice');
      assert.equal(profile.operation, body.requestId);
      submitted = body;
      return {id:body.requestId, status:'ready', canApply:true};
    },
    async apply(owner, id, profile, options) {
      assert.equal(id, submitted.requestId);
      assert.equal(options.target.documentId, initial.documentId);
      actual = {...actual, documentId:42, historyId:1, activeLayerId:7};
      options.onPlacement({...actual, document:{id:42, layerId:7}});
      return {status:'applied', message:'完成'};
    }
  };
  const client = createAgentSession({major:27, initial, signal:new AbortController().signal,
    owner:'alice', jobs, imageEnabled:true, imageProfile:async operation => ({operation}),
    photoshop:{inspectAgentDocument:async () => actual}});
  const {tools} = await client.listTools();
  assert(tools.some(tool => tool.name === 'retouch_selection'));
  const result = await client.callTool({name:'generate_image', arguments:{prompt:'白底皮包', size:'800x800'}});
  assert.equal(submitted.action, 'generate');
  assert.equal(result.structuredContent.documentId, 42);
  assert.equal(client.target().activeLayerId, 7);
  assert.equal(client.target().major, 27);
});

test('explicit layer pages are pinned, only observed IDs can be edited, and new documents clear old IDs', async () => {
  let state = {...initial}, reads = [], writes = [];
  const client = createAgentSession({major:27, initial:state, signal:new AbortController().signal, photoshop:{
    async inspectAgentDocument(options) {
      reads.push(options);
      return {...state, layers:[{id:87,name:'商品阴影'}]};
    },
    async applyAgentSteps({target, steps}) {
      const name = steps[0].name;
      writes.push(name);
      state = {...state, documentId:name === 'create_document' ? 99 : target.documentId,
        activeLayerId:name === 'create_document' ? 11 : 87, historyId:state.historyId + 1};
      return {...state, steps:[{name, layerId:state.activeLayerId}]};
    }
  }});
  const call = (name,args) => client.callTool({name, arguments:args});
  for (const args of [{offset:-1},{limit:0},{limit:161},{offset:0,unexpected:true}]) {
    await assert.rejects(call('inspect_document', args), {status:400});
  }
  await call('inspect_document',{nameContains:'阴影'});
  assert.equal(reads[0].nameContains,'阴影');
  await assert.rejects(call('set_layer', {layerId:407, opacity:50}), /尚未读到/);
  await call('inspect_document',{offset:30,limit:12});
  assert.equal(reads.length,2);
  assert.equal(reads[1].target.documentId,initial.documentId);
  assert.deepEqual([reads[1].offset,reads[1].limit],[30,12]);
  await assert.rejects(call('group_layers',{name:'图组',layerIds:[87,401]}), /尚未读到/);
  await assert.rejects(call('photoshop_edit_text_advanced',{layer_id:400,text:'新'}), /尚未读到/);
  await call('set_layer',{layerId:87,opacity:50});
  await call('create_document',{name:'新稿',width:500,height:500});
  await assert.rejects(call('set_layer',{layerId:87,opacity:80}), /尚未读到/);
  assert.deepEqual(writes,['set_layer','create_document']);
});

test('an inconsistent native or incomplete layout receipt cannot retarget the next operation', async () => {
  for (const failure of ['document','process','step','incomplete']) {
    let calls = 0;
    const client = createAgentSession({major:27, initial, signal:new AbortController().signal, photoshop:{
      async applyAgentSteps({steps}) {
        calls++;
        const receipt = {...initial, historyId:4, steps:steps.map(step => ({name:step.name,layerId:initial.activeLayerId}))};
        if (failure === 'document') receipt.documentId++;
        if (failure === 'process') receipt.processStart = 'different';
        if (failure === 'step') receipt.steps[0].name = 'duplicate_layer';
        if (failure === 'incomplete') receipt.steps.pop();
        return receipt;
      }
    }});
    const edit = {name:'set_layer', arguments:{opacity:60}};
    const rect = {kind:'rectangle',name:'底色',x:1,y:2,width:4,height:8,color:'#123456'};
    const layout = {name:'compose_layout', arguments:{layers:[rect,rect]}};
    await assert.rejects(client.callTool(failure === 'incomplete' ? layout : edit), /回执/);
    assert.equal(client.target().historyId,initial.historyId);
    assert.equal(client.target().documentId,initial.documentId);
    await assert.rejects(client.callTool(edit), /尚未确认/);
    assert.equal(calls,1);
  }
});

test('cancel finishes the current native operation, records its receipt and releases the host', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pswb-agent-cancel-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  let notifyStarted, finishEdit, writes = 0;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const gate = new Promise(resolve => { finishEdit = resolve; });
  const photoshop = {
    inspectAgentDocument:async () => ({...initial}),
    async applyAgentSteps() {
      writes++;
      notifyStarted();
      await gate;
      return {...initial, historyId:3, steps:[{name:'set_layer', layerId:3}]};
    }
  };
  const baseUrl = await listen(t, createServer(async (req,res) => {
    for await (const ignored of req) { /* consume the request */ }
    res.writeHead(200, {'content-type':'application/json'});
    const content = JSON.stringify({type:'tool', name:'set_layer', arguments:{layerId:3, opacity:70}});
    res.end(JSON.stringify({choices:[{message:{content}}]}));
  }));
  const textRecipient = {baseUrl:baseUrl + '/v1', model:'fixture'};
  const context = {major:27, owner:'qa', scope:['qa','2',27], token:'session',
    profileFor:async () => ({vision:textRecipient}), credentials:async () => ({...textRecipient, key:'test'})};
  const runs = createAgentRuns(directory, {photoshop, jobs:{}});
  const body = {requestId:randomUUID(), prompt:'将当前图层透明度改为 70%', textRecipient};
  await runs.start(context, body);
  await started;
  await assert.rejects(runs.start(context, {...body, requestId:randomUUID()}), {status:409});
  await runs.get(context.scope, body.requestId, true);
  finishEdit();
  let receipt;
  for (let i = 0; i < 80; i++) {
    receipt = await runs.get(context.scope, body.requestId);
    if (receipt.status !== 'running') break;
    await delay(20);
  }
  assert.equal(receipt.status, 'stopped');
  assert.deepEqual(receipt.steps.map(step => [step.tool,step.status]), [
    ['inspect_document','completed'],['set_layer','completed']
  ]);
  assert.equal(writes, 1);
});

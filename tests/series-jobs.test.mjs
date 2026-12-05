import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createJobs,describeTask} from '../lib/jobs.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=', 'base64');
const files = ['正面.png','五金.png','内里.png'].map(name => ({name,data:png.toString('base64')}));
const role = {baseUrl:'http://127.0.0.1',model:'fixture',secret:'fixture'};
const profile = {image:role,vision:role};
const store = {credentials:async config => config};
const owner = 'series-fixture';
const target = {documentId:4,layerId:9,historyId:3,pid:112,processStart:'20261130000001.000000+000'};
const destination = {...target,major:21,name:'原稿.psd',artboardId:9,artboardName:'主画板',bounds:[0,0,100,900],canvas:[100,900,72,'DocumentMode.RGB','BitsPerChannelType.EIGHT']};
const series = {action:'series',hostMajor:21,prompt:'共用风格',prompts:['封面','五金细节','包装信息'],
  files,pageReferences:[[0,1],[1],[]],expectedTarget:target,options:{seriesLayout:'document',size:'1024x1536'}};

async function work(t) {
  const root = fileURLToPath(new URL('../work/',import.meta.url));
  await mkdir(root,{recursive:true});
  const directory = await mkdtemp(join(root,'series-qa-'));
  t.after(() => rm(directory,{recursive:true,force:true,maxRetries:2}));
  return directory;
}
async function finished(jobs,id) {
  for (let i = 0; i < 300; i++) {
    const job = await jobs.get(owner,id);
    if (!['running','queued'].includes(job.status)) return job;
    await delay(10);
  }
  assert.fail('Job did not finish');
}

test('series accepts ordered per-page reference lists and preserves single-index input compatibility', () => {
  assert.deepEqual(describeTask(series,profile).pageReferences,[[0,1],[1],[]]);
  assert.deepEqual(describeTask({...series,pageReferences:[0,1,null]},profile).pageReferences,[0,1,null]);
  for (const pageReferences of [[[0,0],[],[]],[[3],[],[]],[[false],[],[]],[0,1],[[0],[],[null]]]) {
    assert.throws(() => describeTask({...series,pageReferences},profile),{status:400});
  }
  assert.throws(() => describeTask({...series,expectedTarget:undefined},profile),{status:409});
  const limited = {...profile,image:{...role,providerId:'image-service'},providers:[{
    id:'image-service',baseUrl:role.baseUrl,models:[{id:role.model,limits:{maxRefs:1,sizes:['1024x1536']}}]
  }]};
  assert.throws(() => describeTask(series,limited),/第 1 项.*最多 1 张参考图/);
  assert.doesNotThrow(() => describeTask({...series,pageReferences:[[0],[1],[]]},limited));
});

test('a restarted series retries only the selected failed page and places the cached outputs in page order', async t => {
  const directory = await work(t), calls = [], placements = [];
  let fail = true;
  const dependencies = {async generateImage(config,request) {
    const {prompt,references,size} = request;
    calls.push({prompt,files:references.map(ref => ref.name),size});
    if (prompt.endsWith('五金细节') && fail) { fail = false; throw Error('服务拒绝此页'); }
    return {bytes:png};
  }, photoshop:{
    async captureSeriesDestination(args) { assert.deepEqual(args,{major:21,expectedTarget:target}); return destination; },
    async placeSeriesPhotoshop(args) {
      placements.push(args);
      if (args.destination) throw Object.assign(Error('已关闭目标文档'),{safeToRetry:true});
      return {documentId:17,groupId:11,pages:[{layerId:18},{layerId:19},{layerId:20}]};
    }
  }};
  let jobs = createJobs(directory,dependencies,store);
  const {id} = await jobs.enqueue(owner,series,profile);
  const partial = await finished(jobs,id);
  assert.equal(partial.status,'partial');
  assert.equal(partial.canApply,false);
  assert.deepEqual(partial.pages.map(page => [page.status,page.outputIndex,page.canRetry]),[
    ['ready',0,false],['failed',undefined,true],['ready',1,false]
  ]);
  jobs = createJobs(directory,dependencies,store);
  const requestId = randomUUID();
  await Promise.all([
    jobs.retryPage(owner,id,profile,{index:1,requestId}),
    jobs.retryPage(owner,id,profile,{index:1,requestId})
  ]);
  const completed = await finished(jobs,id);
  assert.deepEqual(completed.pages.map(page => [page.status,page.outputIndex]),[['ready',0],['ready',2],['ready',1]]);
  assert.deepEqual(calls.map(call=>call.files),[['正面.png','五金.png'],['五金.png'],[],['五金.png']]);
  assert.deepEqual(calls.map(call=>call.prompt),['共用风格\n封面','共用风格\n五金细节','共用风格\n包装信息','共用风格\n五金细节']);
  assert(calls.every(call=>call.size === '1024x1536'));
  assert.equal((await jobs.retryPage(owner,id,profile,{index:1,requestId})).status,'ready');
  await assert.rejects(jobs.retryPage(owner,id,profile,{index:1,requestId:randomUUID()}),{status:409});
  assert.equal((await jobs.apply(owner,id,profile,{major:21})).canApply,true);
  assert.deepEqual(placements[0].destination,destination);
  const applied = await jobs.apply(owner,id,profile,{major:21,seriesDestination:'new'});
  assert.equal(applied.status,'applied');
  assert.equal(applied.seriesPlacement.groupId,11);
  assert.equal(placements[1].destination,null);
  assert.deepEqual(placements[1].pages.map(page=>basename(page.imagePath)),['result-1.png','result-2.png','result-3.png']);
  assert.equal(calls.length,4);
});

test('a missing receipt is recovered by its page-specific filename before an interrupted request may be resent', async t => {
  const directory = await work(t), calls = [];
  const deps = {async generateImage(config,{prompt}) { calls.push(prompt); return {bytes:png}; }};
  let jobs = createJobs(directory,deps,store);
  const {id} = await jobs.enqueue(owner,{...series,expectedTarget:undefined,options:{seriesLayout:'new'}},profile);
  await finished(jobs,id);
  const storage = join(directory,'jobs',createHash('sha256').update(owner).digest('hex'),id);
  const receiptPath = join(storage,'job.json');
  const receipt = JSON.parse(await readFile(receiptPath,'utf8'));
  assert.equal(receipt.status,'ready');
  receipt.status = 'running';
  receipt.outputs = receipt.outputs.slice(0,1);
  for (const page of receipt.pages.slice(1)) { page.status = 'running'; delete page.output; }
  await rm(join(storage,'result-3.png'));
  await writeFile(receiptPath,JSON.stringify(receipt));
  jobs = createJobs(directory,deps,store);
  const recovered = await jobs.get(owner,id);
  assert.deepEqual(recovered.pages.map(page=>page.status),['ready','ready','interrupted']);
  assert.equal(calls.length,3);
  await assert.rejects(jobs.retryPage(owner,id,profile,{index:2,requestId:randomUUID()}),{status:409});
  await jobs.retryPage(owner,id,profile,{index:2,requestId:randomUUID(),acceptUncertain:true});
  assert.equal((await finished(jobs,id)).status,'ready');
  assert.deepEqual(calls,['共用风格\n封面','共用风格\n五金细节','共用风格\n包装信息','共用风格\n包装信息']);
});

test('batch keeps successful receipt IDs across application and retries only the selected source', async t => {
  const directory = await work(t), calls = [], placed = [];
  let fail = true;
  const jobs = createJobs(directory,{async generateImage(config,{references}) {
    const name = references[0].name;
    calls.push(name);
    if (name === '五金.png' && fail) { fail = false; throw Error('读取五金失败'); }
    return {bytes:png};
  }, photoshop:{async applyPhotoshop({imagePath}) { placed.push(basename(imagePath)); return {}; }}},store);
  const {id} = await jobs.enqueue(owner,{action:'batch',prompt:'修色',files},profile);
  const failed = await finished(jobs,id);
  assert.equal(failed.pages[1].status,'failed');
  assert.equal((await jobs.apply(owner,id,profile)).status,'applied');
  await jobs.retryPage(owner,id,profile,{index:1,requestId:randomUUID()});
  assert.equal((await finished(jobs,id)).status,'ready');
  const applied = await jobs.apply(owner,id,profile);
  assert(applied.pages.every(page=>page.applied));
  assert.deepEqual(calls,['正面.png','五金.png','内里.png','五金.png']);
  assert.deepEqual(placed,['result-1.png','result-3.png','result-2.png']);
});

import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { grayscalePng } from './fixtures/grayscale-png.mjs';
import { createWorkbench } from '../server.mjs';

const brief = '为商业修图和视觉设计工作室做一张3:4、1K电商服务详情图。标题用「商业修图」，按钮用「预约咨询」。';
const size = '768x1024';
const draft = '蓝色护肤瓶的修图示例。';
const refined = '768×1024 竖版商业修图服务详情页。左上「商业修图」是第一阅读层级，中央并列样片呈现修图前后的材质变化，底部设置「预约咨询」按钮。';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function until(read, done) {
  for (let i = 0; i < 150; i++) {
    const result = await read();
    if (done(result)) return result;
    await delay(20);
  }
  assert.fail('Workbench operation timed out');
}

test('single-image service poster preserves the prompt-button quality pass through the Agent and job recipe', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pswb-poster-qa-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const image = grayscalePng(768, 1024), imageCalls = [], textCalls = [];
  let decisions = 0, placed = null;
  const provider = await listen(t, createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/images/generations') {
      imageCalls.push(body);
      res.end(JSON.stringify({data:[{b64_json:image.toString('base64')}]}));
      return;
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const user = body.messages.at(-1).content;
    textCalls.push({user, model:body.model, system:body.messages[0].content});
    let reply = refined;
    if (body.response_format) {
      const design = {route:'generate', direction:'以修图服务为主角，将案例、服务标题与按钮排成完整详情图。', editableText:false};
      reply = JSON.stringify(++decisions === 1 ? {type:'tool', design, name:'generate_image',
        arguments:{prompt:draft, size}} : {type:'done', message:'详情图已生成。'});
    }
    res.end(JSON.stringify({choices:[{message:{content:reply}}]}));
  }));
  const empty = {major:27, pid:17, processStart:'20261120112233.000000+000', name:'',
    documentId:null, historyId:null, activeLayerId:null, layers:[]};
  const poster = {...empty, name:'服务详情图', documentId:41, historyId:1, activeLayerId:3, width:768, height:1024,
    layers:[{id:3, name:'详情图像'}]};
  const photoshop = {
    inspectAgentDocument:async () => placed ? poster : empty,
    async applyPhotoshop({target, imagePath}) {
      assert.equal(target.documentId, null);
      assert.deepEqual(await readFile(imagePath), image);
      placed = poster;
      return {...poster, document:{id:poster.documentId, layerId:poster.activeLayerId}};
    }
  };
  const base = await listen(t, createWorkbench({dataDirectory:directory, photoshop,
    panel:{key:Buffer.alloc(32)}, protector:async (_operation, value) => value}));
  let cookie = '';
  async function api(path, method = 'GET', body, expected = 200) {
    const res = await fetch(base + '/api/' + path, {method, headers:{...panelHeaders, origin:base, cookie,
      'x-pswb-host':'27','x-pswb-preset':'1','content-type':'application/json'}, body:body && JSON.stringify(body)});
    const result = await res.json();
    assert.equal(res.status, expected, JSON.stringify(result));
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return result;
  }
  function job(id) {
    return until(async () => (await api('jobs')).jobs.find(it => it.id === id), it => it && !['running','queued'].includes(it.status));
  }
  await api('account/register', 'POST', {username:'poster-test', password:'temporary-test-password'});
  await api('settings', 'PUT', {image:{baseUrl:provider, model:'poster-image', key:'fixture'},
    vision:{baseUrl:provider, model:'poster-text', key:'fixture'}});

  const rewrite = (await api('jobs', 'POST', {action:'prompt', prompt:brief}, 202)).job;
  const baseline = await job(rewrite.id);
  assert.equal(baseline.text, refined);
  const manual = (await api('jobs', 'POST', {action:'generate', prompt:baseline.text, options:{size}}, 202)).job;
  assert.equal((await job(manual.id)).status, 'ready');

  const runId = randomUUID(), path = 'agent/runs/' + runId;
  await api('agent/runs', 'POST', {requestId:runId, major:27, prompt:brief,
    textRecipient:{baseUrl:provider + '/v1', model:'poster-text'}}, 202);
  const run = await until(async () => (await api(path)).run, it => it.status !== 'running');
  assert.equal(run.status, 'completed', JSON.stringify(run));
  assert.equal(placed?.documentId, poster.documentId);
  const step = run.steps.find(it => it.tool === 'generate_image');
  assert.equal(step?.status, 'completed');
  const {recipe} = await api('jobs/' + step.jobId + '/recipe');
  assert.equal(recipe.prompt, baseline.text);
  assert.equal(recipe.options.size, size);
  assert.deepEqual(imageCalls.map(it => [it.model, it.size, it.prompt]), Array(2).fill(['poster-image', size, refined]));
  assert.equal(step.imagePrompt, refined);
  assert(textCalls.every(it => it.model === 'poster-text'));
  const prompts = textCalls.filter(it => typeof it.user === 'string');
  assert(prompts.some(it => it.user === brief));
  assert(prompts.some(it => it.user.includes(brief) && it.user.includes(draft) && it.system.includes(textCalls[0].system)));
});

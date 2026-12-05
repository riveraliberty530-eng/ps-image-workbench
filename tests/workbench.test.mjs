import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, crc32 } from 'node:zlib';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createAccountServer } from '../account-server.mjs';
import { createWorkbench } from '../server.mjs';
import { hasUsableAlpha } from '../lib/images.mjs';
import { createJobs, describeTask } from '../lib/jobs.mjs';

function chunk(name, data) {
  const type = Buffer.from(name);
  const fixed = Buffer.alloc(8);
  fixed.writeUInt32BE(data.length);
  fixed.writeUInt32BE(crc32(Buffer.concat([type, data])), 4);
  return Buffer.concat([fixed.subarray(0, 4), type, data, fixed.subarray(4)]);
}

function testPng(alpha) {
  const description = Buffer.alloc(13);
  description.writeUInt32BE(2);
  description.writeUInt32BE(1, 4);
  description[8] = 8;
  description[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', description),
    chunk('IDAT', deflateSync(Buffer.from([0, 180, 90, 30, alpha, 30, 60, 90, 255]))),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

async function start(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function stop(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

test('recognizes transparent split elements and rejects opaque PNG', () => {
  assert.equal(hasUsableAlpha(testPng(0)), true);
  assert.equal(hasUsableAlpha(testPng(255)), false);
  assert.equal(hasUsableAlpha(testPng(0).subarray(0, 24)), false);
});

test('switching accounts on the same host clears the previous account’s document preview', async t => {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const dataDirectory = await mkdtemp(join(work, 'account-host-'));
  const photoshop = { async photoshopStatus() {
    return { connected: true, version: '21.0.2', document: { id: 11, name: 'Client A.psd' } };
  } };
  const server = createWorkbench({ dataDirectory, photoshop, panel: { key: Buffer.alloc(32) } });
  const origin = await start(server);
  t.after(async () => { await stop(server); await rm(dataDirectory, { recursive: true }); });
  const headers = { ...panelHeaders, origin, 'Content-Type': 'application/json', 'x-pswb-host': '21' };
  async function register(username) {
    const response = await fetch(origin + '/api/account/register', {
      method: 'POST', headers, body: JSON.stringify({ username, password: 'sample-local-pass' })
    });
    assert.equal(response.status, 200);
    return { cookie: response.headers.get('set-cookie').split(';')[0], state: await response.json() };
  }
  const first = await register('first-user');
  const checked = await fetch(origin + '/api/photoshop/check', {
    method: 'POST', headers: { ...headers, cookie: first.cookie }, body: '{}'
  });
  assert.equal((await checked.json()).document.name, 'Client A.psd');
  const second = await register('second-user');
  assert.equal(second.state.photoshop.connected, false);
  const state = async cookie => (await (await fetch(origin + '/api/state', { headers: { ...headers, cookie } })).json()).photoshop;
  assert.equal((await state(second.cookie)).connected, false);
  assert.equal((await state(first.cookie)).document.name, 'Client A.psd');
});

test('legacy CEP accepts an installation-signed ticket only for local panel origins', async t => {
  await mkdir(new URL('../work/', import.meta.url), { recursive: true });
  const directory = await mkdtemp(fileURLToPath(new URL('../work/cep-origin-', import.meta.url)));
  const seenMajors = [];
  const photoshop = { async photoshopStatus({ major }) {
    seenMajors.push(major);
    return { connected: true, version: '21.0.2' };
  } };
  const key = Buffer.alloc(32, 12);
  const nonce = 'e3a9b6887d0d4162a06f76705313bfc3';
  function ticket(issuedAt, signingKey = key) {
    const mac = createHmac('sha256', signingKey).update(['pswb-cep-v1', issuedAt, nonce].join('\n')).digest('hex');
    return ['v1', issuedAt, nonce, mac].join('.');
  }
  const now = Date.now();
  const panelServer = createWorkbench({ dataDirectory: directory, photoshop, panel: { key } });
  const panel = await start(panelServer);
  t.after(() => stop(panelServer));
  const browserServer = createWorkbench({ dataDirectory: directory, photoshop });
  const browser = await start(browserServer);
  t.after(() => stop(browserServer));

  const proof = { 'x-pswb-cep-proof': ticket(now) };
  const preset = { 'x-pswb-preset': '1', ...proof };
  const form = { 'content-type': 'application/json' };
  assert.equal((await fetch(panel + '/panel')).status, 200);
  assert.equal((await fetch(panel + '/api/state')).status, 403);
  const freshPanel = await fetch(panel + '/api/state', {headers:proof});
  assert.equal((await freshPanel.json()).account.signedIn, false);
  const registration = await fetch(panel + '/api/account/register', {
    method: 'POST', headers: { ...preset, ...form }, body: JSON.stringify({ username: 'fixture', password: 'fixture-password' })
  });
  assert.equal(registration.status, 200);
  const cookie = registration.headers.get('set-cookie').split(';')[0];
  const panelStates = await Promise.all([21, 27].map(major => fetch(panel + '/api/state',
    {headers:{...proof, cookie, 'x-pswb-host':String(major)}}).then(response => response.json())));
  assert.ok(panelStates.every(state => state.account.username === 'fixture'));
  const path = '/api/photoshop/check';
  const check = (service, headers, body) => fetch(service + path, { method: 'POST', headers: { cookie, ...headers }, body });
  assert.equal((await check(panel, { ...preset, ...form }, '{"major":21}')).status, 200);
  assert.equal((await check(panel, { ...proof, 'x-pswb-preset': '2', origin: 'null' })).status, 200);
  assert.equal((await check(panel, { ...preset, origin: 'file://' })).status, 200);
  assert.equal((await check(panel, { ...preset, 'x-pswb-cep-proof': ticket(now + 28000) })).status, 200);
  const settings = await fetch(panel + '/api/settings', { method: 'PUT', headers: { cookie, ...preset, ...form, origin: 'null' },
    body: JSON.stringify({ vision: { model: 'fixture-text', baseUrl: 'https://vision.example' } }) });
  assert.equal(settings.status, 200);
  assert.equal((await settings.json()).vision.model, 'fixture-text');
  for (const headers of [{}, proof, { 'x-pswb-preset': '1' }, { 'x-pswb-preset': '1', origin: 'null' },
    { ...proof, 'x-pswb-preset': '3' }, { ...preset, origin: '' }, { ...preset, origin: 'file://other' },
    { ...preset, origin: 'https://other.example' }, { ...preset, origin: 'http://other.example' }]) {
    assert.equal((await check(panel, headers)).status, 403);
  }
  for (const bad of [ticket(now, Buffer.alloc(32, 37)), ticket(now - (7 * 24 * 3600 + 5) * 1000), ticket(now + 90000),
    ticket(now).replace(nonce, '0'.repeat(32)), 'v2' + ticket(now).slice(2), 'invalid']) {
    assert.equal((await check(panel, { ...preset, origin: 'file://', 'x-pswb-cep-proof': bad })).status, 403);
  }
  assert.equal((await fetch(panel + path, { method: 'POST', headers: preset })).status, 401);
  assert.equal((await fetch(panel + '/panel', { method: 'POST', headers: preset })).status, 403);
  assert.equal((await fetch(panel.replace('127.0.0.1', 'localhost') + path, { method: 'POST', headers: preset })).status, 403);
  const preflight = await fetch(panel + path, { method: 'OPTIONS', headers: {
    origin: 'https://other.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-pswb-preset'
  } });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers.has('access-control-allow-origin'), false);
  assert.equal(preflight.headers.has('access-control-allow-headers'), false);
  assert.equal((await check(browser, preset)).status, 403);
  assert.equal((await check(browser, { ...preset, origin: browser })).status, 401);
  assert.deepEqual(seenMajors, [21, undefined, undefined, undefined]);
});

test('the panel allows independent text credentials only for the prompt assistant', () => {
  const settings = { image: {}, vision: { baseUrl: 'https://vision.example', secret: 'fixture', model: 'fixture' } };
  const request = { action: 'prompt', prompt: '示例' };
  assert.equal(describeTask(request, settings, { standalonePrompt: true }).action, 'prompt');
  assert.throws(() => describeTask(request, settings), { status: 403 });
  assert.throws(() => describeTask({ ...request, action: 'retouch' }, settings, { standalonePrompt: true }), { status: 403 });
  assert.throws(() => describeTask(request, { image: {}, vision: {} }, { standalonePrompt: true }), { status: 403 });
});

test('concurrent duplicate submissions wait for a confirmed capture, and share its rejection', async () => {
  await mkdir(new URL('../work/', import.meta.url), { recursive: true });
  const work = await mkdtemp(fileURLToPath(new URL('../work/jobs-capture-', import.meta.url)));
  const started = Promise.withResolvers();
  const capture = Promise.withResolvers();
  let captures = 0;
  const jobs = createJobs(work, { photoshop: { capturePhotoshop() {
    captures++;
    started.resolve();
    return capture.promise;
  } } }, {});
  const role = { baseUrl: 'http://127.0.0.1', model: 'test', secret: 'fixture' };
  const profile = { image: role, vision: role };
  const request = { action: 'retouch', prompt: 'test', requestId: randomUUID() };
  const first = jobs.enqueue('sample', request, profile);
  await started.promise;
  const second = jobs.enqueue('sample', request, profile);
  const settled = Promise.allSettled([first, second]);
  await new Promise(resolve => setImmediate(resolve));
  capture.reject(new Error('目标已切换'));
  for (const result of await settled) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.status, 409);
  }
  assert.equal(captures, 1);
  assert.deepEqual(await jobs.list('sample'), []);
});

test('panel can apply an owned, previously generated retouch after selecting an empty API preset', async () => {
  await mkdir(new URL('../work/', import.meta.url), { recursive: true });
  const work = await mkdtemp(fileURLToPath(new URL('../work/jobs-stored-retouch-', import.meta.url)));
  const id = randomUUID();
  const owner = 'test-account';
  const directory = join(work, 'jobs', createHash('sha256').update(owner).digest('hex'), id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'result-1.png'), testPng(0));
  await writeFile(join(directory, 'job.json'), JSON.stringify({
    id, action: 'retouch', status: 'ready', canApply: true,
    snapshot: { documentId: 777, scope: 'selection' },
    outputs: [{ file: 'result-1.png', name: 'result.png', mime: 'image/png' }]
  }));
  const calls = [];
  const jobs = createJobs(work, { photoshop: { applyPhotoshop: async options => calls.push(options) } }, {});
  const empty = { image: {}, vision: {} };
  await assert.rejects(jobs.apply(owner, id, empty), { status: 403 });
  await assert.rejects(jobs.apply('another-account', id, empty, { localResultOnly: true }), { status: 404 });
  assert.equal((await jobs.apply(owner, id, empty, { localResultOnly: true })).status, 'applied');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].snapshot.documentId, 777);
});

test('restart recovers a saved retouch and distinguishes an acknowledged paste from an uncertain one', async () => {
  await mkdir(new URL('../work/', import.meta.url), { recursive: true });
  const work = await mkdtemp(fileURLToPath(new URL('../work/jobs-recovery-', import.meta.url)));
  const owner = 'recovery-fixture';
  const parent = join(work, 'jobs', createHash('sha256').update(owner).digest('hex'));
  const calls = [];
  const jobs = createJobs(work, { photoshop: { applyPhotoshop: async options => calls.push(options) } }, {});
  async function seed(status, appliedCount, writeImage = true) {
    const id = randomUUID();
    const directory = join(parent, id);
    await mkdir(directory, { recursive: true });
    if (writeImage) await writeFile(join(directory, 'result-1.png'), testPng(0));
    await writeFile(join(directory, 'job.json'), JSON.stringify({
      id, action: 'retouch', createdAt: new Date().toISOString(), status, appliedCount, canApply: false,
      snapshot: { documentId: 17, scope: 'selection' },
      outputs: [{ file: 'result-1.png', name: '生成结果.png', mime: 'image/png' }]
    }));
    return id;
  }
  const ready = await seed('running', 0);
  const applied = await seed('applying', 1);
  const uncertain = await seed('applying', 0);
  const missing = await seed('running', 0, false);
  const rows = new Map((await jobs.list(owner)).map(job => [job.id, job]));
  assert.equal(rows.get(ready).status, 'ready');
  assert.equal(rows.get(ready).canApply, true);
  assert.equal(rows.get(applied).status, 'applied');
  assert.equal(rows.get(uncertain).canApply, false);
  assert.equal(rows.get(missing).canApply, false);
  const options = { localResultOnly: true };
  await jobs.apply(owner, applied, {}, options);
  await assert.rejects(jobs.apply(owner, uncertain, {}, options), { status: 409 });
  assert.equal(calls.length, 0);
  assert.equal((await jobs.apply(owner, ready, {}, options)).status, 'applied');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].snapshot.documentId, 17);
});

test('a stored candidate can be referenced in order after restart without uploading or resubmitting it', async t => {
  const projectWork = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(projectWork, {recursive:true});
  const workspace = await mkdtemp(join(projectWork, 'candidate-reference-'));
  t.after(() => rm(workspace, {recursive:true, force:true}));
  const owner = 'designer', id = randomUUID();
  const dir = join(workspace, 'jobs', createHash('sha256').update(owner).digest('hex'), id);
  const sourcePath = join(dir, 'photoshop', 'source-a123.png');
  const oldPixels = testPng(8), preferred = testPng(120);
  await mkdir(join(dir, 'photoshop'), {recursive:true});
  await writeFile(sourcePath, oldPixels);
  await writeFile(join(dir, 'result-2.png'), preferred);
  await writeFile(join(dir, 'job.json'), JSON.stringify({id, action:'retouch', status:'ready',
    snapshot:{scope:'selection', inputPath:sourcePath}, outputs:[{file:'result-1.png'}, {file:'result-2.png', name:'候选 2.png'}]}));
  const role = {baseUrl:'https://test.example', model:'test', secret:'fixture'};
  const received = [], adapters = {generateImage: async (_, {references}) => {
    received.push(references.map(ref => ref.bytes));
    return {bytes:preferred};
  }};
  const settings = {credentials:async () => role}, profile = {image:role, vision:role};
  let jobs = createJobs(workspace, adapters, settings);
  const [old] = await jobs.list(owner);
  assert.equal(old.hasSourcePreview, true);
  assert.equal(Boolean(old.hasRecipe), false);
  await assert.rejects(jobs.getRecipe(owner, id), {status:404});
  assert.deepEqual(await jobs.getSourcePreview(owner, id), oldPixels);
  const edit = {action:'reference', prompt:'保留构图', options:{size:'832x1248'}, requestId:randomUUID(),
    files:[{name:'material.png', data:oldPixels.toString('base64')}, {jobId:id, index:1}]};
  const [first, second] = await Promise.all([jobs.enqueue(owner, edit, profile), jobs.enqueue(owner, edit, profile)]);
  assert.equal(first.id, second.id);
  for (let i=0; i<100 && !(await jobs.list(owner)).some(item => item.id===first.id && item.status==='ready'); i++) {
    await new Promise(resolve => setTimeout(resolve,10));
  }
  assert.deepEqual(received, [[oldPixels, preferred]]);
  await rm(join(dir, 'result-2.png'));
  await rm(sourcePath);
  assert.equal((await jobs.enqueue(owner, edit, profile)).id, first.id);
  await assert.rejects(jobs.getSourcePreview(owner, id), {status:404});
  jobs = createJobs(workspace, adapters, settings);
  assert.equal((await jobs.list(owner)).some(item => item.hasSourcePreview), false);
  assert.deepEqual(await jobs.getRecipe(owner, first.id), {action:'reference', prompt:'保留构图',
    options:{size:'832x1248',count:1}, referenceCount:2});
  await assert.rejects(jobs.enqueue(owner, {...edit, requestId:randomUUID()}, profile), {status:404});
  assert.equal(received.length, 1);
});

test('after restart the recent history limit keeps the newest jobs regardless of their UUIDs', async () => {
  await mkdir(new URL('../work/', import.meta.url), { recursive: true });
  const work = await mkdtemp(fileURLToPath(new URL('../work/jobs-history-', import.meta.url)));
  const owner = 'history-fixture';
  const parent = join(work, 'jobs', createHash('sha256').update(owner).digest('hex'));
  const ids = Array.from({ length: 50 }, (_, index) => '00000000-0000-4000-8000-' + String(index).padStart(12, '0'));
  await Promise.all(ids.map(async (id, index) => {
    const directory = join(parent, id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'job.json'), JSON.stringify({
      id, createdAt: new Date(Date.UTC(2025, 0, 1) - index * 1000).toISOString(), action: 'prompt', status: 'ready', outputs: []
    }));
  }));
  const jobs = createJobs(work, {}, {});
  assert.deepEqual((await jobs.list(owner)).map(job => job.id), ids.slice(0, 48));
});

test('batch placement resumes after confirmed writes and blocks retries for uncertain writes', async () => {
  await mkdir(new URL('../work/', import.meta.url), { recursive: true });
  const work = await mkdtemp(fileURLToPath(new URL('../work/jobs-apply-', import.meta.url)));
  const successful = [];
  const attempts = [];
  let failure = 'photoshop_not_running';
  const dependencies = {
    generateImage: async () => ({ bytes: testPng(0) }),
    photoshop: { async applyPhotoshop({ name }) {
      attempts.push(name);
      if (failure && name.includes('套图 2')) {
        throw Object.assign(new Error('测试中断'), { code: failure, unknown: failure === 'photoshop_unknown' });
      }
      successful.push(name);
    } }
  };
  const role = { baseUrl: 'http://127.0.0.1', model: 'test', secret: 'fixture' };
  const profile = { image: role, vision: role };
  const store = { credentials: async () => role };
  let jobs = createJobs(work, dependencies, store);

  async function series() {
    const job = await jobs.enqueue('sample', { action: 'series', prompts: ['a', 'b'] }, profile);
    for (let i = 0; i < 100; i++) {
      const latest = (await jobs.list('sample')).find(({ id }) => id === job.id);
      if (latest.canApply) return job.id;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('series was not generated');
  }
  const first = await series();
  assert.equal((await jobs.apply('sample', first, profile)).canApply, true);
  failure = null;
  jobs = createJobs(work, dependencies, store);
  assert.equal((await jobs.apply('sample', first, profile)).status, 'applied');
  assert.equal(successful.length, 2);
  assert.equal(new Set(successful).size, 2);
  assert.equal(attempts.length, 3);

  failure = 'photoshop_unknown';
  const second = await series();
  assert.equal((await jobs.apply('sample', second, profile)).canApply, false);
  await assert.rejects(jobs.apply('sample', second, profile), { status: 409 });
  assert.equal(attempts.length, 5);
});

test('remote accounts, DPAPI, two-key tier and eight workbench workflows', { timeout: 65000, skip: process.platform !== 'win32' }, async (t) => {
  await mkdir(new URL('../work/', import.meta.url), { recursive: true });
  const work = await mkdtemp(fileURLToPath(new URL('../work/workbench-integration-', import.meta.url)));
  const counts = { image: 0, vision: 0 };
  const imageKey = 'fixture-image-local-token';
  const visionKey = 'fixture-vision-local-token';
  const sample = testPng(0);
  const png = sample.toString('base64');
  const grayHeader = Buffer.from(sample.subarray(16, 29));
  grayHeader[9] = 0;
  const selection = Buffer.concat([sample.subarray(0, 8), chunk('IHDR', grayHeader),
    chunk('IDAT', deflateSync(Buffer.from([0, 128, 255]))), chunk('IEND', Buffer.alloc(0))]);
  let maskedRequests = 0;
  const providers = createServer(async (request, response) => {
    const body = [];
    for await (const piece of request) body.push(piece);
    const raw = Buffer.concat(body).toString('utf8');
    const isImage = /^\/v1\/images\/(generations|edits)$/.test(request.url);
    const isVision = request.url === '/v1/chat/completions';
    const json = (status, content) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(content));
    };
    if (isImage && request.headers.authorization === 'Bearer ' + imageKey && raw.includes('gpt-image-2.5')) {
      counts.image++;
      if (raw.includes('name="mask"')) maskedRequests++;
      if (raw.includes('拒绝样例')) return json(400, { developmentFixture: 'error' });
      return json(200, { data: [{ b64_json: png }] });
    }
    if (isVision && request.headers.authorization === 'Bearer ' + visionKey && raw.includes('vision-fixture')) {
      counts.vision++;
      const text = raw.includes('PSD 分层分析器') ? JSON.stringify({ parts: [
        { kind: 'image', name: '产品', description: '一只包', box: [0.1, 0.2, 0.7, 0.6] },
        { kind: 'text', name: '标题', text: '试验标题', box: [0, 0, 0.7, 0.1] }
      ] }) : '保留产品轮廓，使用中性纸质背景。';
      return json(200, { choices: [{ message: { content: text } }] });
    }
    json(401, { developmentFixture: 'wrong-route-or-key' });
  });
  const modelUrl = await start(providers);
  t.after(() => stop(providers));
  const identity = createAccountServer({ dataDirectory: join(work, 'identities') });
  const identityUrl = await start(identity);
  t.after(() => stop(identity));
  const hostCalls = [];
  let refuseApply = false;
  const photoshop = {
    async photoshopStatus() {
      return { connected: true, document: { id: 777, name: '仅测试', width: 2, height: 1 }, hasSelection: true };
    },
    async capturePhotoshop({ scope, directory, expectedTarget }) {
      const inputPath = join(directory, 'source.png');
      await writeFile(inputPath, sample);
      hostCalls.push({ scope, expectedTarget });
      if (scope === 'selection') {
        const maskPath = join(directory, 'mask.png');
        await writeFile(maskPath, selection);
        return { inputPath, scope, maskPath, bounds: [0, 0, 2, 1], documentId: 777 };
      }
      return { inputPath, scope, documentId: 777 };
    },
    async applyPhotoshop(options) {
      if (refuseApply) throw Object.assign(new Error('Photoshop 尚未打开'), { code: 'photoshop_not_running' });
      hostCalls.push({ apply: options });
    },
    async splitPhotoshop(options) { hostCalls.push({ split: options }); },
    async cutoutPhotoshop(options) { hostCalls.push({ cutout: options }); }
  };
  const workbench = createWorkbench({ dataDirectory: join(work, 'data'), accountUrl: identityUrl, photoshop });
  const origin = await start(workbench);
  t.after(() => stop(workbench));

  let session = '';
  async function api(path, { method = 'GET', body, hasSession = true, expected = 200, from = origin } = {}) {
    const reply = await fetch(origin + path, {
      method,
      headers: {
        origin: from,
        ...(hasSession && session ? { cookie: session } : {}),
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const json = await reply.json();
    assert.equal(reply.status, expected, JSON.stringify(json));
    if (reply.headers.has('set-cookie')) session = reply.headers.get('set-cookie').split(';')[0];
    return json;
  }
  async function complete(id) {
    for (let i = 0; i < 120; i++) {
      const job = (await api('/api/jobs')).jobs.find((item) => item.id === id);
      if (job && !['queued', 'running'].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Timed out waiting for integration job');
  }
  async function task(spec, status = 'ready') {
    const { job } = await api('/api/jobs', { method: 'POST', body: spec, expected: 202 });
    const result = await complete(job.id);
    assert.equal(result.status, status, JSON.stringify(result));
    return result;
  }

  assert.deepEqual((await api('/api/state')).access, { basic: false, advanced: false });
  await api('/api/jobs', { method: 'POST', body: { action: 'generate' }, expected: 401 });
  await api('/api/account/register', {
    method: 'POST', body: { username: 'sample', password: 'test-password-123' }, from: 'https://other.example', expected: 403
  });
  const login = await api('/api/account/register', { method: 'POST', body: { username: 'sample', password: 'test-password-123' } });
  assert.equal(login.account.mode, 'server');
  assert.equal(login.account.signedIn, true);
  assert.equal((await api('/api/photoshop/check', { method: 'POST' })).hasSelection, true);
  await api('/api/jobs', { method: 'POST', body: { action: 'generate' }, expected: 403 });
  let profile = await api('/api/settings', { method: 'PUT', body: {
    image: { baseUrl: modelUrl, model: 'gpt-image-2.5', key: imageKey }
  } });
  assert.deepEqual(profile.access, { basic: true, advanced: false });
  assert.equal(profile.image.hasKey, true);
  assert.ok(!JSON.stringify(profile).includes(imageKey));
  for (const action of ['cutout', 'series', 'batch', 'prompt']) {
    await api('/api/jobs', { method: 'POST', body: { action }, expected: 403 });
  }
  assert.deepEqual(counts, { image: 0, vision: 0 });
  const requestId = randomUUID();
  const generated = await task({ action: 'generate', prompt: '生成白底图', requestId });
  await task({ action: 'generate', prompt: '生成白底图', requestId });
  await api('/api/jobs', { method: 'POST', body: { action: 'generate', prompt: '另一个任务', requestId }, expected: 409 });
  assert.equal(counts.image, 1);
  const downloaded = await fetch(origin + generated.outputs[0].url, { headers: { cookie: session } });
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), sample);
  await task({ action: 'reference', prompt: '保留材质', source: 'layer' });
  const expectedTarget = { documentId: 777, layerId: 2, pid: 100 };
  const retouch = await task({ action: 'retouch', prompt: '只改选区为蓝色', expectedTarget });
  assert.equal(retouch.hasSourcePreview, true);
  assert.equal(retouch.hasRecipe, true);
  assert.equal(retouch.recipe, undefined);
  assert.equal(retouch.promptPreview, '只改选区为蓝色');
  assert.deepEqual((await api('/api/jobs/' + retouch.id + '/recipe')).recipe, {
    action:'retouch', prompt:'只改选区为蓝色', options:{count:1, size:'auto'}, referenceCount:0
  });
  const sourceUrl = '/api/jobs/' + retouch.id + '/source';
  const source = await fetch(origin + sourceUrl, {headers:{cookie:session}});
  assert.equal(source.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await source.arrayBuffer()), sample);
  assert.equal((await fetch(origin + sourceUrl)).status, 401);
  await api('/api/jobs/' + generated.id + '/source', {expected:404});
  assert.equal(maskedRequests, 1);
  assert.deepEqual(hostCalls.find(call => call.scope === 'selection').expectedTarget, expectedTarget);
  refuseApply = true;
  const unavailable = await api('/api/jobs/' + retouch.id + '/apply', { method: 'POST' });
  assert.equal(unavailable.job.canApply, true);
  assert.equal(unavailable.job.status, 'ready');
  refuseApply = false;
  await api('/api/jobs/' + retouch.id + '/apply', {method:'POST', body:{opacity:0}, expected:400});
  const applied = await api('/api/jobs/' + retouch.id + '/apply', { method: 'POST', body:{opacity:65} });
  assert.equal(applied.job.status, 'applied');
  assert.match(applied.job.message, /65%/);
  assert.equal(hostCalls.find(call => call.apply?.snapshot?.scope==='selection').apply.opacity,65);
  await api('/api/jobs/' + retouch.id + '/apply', {method:'POST', body:{opacity:80}, expected:409});
  await api('/api/jobs/' + retouch.id + '/apply', { method: 'POST' });
  assert.equal(hostCalls.filter((call) => call.apply?.snapshot?.scope === 'selection').length, 1);

  profile = await api('/api/settings', { method: 'PUT', body: {
    vision: { baseUrl: modelUrl, model: 'vision-fixture', key: visionKey }
  } });
  assert.deepEqual(profile.access, { basic: true, advanced: true });
  assert.ok(!JSON.stringify(profile).includes(visionKey));
  const profileDir = join(work, 'data', 'profiles');
  const savedProfile = await readFile(join(profileDir, (await readdir(profileDir))[0], 'settings.json'), 'utf8');
  assert.ok(!savedProfile.includes(imageKey));
  assert.ok(!savedProfile.includes(visionKey));
  const passwords = await readFile(join(work, 'identities', 'accounts.json'), 'utf8');
  assert.ok(!passwords.includes('test-password-123'));

  await task({ action: 'cutout' }, 'applied');
  assert.equal(hostCalls.find((call) => call.cutout).cutout.snapshot.scope, 'layer');
  const split = await task({ action: 'split', source: 'document', options: { maxParts: 2 } });
  assert.equal(split.outputs.length, 0);
  assert.equal(split.splitMode, 'regions');
  assert.match(split.text, /文字 · 标题/);
  assert.equal((await api('/api/jobs/' + split.id + '/apply', { method: 'POST' })).job.status, 'applied');
  assert.deepEqual(hostCalls.find((call) => call.split).split.parts.find((part) => part.kind === 'text').box, [0, 0, 0.7, 0.1]);
  const series = await task({ action: 'series', prompt: '维持同系列颜色', prompts: ['封面', '拒绝样例', '详情'] }, 'partial');
  assert.deepEqual((await api('/api/jobs/' + series.id + '/recipe')).recipe.prompts, ['封面', '拒绝样例', '详情']);
  assert.equal(series.outputs.length, 2);
  assert.equal(series.canApply, true);
  const batch = await task({ action: 'batch', prompt: '统一色温', source: 'files', files: [
    { name: 'source-1.png', data: png }, { name: 'source-2.png', data: png }
  ] });
  assert.equal(batch.outputs.length, 2);
  const prompt = await task({ action: 'prompt', prompt: '更具体地描述白底商品图', source: 'files', files: [
    { name: 'source.png', data: png }
  ] });
  assert.match(prompt.text, /保留产品轮廓/);
  assert.deepEqual(counts, { image: 8, vision: 2 });
  const nextDraft = {action:'reference', prompt:'保留构图并调整色调', source:'files', requestId:randomUUID(),
    files:[{jobId:series.id, index:1}]};
  const nextJob = await task(nextDraft);
  assert.equal((await api('/api/jobs/' + nextJob.id + '/recipe')).recipe.referenceCount, 1);
  assert.equal((await task(nextDraft)).id, nextJob.id);
  assert.deepEqual(counts, {image:9, vision:2});

  await api('/api/settings', { method: 'PUT', body: {
    image: { baseUrl: 'https://different.example/v1' }
  }, expected: 400 });
  profile = await api('/api/settings', { method: 'PUT', body: { vision: { key: '' } } });
  assert.deepEqual(profile.access, { basic: true, advanced: false });
  await api('/api/jobs/' + series.id + '/apply', { method: 'POST', expected: 403 });
  await api('/api/account/logout', { method: 'POST' });
  await api('/api/account/register', { method: 'POST', body: { username: 'second', password: 'test-password-321' } });
  assert.equal((await api('/api/jobs')).jobs.length, 0);
  assert.equal((await fetch(origin + generated.outputs[0].url, { headers: { cookie: session } })).status, 404);
  await api(sourceUrl, {expected:404});
  await api('/api/jobs/' + retouch.id + '/recipe', {expected:404});
  await api('/api/settings', {method:'PUT', body:{image:{baseUrl:modelUrl, model:'gpt-image-2.5', key:imageKey}}});
  await api('/api/jobs', {method:'POST', body:nextDraft, expected:404});
  assert.deepEqual(counts, {image:9, vision:2});

  const otherInstall = createWorkbench({ dataDirectory: join(work, 'other-install'), accountUrl: identityUrl, photoshop });
  const otherOrigin = await start(otherInstall);
  t.after(() => stop(otherInstall));
  const sharedLogin = await fetch(otherOrigin + '/api/account/login', {
    method: 'POST',
    headers: { origin: otherOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'sample', password: 'test-password-123' })
  });
  assert.equal(sharedLogin.status, 200);
  const otherProfile = await sharedLogin.json();
  assert.equal(otherProfile.account.username, 'sample');
  assert.equal(otherProfile.account.mode, 'server');
  assert.deepEqual(otherProfile.access, { basic: false, advanced: false });
});

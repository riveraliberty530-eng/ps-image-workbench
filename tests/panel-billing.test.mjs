import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createWorkbench } from '../server.mjs';

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    if (!server.listening) return;
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

test('a provider billing refusal stops a paid batch, preserves its image, and isolates account history', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=', 'base64');
  const upstreamCalls = [];
  const upstream = await listen(createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), { headers: request.headers }).formData();
    upstreamCalls.push([request.url, form.get('image').name, form.get('size')]);
    if (upstreamCalls.length === 1) return response.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
    response.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      error: { code: 'insufficient_user_quota', message: 'fixture-internal-billing-account' }
    }));
  }), t);
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'panel-billing-'));
  const imports = [];
  const photoshop = { async applyPhotoshop({ imagePath }) {
    imports.push(imagePath);
    if (imports.length === 1) throw Object.assign(new Error('模拟未打开 Photoshop'), { code: 'photoshop_not_running' });
    assert.deepEqual(await readFile(imagePath), png);
  } };
  const protector = async (action, value) => action === 'protect' ? Buffer.from(value).toString('base64') : Buffer.from(value, 'base64').toString();
  const makeServer = () => createWorkbench({ dataDirectory: directory, panel: { key: Buffer.alloc(32) }, protector, photoshop });
  const firstServer = makeServer();
  let base = await listen(firstServer, t);
  let cookie = '';
  async function call(path, method = 'GET', body, status = 200, slot = '1') {
    const reply = await fetch(base + path, {
      method, body: body && JSON.stringify(body),
      headers: { ...panelHeaders, origin: base, cookie, 'Content-Type': 'application/json', 'x-pswb-preset': slot, 'x-pswb-host': '21' }
    });
    assert.equal(reply.status, status, path);
    if (reply.headers.has('set-cookie')) cookie = reply.headers.get('set-cookie').split(';')[0];
    return reply.json();
  }
  const alice = { username: 'batch-owner', password: 'local-billing-fixture' };
  await call('/api/account/register', 'POST', alice);
  await call('/api/settings', 'PUT', { image: { baseUrl: upstream, model: 'fixture', key: 'fixture-key' } });
  const request = {
    action: 'batch', requestId: randomUUID(), prompt: '亚麻包，保留原有结构',
    files: ['front.png', 'side.png', 'strap.png', 'lining.png'].map(name => ({ name, data: png.toString('base64') })),
    options: { size: '832x1248' }
  };
  await call('/api/jobs', 'POST', { ...request, requestId: 'damaged-request-id' }, 400);
  const incomplete = { name: 'incomplete.png', data: png.subarray(0, -3).toString('base64') };
  const rejected = await call('/api/jobs', 'POST', { ...request, files: [...request.files, incomplete] }, 400);
  assert.match(rejected.error, /第 5 张.*文件不完整/);
  assert.equal(upstreamCalls.length, 0);
  await Promise.all([call('/api/jobs', 'POST', request, 202), call('/api/jobs', 'POST', request, 202)]);
  let job;
  for (let i = 0; i < 200; i++) {
    [job] = (await call('/api/jobs')).jobs;
    if (job.status === 'partial') break;
    await delay(15);
  }
  assert.equal(job.status, 'partial');
  assert.deepEqual(job.progress, { current: 2, total: 4 });
  assert.match(job.message, /剩余 2 项未发送/);
  assert.match(job.error, /第 2 项.*HTTP 403.*余额或可用额度不足/);
  assert(!JSON.stringify(job).includes('fixture-internal-billing-account'));
  assert.equal(job.outputs.length, 1);
  assert.deepEqual(upstreamCalls, [
    ['/v1/images/edits', 'front.png', '832x1248'], ['/v1/images/edits', 'side.png', '832x1248']
  ]);

  // Reopen the service and sign in to a different account in the same data directory.
  await new Promise(resolve => firstServer.close(resolve));
  base = await listen(makeServer(), t);
  cookie = '';
  await call('/api/account/register', 'POST', { username: 'other-local-user', password: alice.password });
  assert.deepEqual((await call('/api/jobs')).jobs, []);
  assert.equal((await call('/api/state')).image.hasKey, false);
  const path = '/api/jobs/' + job.id;
  await call(path + '/apply', 'POST', {}, 404);
  await call(path + '/output/0', 'GET', undefined, 404);
  await call('/api/account/logout', 'POST', {});
  await call('/api/account/login', 'POST', alice);
  assert.equal((await call('/api/state', 'GET', undefined, 200, '2')).image.hasKey, false);
  const saved = (await call('/api/jobs')).jobs[0];
  assert.equal(saved.error, job.error);
  const first = await call(path + '/apply', 'POST', {}, 200, '2');
  assert.equal(first.job.canApply, true);
  const retried = await call(path + '/apply', 'POST', {}, 200, '2');
  assert.equal(retried.job.status, 'applied');
  await call(path + '/apply', 'POST', {});
  assert.equal(imports.length, 2);
  assert.equal(imports[0], imports[1]);
  // Repeated submission of the same request ID must never regenerate a missing page.
  await call('/api/jobs', 'POST', request, 202);
  assert.equal(upstreamCalls.length, 2);
});

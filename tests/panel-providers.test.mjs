import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import { createWorkbench } from '../server.mjs';
import { pngChunk } from '../lib/images.mjs';

const browser = process.env.PSWB_TEST_BROWSER || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find(existsSync);

async function start(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((done) => server.close(done)); });
  return 'http://127.0.0.1:' + server.address().port;
}

const protector = async (action, value) => action === 'protect'
  ? 'enc:' + Buffer.from(value, 'utf8').toString('base64')
  : Buffer.from(String(value).replace(/^enc:/, ''), 'base64').toString('utf8');

test('multi-provider CRUD, shared key across image/vision, connection test and URL-change key guard', async (t) => {
  const seenAuth = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=', 'base64');
  const upstream = await start(createServer((req, res) => {
    seenAuth.push([req.method, req.url, req.headers.authorization]);
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'gpt-image-2.6' },
          { id: 'seedream-4.0' },
          { id: 'qwen-vl-max' },
          { id: 'deepseek-v3' }
        ]
      }));
      return;
    }
    if (req.url.endsWith('/images/generations')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
      return;
    }
    res.writeHead(404).end();
  }), t);

  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'panel-providers-'));
  const base = await start(createWorkbench({ dataDirectory: directory, protector, panel: { key: Buffer.alloc(32) } }), t);

  let cookie = '';
  async function call(path, method = 'GET', body, status = 200) {
    const res = await fetch(base + path, {
      method,
      headers: { ...panelHeaders, 'content-type': 'application/json', origin: base, cookie, 'x-pswb-preset': '1', 'x-pswb-host': '27' },
      body: body && JSON.stringify(body)
    });
    assert.equal(res.status, status, path);
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return res.json();
  }

  await call('/api/account/register', 'POST', { username: 'studio-user', password: 'studio-password-123' });

  const probe = await call('/api/models', 'POST', { baseUrl: upstream + '/relay', key: 'sk-relay-secret-1' });
  assert.equal(probe.baseUrl, upstream + '/relay/v1');
  assert.equal(typeof probe.latencyMs, 'number');
  assert.equal(probe.models.length, 4);
  assert(!JSON.stringify(probe).includes('sk-relay-secret-1'));

  const s1 = await call('/api/providers/save', 'POST', {
    name: '主力中转',
    baseUrl: upstream + '/relay',
    key: 'sk-relay-secret-1',
    models: probe.models,
    assignImageModel: 'gpt-image-2.6',
    assignVisionModel: 'qwen-vl-max'
  });
  const p1Id = s1.savedProviderId;
  assert.ok(p1Id);
  assert.deepEqual(s1.access, { basic: true, advanced: true });

  const s2 = await call('/api/providers/save', 'POST', {
    name: '火山方舟',
    baseUrl: upstream + '/ark/v3',
    key: 'sk-ark-secret-2'
  });
  const p2Id = s2.savedProviderId;

  const s3 = await call('/api/providers/save', 'POST', {
    name: '阿里百炼',
    baseUrl: upstream + '/dashscope/compatible-mode/v1',
    key: 'sk-bailian-secret-3'
  });
  const p3Id = s3.savedProviderId;
  assert.equal(s3.providers.length, 3);
  assert(!JSON.stringify(s3).includes('sk-relay-secret-1'));

  const hash = createHash('sha256').update('local\0studio-user').digest('hex');
  const rawProvidersFile = await readFile(join(directory, 'profiles', hash, 'providers.json'), 'utf8');
  assert(!rawProvidersFile.includes('sk-relay-secret-1'));
  assert(rawProvidersFile.includes('enc:'));

  const p2Catalog = await call('/api/models', 'POST', { providerId: p2Id });
  assert.equal(p2Catalog.baseUrl, upstream + '/ark/v3');
  await call('/api/models', 'POST', { providerId: p2Id, baseUrl: upstream + '/evil' }, 400);
  await call('/api/providers/save', 'POST', { id: p2Id, name: '火山改地址', baseUrl: upstream + '/other' }, 400);
  await call('/api/providers/save', 'POST', { name: '不支持的协议', baseUrl: upstream, protocol: 'gemini-native', key: 'sk-test' }, 400);

  const switched = await call('/api/settings', 'PUT', {
    selection: {
      image: { providerId: p2Id, model: 'seedream-4.0' },
      vision: { providerId: p1Id, model: 'deepseek-v3' }
    }
  });
  assert.equal(switched.image.baseUrl, upstream + '/ark/v3');
  assert.equal(switched.image.model, 'seedream-4.0');
  assert.equal(switched.vision.baseUrl, upstream + '/relay/v1');
  assert.equal(switched.vision.model, 'deepseek-v3');

  const jobReply = await call('/api/jobs', 'POST', {
    action: 'generate',
    prompt: '测试多服务商生图调用',
    options: { size: '1024x1024', count: 1 }
  }, 202);
  assert.ok(jobReply.job.id);
  for (let i = 0; i < 60; i++) {
    const [latest] = (await call('/api/jobs')).jobs;
    if (latest.status === 'ready') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert(seenAuth.some(([m, u, auth]) => m === 'POST' && u === '/ark/v3/images/generations' && auth === 'Bearer sk-ark-secret-2'));

  const afterDelete = await call('/api/providers/delete', 'POST', { id: p2Id });
  assert.equal(afterDelete.providers.length, 2);
  assert.equal(afterDelete.selection.image.providerId, '');
  assert.equal(afterDelete.access.basic, false);
  assert.equal(afterDelete.vision.model, 'deepseek-v3');
  assert.ok(afterDelete.providers.some((p) => p.id === p3Id));
});

test('legacy migration preserves cleared-key roles in both directions without leaking the other role key', async (t) => {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'panel-legacy-isolation-'));
  const base = await start(createWorkbench({ dataDirectory: directory, protector, panel: { key: Buffer.alloc(32) } }), t);

  async function runScenario(username, legacySettings, expectBasic, expectVisionKey) {
    let cookie = '';
    async function call(path, method = 'GET', body, status = 200) {
      const res = await fetch(base + path, {
        method,
        headers: { ...panelHeaders, 'content-type': 'application/json', origin: base, cookie, 'x-pswb-preset': '1' },
        body: body && JSON.stringify(body)
      });
      assert.equal(res.status, status, path);
      if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
      return res.json();
    }
    await call('/api/account/register', 'POST', { username, password: 'migration-password-123' });
    const hash = createHash('sha256').update('local\0' + username).digest('hex');
    await mkdir(join(directory, 'profiles', hash), { recursive: true });
    await writeFile(join(directory, 'profiles', hash, 'settings.json'), JSON.stringify(legacySettings), 'utf8');

    const initial = await call('/api/state');
    assert.equal(initial.access.basic, expectBasic);
    assert.equal(initial.vision.hasKey, expectVisionKey);

    // Triggering v2 persistence by adding an unrelated provider must NOT re-enable the cleared role
    const afterSave = await call('/api/providers/save', 'POST', {
      name: '无关新服务商',
      baseUrl: 'https://unrelated.example/v1',
      key: 'sk-unrelated'
    });
    assert.equal(afterSave.access.basic, expectBasic);
    assert.equal(afterSave.image.hasKey, expectBasic);
    assert.equal(afterSave.vision.hasKey, expectVisionKey);
    assert.equal(afterSave.access.advanced, false);
  }

  // Direction A: image has key, vision shares same URL & keeps model name, but vision key was cleared
  await runScenario('cleared-vision', {
    profileName: '共用站',
    image: { baseUrl: 'https://shared.example/v1', model: 'gpt-image-2.5', secret: await protector('protect', 'sk-img-only') },
    vision: { baseUrl: 'https://shared.example/v1', model: 'gpt-4o', secret: '' }
  }, true, false);

  // Direction B: vision has key, image shares same URL & keeps model name, but image key was cleared
  await runScenario('cleared-image', {
    profileName: '共用站',
    image: { baseUrl: 'https://shared.example/v1', model: 'gpt-image-2.5', secret: '' },
    vision: { baseUrl: 'https://shared.example/v1', model: 'gpt-4o', secret: await protector('protect', 'sk-vis-only') }
  }, false, true);
});

test('provider catalog refresh isolates pinned models per provider and legacy slot 2 Agent chats remain reachable', async (t) => {
  const upstream = await start(createServer(async (req, res) => {
    if (req.url === '/prov-a/v1/models') {
      const big = Array.from({ length: 1600 }, (_, i) => ({
        id: i === 1599 ? 'tail-image-model' : 'generic-model-' + String(i).padStart(4, '0')
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: big }));
      return;
    }
    if (req.url === '/prov-b/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'qwen-plus' }] }));
      return;
    }
    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ type: 'done', message: '已完成排版建议' }) } }] }));
      return;
    }
    res.writeHead(404).end();
  }), t);

  const photoshop = {
    async inspectAgentDocument() {
      return {
        major: 27, pid: 999, processStart: '2026-11-23T08:00:00Z',
        documentId: 7, historyId: 1, activeLayerId: 2, width: 800, height: 800, name: '测试海报.psd', layers: []
      };
    }
  };

  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'panel-review-backend-'));
  const base = await start(createWorkbench({ dataDirectory: directory, photoshop, protector, panel: { key: Buffer.alloc(32) } }), t);

  let cookie = '';
  async function call(path, method = 'GET', body, slot = '1', major = '27', status = 200) {
    const res = await fetch(base + path, {
      method,
      headers: { ...panelHeaders, 'content-type': 'application/json', origin: base, cookie, 'x-pswb-preset': slot, 'x-pswb-host': major },
      body: body && JSON.stringify(body)
    });
    assert.equal(res.status, status, path);
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return res.json();
  }

  await call('/api/account/register', 'POST', { username: 'slot2-author', password: 'slot2-password-123' });

  // Create a legacy Agent conversation in slot 2 before upgrading
  await call('/api/settings', 'PUT', {
    vision: { baseUrl: upstream + '/prov-b', model: 'deepseek-chat', key: 'sk-slot2' }
  }, '2');
  const legacyReqId = randomUUID();
  const textRecipient = {baseUrl:upstream + '/prov-b/v1', model:'deepseek-chat'};
  await call('/api/agent/runs', 'POST', { requestId: legacyReqId, major: 27, intent: 'advise', prompt: '旧配置二的版式提问', textRecipient }, '2', '27', 202);
  for (let i = 0; i < 60; i++) {
    const r = await call('/api/agent/runs/' + legacyReqId, 'GET', undefined, '2');
    if (r.run.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 20));
  }

  // Large 1,600-model catalog lookup and provider save
  const catalogA = await call('/api/models', 'POST', { baseUrl: upstream + '/prov-a', key: 'sk-a' });
  assert.equal(catalogA.models.length, 1600);
  const saveA = await call('/api/providers/save', 'POST', {
    name: '大目录服务商A',
    baseUrl: upstream + '/prov-a',
    key: 'sk-a',
    models: catalogA.models,
    assignImageModel: 'tail-image-model'
  });
  const idA = saveA.savedProviderId;
  const provA = saveA.providers.find((p) => p.id === idA);
  assert.ok(provA.models.some((m) => m.id === 'tail-image-model'), 'Assigned tail model must remain pinned');

  const saveB = await call('/api/providers/save', 'POST', {
    name: '文本服务商B',
    baseUrl: upstream + '/prov-b',
    key: 'sk-b',
    assignVisionModel: 'deepseek-chat'
  });
  const idB = saveB.savedProviderId;

  // Refreshing provider B must NEVER inject provider A's image model into B's cached models
  await call('/api/models', 'POST', { providerId: idB });
  const stateAfterRefresh = await call('/api/state');
  const provB = stateAfterRefresh.providers.find((p) => p.id === idB);
  assert.deepEqual(provB.models.map((m) => m.id).sort(), ['deepseek-chat', 'qwen-plus']);

  // Unified panel (slot 1) can list, open, and continue the legacy slot 2 conversation on same host
  const convList = await call('/api/agent/conversations');
  assert.equal(convList.conversations.length, 1);
  assert.equal(convList.conversations[0].id, legacyReqId);
  assert.equal(convList.conversations[0].title, '旧配置二的版式提问');

  // Different Photoshop host major must not see it
  const otherHostList = await call('/api/agent/conversations', 'GET', undefined, '1', '21');
  assert.deepEqual(otherHostList.conversations, []);

  const opened = await call('/api/agent/conversations/' + legacyReqId);
  assert.equal(opened.turns.length, 1);
  assert.equal(opened.turns[0].reply, '已完成排版建议');

  // Continue the legacy slot 2 conversation from unified slot 1
  const followId = randomUUID();
  await call('/api/agent/runs', 'POST', {
    requestId: followId,
    conversationId: legacyReqId,
    major: 27,
    intent: 'advise',
    textRecipient,
    prompt: '升级后继续追问第二轮'
  }, '1', '27', 202);
  for (let i = 0; i < 60; i++) {
    const r = await call('/api/agent/runs/' + followId);
    if (r.run.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const reopened = await call('/api/agent/conversations/' + legacyReqId);
  assert.equal(reopened.turns.length, 2);
  assert.equal(reopened.turns[0].prompt, '旧配置二的版式提问');
  assert.equal(reopened.turns[1].prompt, '升级后继续追问第二轮');
});

test('preview-panel script never uses a plaintext passthrough protector', async () => {
  const source = await readFile(new URL('../tools/preview-panel.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /protector:\s*async\s*\([^)]*\)\s*=>\s*value/);
});

test('panel UI guards draft key on URL edits, ignores stale test responses, filters auto-assign, rolls back failed switch and resets quick-apply opacity', {
  skip: browser ? false : 'Set PSWB_TEST_BROWSER to a Chromium executable.'
}, async (t) => {
  const maskHeader = Buffer.alloc(13);
  maskHeader.writeUInt32BE(2, 0);
  maskHeader.writeUInt32BE(1, 4);
  maskHeader[8] = 8;
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', maskHeader),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 128, 255]))),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  let releaseSlowSiteA, releaseSlowClose;
  const slowSiteAGate = new Promise((resolve) => { releaseSlowSiteA = resolve; });
  const slowCloseGate = new Promise((resolve) => { releaseSlowClose = resolve; });
  const receivedModelsAuth = [];
  const appliedOpacities = [];
  let failNextSettingsPut = false;

  const upstream = await start(createServer(async (req, res) => {
    receivedModelsAuth.push([req.url, req.headers.authorization]);
    if (req.url === '/slow-a/v1/models') {
      await slowSiteAGate;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-image-2.5' }] }));
      return;
    }
    if (req.url === '/slow-close/v1/models') {
      await slowCloseGate;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-image-2.5' }] }));
      return;
    }
    if (req.url === '/text-only/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }));
      return;
    }
    if (req.url === '/image-only/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'seedream-4.0' }] }));
      return;
    }
    if (req.url === '/embed-only/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'text-embedding-3-small' }] }));
      return;
    }
    if (req.url === '/large/v1/models') {
      const items = Array.from({ length: 1600 }, (_, i) => ({
        id: i === 0 ? 'gpt-image-2.6' : i === 1 ? 'gpt-4o' : 'extra-model-' + i
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: items }));
      return;
    }
    if (req.url.includes('/images/')) {
      for await (const _ of req) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
      return;
    }
    res.writeHead(404).end();
  }), t);

  const photoshop = {
    async photoshopStatus() {
      return {
        connected: true,
        version: '27.2.0',
        document: { id: 10, layerId: 2, historyId:1, name: '修图稿.psd', layerName: '背景', pid: 888, processStart: '20261123000000.000000+000', width: 512, height: 512 },
        hasSelection: true
      };
    },
    async capturePhotoshop({ directory }) {
      const inputPath = join(directory, 'crop.png');
      const maskPath = join(directory, 'mask.png');
      await writeFile(inputPath, png);
      await writeFile(maskPath, png);
      return {
        scope: 'selection',
        inputPath,
        maskPath,
        bounds: [0, 0, 2, 1],
        pid: 888,
        processStart: '20261123000000.000000+000',
        documentId: 10,
        layerId: 2
      };
    },
    async applyPhotoshop({ opacity }) {
      appliedOpacities.push(opacity);
      return { ok: true };
    }
  };

  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'panel-ui-review-fixes-'));
  const rawWorkbench = createWorkbench({ dataDirectory: directory, photoshop, protector, panel: { key: Buffer.alloc(32) } });
  const handler = rawWorkbench.listeners('request')[0];
  const proxyServer = createServer((req, res) => {
    if (req.method === 'PUT' && req.url === '/api/settings' && failNextSettingsPut) {
      failNextSettingsPut = false;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '模拟保存失败' }));
      return;
    }
    if (req.url === '/__test/release-slow-a') {
      releaseSlowSiteA();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (req.url === '/__test/release-slow-close') {
      releaseSlowClose();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (req.url === '/__test/fail-next-put') {
      failNextSettingsPut = true;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      return;
    }
    return handler(req, res);
  });
  const panelBase = await start(proxyServer, t);

  const driverScript = `
    window.addEventListener('load', async () => {
      const out = {};
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const el = id => document.getElementById(id);
      try {
        await sleep(80);
        el('username').value = 'ui-reviewer';
        el('password').value = 'reviewer-pass-123';
        el('register').click();
        for (let i = 0; i < 40 && el('studio').hidden; i++) await sleep(40);

        // Open settings -> provider editor opens automatically when empty
        el('settings-open').click();
        await sleep(40);

        // 1a. Typing key for site A then changing URL to site B clears the draft key immediately
        el('prov-url').value = '${upstream}/site-a';
        el('prov-url').dispatchEvent(new Event('change'));
        el('prov-key').value = 'sk-site-a-secret';
        el('prov-key').dispatchEvent(new Event('input'));
        el('prov-url').value = '${upstream}/site-b';
        el('prov-url').dispatchEvent(new Event('input'));
        out.keyAfterUrlChange = el('prov-key').value;

        // 1b. Slow connection test to A must NOT overwrite URL B or leak B's key after user edits URL to B
        el('prov-url').value = '${upstream}/slow-a';
        el('prov-url').dispatchEvent(new Event('change'));
        el('prov-key').value = 'sk-slow-a';
        el('prov-key').dispatchEvent(new Event('input'));
        el('prov-test-btn').click();
        await sleep(40);
        el('prov-url').value = '${upstream}/site-b/v1';
        el('prov-url').dispatchEvent(new Event('change'));
        el('prov-key').value = 'sk-site-b-only';
        el('prov-key').dispatchEvent(new Event('input'));
        await fetch('/__test/release-slow-a');
        await sleep(100);
        out.urlAfterStaleTest = el('prov-url').value;
        out.keyPreservedForB = el('prov-key').value;

        // 1c. Slow connection test cancelled by closing and reopening editor must also be ignored
        el('prov-url').value = '${upstream}/slow-close';
        el('prov-url').dispatchEvent(new Event('change'));
        el('prov-key').value = 'sk-slow-close';
        el('prov-key').dispatchEvent(new Event('input'));
        el('prov-test-btn').click();
        await sleep(30);
        el('provider-form-cancel').click();
        el('provider-add-open').click();
        el('prov-url').value = '${upstream}/fresh-site/v1';
        el('prov-url').dispatchEvent(new Event('change'));
        await fetch('/__test/release-slow-close');
        await sleep(80);
        out.urlAfterReopenStale = el('prov-url').value;
        out.quickAssignHiddenAfterReopen = el('prov-quick-assign').hidden;

        // 5. Single-purpose catalogs only pre-select matching role
        for (const [kindName, endpoint] of [['textOnly', '/text-only'], ['imageOnly', '/image-only'], ['embedOnly', '/embed-only']]) {
          closeProviderEditor();
          openProviderEditor(null, false);
          el('prov-url').value = '${upstream}' + endpoint;
          el('prov-url').dispatchEvent(new Event('change'));
          el('prov-key').value = 'sk-test-' + kindName;
          el('prov-key').dispatchEvent(new Event('input'));
          el('prov-test-btn').click();
          for (let i = 0; i < 30 && !el('prov-test-status').textContent.includes('连接成功'); i++) await sleep(30);
          out[kindName] = {
            imagePreselected: el('prov-assign-image').value,
            visionPreselected: el('prov-assign-vision').value
          };
        }

        // 3. Large 1,600-model catalog saves cleanly through the real form without HTTP 413
        closeProviderEditor();
        openProviderEditor(null, false);
        el('prov-name').value = '千模大目录';
        el('prov-url').value = '${upstream}/large';
        el('prov-url').dispatchEvent(new Event('change'));
        el('prov-key').value = 'sk-large-key';
        el('prov-key').dispatchEvent(new Event('input'));
        el('prov-test-btn').click();
        for (let i = 0; i < 40 && !el('prov-test-status').textContent.includes('1600'); i++) await sleep(30);
        el('prov-save-btn').click();
        for (let i = 0; i < 40 && !el('provider-form').hidden; i++) await sleep(40);
        out.largeCatalogSaved = el('provider-form').hidden && configured && textConfigured;

        // 7. Failed quick model switch rolls back select display to actual saved model
        el('account-close').click();
        await sleep(40);
        const quickImg = el('quick-image-select');
        const originalQuickVal = quickImg.value;
        const altOption = [...quickImg.querySelectorAll('option')].find(o => o.value.includes('\\t') && o.value !== originalQuickVal);
        await fetch('/__test/fail-next-put');
        quickImg.value = altOption.value;
        quickImg.dispatchEvent(new Event('change'));
        for (let i = 0; i < 40 && busy; i++) await sleep(30);
        await sleep(60);
        out.quickSelectAfterFailure = quickImg.value === originalQuickVal;

        // 8. Compose quick-apply uses fresh 100% opacity even if previous retouch used 25%
        el('mode').value = 'retouch';
        el('mode').dispatchEvent(new Event('change'));
        el('prompt').value = '第一次局部重绘';
        el('prompt').dispatchEvent(new Event('input', { bubbles: true }));
        el('generate').click();
        for (let i = 0; i < 60 && (!jobs.length || jobs[0].status !== 'ready'); i++) await sleep(40);
        el('tab-results').click();
        await sleep(40);
        el('apply-opacity').value = '25';
        el('apply-opacity').dispatchEvent(new Event('input'));
        el('apply').click();
        for (let i = 0; i < 40 && busy; i++) await sleep(30);

        el('tab-compose').click();
        await sleep(40);
        el('prompt').value = '第二次全新选区重绘';
        el('prompt').dispatchEvent(new Event('input', { bubbles: true }));
        el('generate').click();
        for (let i = 0; i < 60 && (jobs.length < 2 || jobs[0].status !== 'ready'); i++) await sleep(40);
        await sleep(40);
        el('compose-live-apply').click();
        for (let i = 0; i < 40 && busy; i++) await sleep(30);
        el('settings-open').click();
        document.querySelector('[data-settings-tab="feedback"]').click();
        const description = '合成测试，保存图片后出现提示。';
        el('feedback-text').value = description;
        let copied;
        Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
          writeText:async text => { copied = text; }
        }});
        await el('feedback-copy').onclick();
        out.copiedFeedback = copied;
        navigator.clipboard.writeText = async () => { throw Error('fixture clipboard unavailable'); };
        await el('feedback-copy').onclick();
        const field = el('feedback-share-text');
        out.feedbackFallback = !field.hidden && field === document.activeElement &&
          field.value === copied && field.selectionStart === 0 && field.selectionEnd === copied.length;
        out.done = true;
      } catch (err) {
        out.error = err.message;
      }
      document.body.dataset.uiReviewResult = encodeURIComponent(JSON.stringify(out));
    });
  `;

  // Inject test driver into /panel HTML response
  const origListeners = proxyServer.listeners('request')[0];
  proxyServer.removeAllListeners('request');
  proxyServer.on('request', async (req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/panel?')) {
      const uiHtml = await readFile(new URL('../ui/panel.html', import.meta.url), 'utf8');
      const patched = uiHtml
        .replace("default-src 'self'", '')
        .replace('</body>', '<script src="/__driver.js"></script></body>');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(patched);
      return;
    }
    if (req.method === 'GET' && req.url === '/__driver.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.end(driverScript);
      return;
    }
    return origListeners(req, res);
  });

  const profile = await mkdtemp(join(work, 'panel-ui-review-browser-'));
  const debugPort = 9400 + Math.floor(Math.random() * 400);
  const proc = spawn(browser, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-address=127.0.0.1', '--remote-allow-origins=*',
    '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let browserLog = '';
  proc.stderr.on('data', chunk => { browserLog = (browserLog + chunk).slice(-1500); });
  t.after(async () => {
    proc.kill();
    await new Promise((r) => setTimeout(r, 200));
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {});
  });

  let pageTarget;
  for (let i = 0; i < 100 && !pageTarget; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const list = await (await fetch('http://127.0.0.1:' + debugPort + '/json')).json();
      pageTarget = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
      if (!pageTarget) {
        const created = await fetch('http://127.0.0.1:' + debugPort + '/json/new?about:blank', { method: 'PUT' });
        if (created.ok) pageTarget = await created.json();
      }
    } catch {}
  }
  assert.ok(pageTarget && pageTarget.webSocketDebuggerUrl, 'Headless browser debug target did not start' +
    (browserLog ? ': ' + browserLog.trim() : ''));
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await once(ws, 'open');
  t.after(() => ws.close());
  let seq = 0;
  const pendingCdp = new Map();
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pendingCdp.has(msg.id)) {
      pendingCdp.get(msg.id)(msg);
      pendingCdp.delete(msg.id);
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq;
    pendingCdp.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url: panelBase + '/panel?host=27#cep=' + panelHeaders['x-pswb-cep-proof'] });

  let rawOutcome = '';
  for (let i = 0; i < 120 && !rawOutcome; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const evalRes = await cdp('Runtime.evaluate', {
      expression: 'document.body && document.body.dataset.uiReviewResult || ""',
      returnByValue: true
    });
    rawOutcome = evalRes.result?.result?.value || '';
  }
  assert.ok(rawOutcome, 'Browser did not finish UI review assertions');
  const outcome = JSON.parse(decodeURIComponent(rawOutcome));
  assert.equal(outcome.error, undefined, outcome.error);
  assert.equal(outcome.done, true);
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(outcome.copiedFeedback, ['自研图像工作台内测反馈', '插件版本 ' + metadata.panelVersion,
    'Photoshop 27.x', '问题描述', '合成测试，保存图片后出现提示。'].join('\n'));
  assert.equal(outcome.feedbackFallback, true);
  assert.equal(outcome.keyAfterUrlChange, '', 'Changing URL must clear typed key');
  assert.equal(outcome.urlAfterStaleTest, upstream + '/site-b/v1', 'Stale test response must not overwrite new URL');
  assert.equal(outcome.keyPreservedForB, 'sk-site-b-only');
  assert.equal(outcome.urlAfterReopenStale, upstream + '/fresh-site/v1', 'Closing and reopening editor must discard in-flight response');
  assert.equal(outcome.quickAssignHiddenAfterReopen, true);
  assert(!receivedModelsAuth.some(([u, a]) => u.includes('site-b') && a === 'Bearer sk-site-a-secret'));
  assert.deepEqual(outcome.textOnly, { imagePreselected: '', visionPreselected: 'deepseek-chat' });
  assert.deepEqual(outcome.imageOnly, { imagePreselected: 'seedream-4.0', visionPreselected: '' });
  assert.deepEqual(outcome.embedOnly, { imagePreselected: '', visionPreselected: '' });
  assert.equal(outcome.largeCatalogSaved, true, '1,600-model catalog should save without 413');
  assert.equal(outcome.quickSelectAfterFailure, true, 'Failed quick switch must revert select UI');
  assert.deepEqual(appliedOpacities, [25, 100], 'Second retouch quick-applied from Compose must reset opacity to 100%');
});

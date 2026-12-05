import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { createWorkbench } from '../server.mjs';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { makePromptWorkbook } from './fixtures/prompt-xlsx.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=';
const webp = 'UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoCAAIAAUAmJaACdLoAA5gA/vNpl9ahGHM5v/voB/3oB/3oB/XwAA==';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

async function workbench(t) {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const dataDirectory = await mkdtemp(join(work, 'prompt-workflow-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const origin = await listen(t, createWorkbench({
    dataDirectory, panel: { key: Buffer.alloc(32) }, photoshop: {},
    protector: async (_operation, value) => value
  }));
  async function register(username) {
    let cookie;
    const api = async (path, { method = 'GET', body, status = 200 } = {}) => {
      const response = await fetch(origin + path, {
        method, headers: {
          ...panelHeaders, origin,
          ...(cookie && { cookie }),
          ...(body && { 'Content-Type': 'application/json' })
        },
        ...(body && { body: JSON.stringify(body) })
      });
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    };
    await api('/api/account/register', { method: 'POST', body: { username, password: 'prompt-fixture-password' } });
    return api;
  }
  return { register, dataDirectory };
}

test('single and series prompt revisions send the edited draft and both labeled images in order', async t => {
  const requests = [];
  const vision = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(payload);
    const content = payload.response_format
      ? JSON.stringify({ common: '银色五金', pages: ['封面使用侧逆光', '五金近摄使用侧逆光'] })
      : '银色五金，使用侧逆光。';
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }));
  }));
  const { register } = await workbench(t);
  const api = await register('prompt-user');
  await api('/api/settings', { method: 'PUT', body: { vision: { baseUrl: vision + '/v1', model: 'vision-fixture', key: 'fixture-key' } } });
  async function completed(body) {
    const { job } = await api('/api/jobs', { method: 'POST', body, status: 202 });
    for (let i = 0; i < 50; i++) {
      const current = (await api('/api/jobs')).jobs.find(item => item.id === job.id);
      if (current.status === 'ready') return current;
      assert.ok(['running', 'queued'].includes(current.status), JSON.stringify(current));
      await delay(20);
    }
    assert.fail('Timed out waiting for prompt job');
  }
  const body = {
    action: 'prompt', requestId: randomUUID(), prompt: '银色五金，保留提手。', promptRevision: '只改成侧逆光',
    files: [{ name: '商品.png', data: png, role: 'product' }, { name: '灯光.webp', data: webp, role: 'lighting' }]
  };
  const single = await completed(body);
  assert.equal(single.text, '银色五金，使用侧逆光。');
  assert.equal((await completed(body)).id, single.id);
  await api('/api/jobs', { method: 'POST', status: 409, body: { ...body, files: [
    { ...body.files[0], role: 'style' }, body.files[1]
  ] } });
  await api('/api/jobs', { method: 'POST', status: 400, body: { ...body, requestId: randomUUID(), files: [
    { ...body.files[0], role: 'constructor' }
  ] } });
  const series = await completed({ ...body, requestId: randomUUID(), promptMode: 'series', prompts: ['封面', '五金近摄'] });
  assert.deepEqual(series.seriesPrompt, { common: '银色五金', pages: ['封面使用侧逆光', '五金近摄使用侧逆光'] });
  assert.equal(requests.length, 2);
  for (const { messages } of requests) {
    assert.match(messages[0].content, /只修改本轮要求明确涉及/);
    const parts = messages[1].content;
    assert.match(parts[0].text, /银色五金，保留提手。/);
    assert.match(parts[0].text, /本轮续改要求\n只改成侧逆光/);
    assert.match(parts[1].text, /参考图 1.*商品或人物主体/);
    assert.equal(parts[2].image_url.url, 'data:image/png;base64,' + png);
    assert.match(parts[3].text, /参考图 2.*光线和色彩/);
    assert.equal(parts[4].image_url.url, 'data:image/webp;base64,' + webp);
  }
  assert.match(requests[1].messages[1].content[0].text, /1\. 封面\n2\. 五金近摄/);
});

test('template preview and import preserve legacy favorites and CSV punctuation, groups and whitespace', async t => {
  const { register, dataDirectory } = await workbench(t);
  const api = await register('template-user'), other = await register('other-user');
  const base = '/api/account/prompts', folder = join(dataDirectory, 'exported');
  const post = (suffix, body, status = 200) => api(base + suffix, { method: 'POST', body, status });
  const legacy = (await post('', { text: '以前收藏的名称, 继续使用' })).prompts[0];
  assert.deepEqual(Object.keys(legacy), ['id', 'text']);
  await api('/api/account/panel', { method: 'PUT', body: { folder } });
  const existing = (await post('', { title: '五金,「近摄」', group: '组 A', text: '原文' })).prompts[0];
  const changed = '雪地"冷光"，包面\r\n行二';
  const formula = '=按轮廓展示';
  const csv = '\ufeff名称,分组,提示词\r\n"五金,「近摄」",组 A,"雪地""冷光""，包面\r\n行二"\r\n' +
    '"五金,「近摄」",组 B,"' + formula + '"\r\n"五金,「近摄」",组 B,不同正文\r\n';
  let preview = await post('/preview', { csv });
  assert.deepEqual(preview.counts, { add: 1, same: 0, conflict: 1, duplicate: 0, fileConflict: 1 });
  assert.deepEqual((await api(base)).prompts.find(item => item.id === existing.id), existing);
  const saved = await post('/import', { csv, token: preview.token, conflicts: 'skip' });
  assert.deepEqual(saved.imported, { added: 1, replaced: 0 });
  assert.equal(saved.prompts.find(item => item.group === '组 B').text, formula);
  const stale = await post('/preview', { csv });
  await post('', { title: '中途编辑', group: '另一组', text: '并发保存' });
  await post('/import', { csv, token: stale.token, conflicts: 'replace' }, 409);
  preview = await post('/preview', { csv });
  const replaced = await post('/import', { csv, token: preview.token, conflicts: 'replace' });
  assert.deepEqual(replaced.imported, { added: 0, replaced: 1 });
  assert.equal(replaced.prompts.find(item => item.id === existing.id).text, changed);
  assert.deepEqual(replaced.prompts.find(item => item.id === legacy.id), legacy);
  await post('/preview', { csv: '名称,分组,提示词\n"没闭合' }, 400);
  const exportResult = await post('/export', {});
  assert.equal(exportResult.count, 4);
  const exportedCsv = await readFile(exportResult.path, 'utf8');
  assert.match(exportedCsv, /^\ufeff名称,分组,提示词,工作台格式\r\n/);
  assert.ok(exportedCsv.includes('"\'' + formula + '"'));
  const second = await other(base + '/preview', { method: 'POST', body: { csv: exportedCsv } });
  assert.equal(second.counts.add, 4);
  const imported = await other(base + '/import', { method: 'POST', body: { csv: exportedCsv, token: second.token, conflicts: 'skip' } });
  assert.deepEqual(imported.prompts.map(({ id, ...rest }) => rest), replaced.prompts.map(({ id, ...rest }) => rest));
  const groupOnly = await post('/export', { group: '组 B' });
  assert.equal(groupOnly.count, 1);
  assert.notEqual(groupOnly.path, exportResult.path);
  assert.equal((await api(base)).templates.length, 4);
});

test('XLSX imports the first worksheet by header names and reports formulas and errors by cell', async t => {
  const { register } = await workbench(t);
  const api = await register('xlsx-user'), base = '/api/account/prompts';
  const post = (suffix, body, status = 200) => api(base + suffix, { method: 'POST', body, status });
  const xlsx = makePromptWorkbook().toString('base64');
  const plan = await post('/preview', { xlsx });
  assert.equal(plan.kind, 'XLSX');
  assert.equal(plan.counts.add, 1);
  const entry = { title: '五金近摄', group: '箱包 & 细节', text: '银色,"五金"\r\n侧光' };
  assert.deepEqual(plan.rows, [{ row: 4, item: entry, status: 'add' }]);
  assert.deepEqual((await api(base)).prompts, []);
  const imported = await post('/import', { xlsx, token: plan.token, conflicts: 'skip' });
  const { id, ...values } = imported.prompts[0];
  assert.deepEqual(values, entry);
  for (const [cell, error] of [
    ['<c r="G4"><f t="shared" si="0"/><v>2</v></c>', /G4.*公式/],
    ['<c r="G4" t="e"><v>#VALUE!</v></c>', /G4.*#VALUE!/],
    ['<c r="G4" t="s"><v>88</v></c>', /G4.*共享文本/]
  ]) {
    assert.match((await post('/preview', { xlsx: makePromptWorkbook(cell).toString('base64') }, 400)).error, error);
  }
  assert.match((await post('/preview', { xlsx: 'UEsDBA==' }, 400)).error, /无法读取/);
  assert.deepEqual((await api(base)).prompts, [{ id, ...entry }]);
});

const browser = process.env.PSWB_TEST_BROWSER || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find(existsSync);

test('Chromium panel exposes edited-draft revision, reference roles, grouped favorites and CSV confirmation', {
  skip: browser ? false : 'Set PSWB_TEST_BROWSER to a Chromium executable.'
}, async t => {
  const routes = new Map();
  const html = await readFile(new URL('../ui/panel.html', import.meta.url), 'utf8');
  routes.set('/panel', ['text/html', html.replace('<head>', '<head><script src="/fixture.js"></script>')]);
  const assets = ['panel.js', 'panel-agent.js', 'panel-ime.js', 'panel.css'];
  await Promise.all(assets.map(async name => {
    routes.set('/' + name, [name.endsWith('.css') ? 'text/css' : 'text/javascript', await readFile(new URL('../ui/' + name, import.meta.url))]);
  }));
  routes.set('/fixture.js', ['text/javascript', await readFile(new URL('fixtures/prompt-panel.js', import.meta.url))]);
  const origin = await listen(t, createServer((req, res) => {
    const resource = routes.get(new URL(req.url, 'http://localhost').pathname);
    if (!resource) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': resource[0] + '; charset=utf-8' }).end(resource[1]);
  }));
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const profile = await mkdtemp(join(work, 'prompt-panel-browser-'));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }));
  const { stdout } = await promisify(execFile)(browser, [
    '--headless', '--disable-gpu', '--no-sandbox', '--disable-background-networking', '--no-first-run',
    '--no-default-browser-check', '--user-data-dir=' + profile, '--dump-dom', '--virtual-time-budget=10000',
    origin + '/panel?host=27'
  ], { timeout: 45000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
  const marker = /data-prompt-workflow="([^"]+)"/.exec(stdout);
  assert.ok(marker, 'Chromium fixture did not finish');
  const result = JSON.parse(decodeURIComponent(marker[1]));
  assert.equal(result.error, undefined, result.error);
  assert.deepEqual(result.requests[0], {
    action: 'prompt', prompt: '银色五金，保留提手。', promptRevision: '只改成侧逆光',
    files: [{ name: '外观.png', role: 'product' }, { name: '光线.png', role: 'lighting' }]
  });
  assert.equal(result.adopted, '银色五金，侧逆光，保留提手。');
  assert.deepEqual(result.requests[1], {
    action: 'prompt', promptMode: 'series', prompt: '银色五金', prompts: ['封面', '五金近摄'],
    promptRevision: '补充侧逆光', files: [{ name: '外观.png', role: 'general' }, { name: '光线.png', role: 'general' }]
  });
  assert.deepEqual(result.seriesDraft, ['银色五金', '封面侧逆光\n五金近摄侧逆光']);
  assert.deepEqual(result.groupCards, ['五金精修']);
  assert.match(result.preview, /新增 1 条/);
  assert.match(result.preview, /与收藏冲突 1 条/);
  assert.deepEqual(result.importChoices, ['replace']);
  assert.deepEqual(result.exportChoices, [{ group: '我的组' }]);
  assert.equal(result.exportPath, 'D:\\test\\提示词.csv');
  assert.equal(Buffer.from(result.xlsxUpload, 'base64').toString(), 'xlsx bytes');
  assert.equal(result.xlsxPreview, 'XLSX 导入预览');
});

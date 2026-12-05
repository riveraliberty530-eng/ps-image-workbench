import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectLayerLayout } from '../lib/document-preflight.mjs';
import { validateAgentStep } from '../lib/ps-agent-tools.mjs';
import { createWorkbench } from '../server.mjs';

test('renaming counts as a layer edit while a bare target or adjustment label does not', () => {
  for (const args of [{name:'主体'}, {layerId:7, name:'主体'}]) {
    assert.deepEqual(validateAgentStep({name:'set_layer', arguments:args}).arguments, args);
  }
  for (const [name, args] of [['set_layer', {}], ['set_layer', {layerId:7}],
    ['set_layer', {name:' '}], ['adjust_levels', {layerId:7, name:'色阶', clipToLayer:true}]]) {
    assert.throws(() => validateAgentStep({name, arguments:args}), {status:400});
  }
});

test('each visible overlap is measured inside the canvas, including partially clipped text', () => {
  const doc = {width:500, height:500};
  const text = (id, bounds) => ({id, kind:'text', name:'文字' + id, text:'排版', bounds});
  const layers = [text(1,[-50,0,400,40]), text(2,[0,0,80,40]), text(3,[200,0,300,40]),
    text(4,[-100,0,3,40]), {...text(5,[0,0,400,40]), visible:false}];
  const result = inspectLayerLayout(doc, layers);
  assert.deepEqual(result.findings.filter(f => f.code === 'text-clipped').map(f => f.layerId), [1,4]);
  assert.deepEqual(result.findings.filter(f => f.code === 'text-overlap').map(f => [f.relatedLayerId,f.layerId]), [[1,2],[1,3]]);
  const dense = inspectLayerLayout(doc, Array.from({length:150}, (_, i) => text(i,[0,0,100,100])));
  assert.equal(dense.findings.length + dense.omittedOverlaps, 150*149/2);
  assert.match(dense.summary, /11175 对/);
});

// Runs in a full browser on the actual panel. The loopback controls change only
// the fixture Photoshop document and release in-flight status replies.
async function exerciseSizes() {
  const el = id => document.getElementById(id);
  const fixture = async command => (await fetch('/fixture/' + command)).json();
  const fetchFromService = window.fetch.bind(window);
  let handledStatusReplies = 0;
  window.fetch = async (url, init) => {
    const response = await fetchFromService(url, init);
    if (url === '/api/photoshop/check') {
      const json = response.json.bind(response);
      response.json = async () => {
        const data = await json();
        // The panel's await chain finishes before the next task runs.
        setTimeout(() => { handledStatusReplies++; }, 0);
        return data;
      };
    }
    return response;
  };
  const wait = async predicate => {
    const deadline = performance.now() + 20000;
    while (performance.now() < deadline) {
      if (await predicate()) return;
      if (!el('notice').hidden && el('notice').classList.contains('error')) {
        throw Error('Panel error while waiting for ' + predicate + ': ' + el('notice-text').textContent);
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw Error('Timed out: ' + predicate + '; service=' + el('service').textContent +
      '; authVisible=' + !el('auth').hidden + '; registerEnabled=' + !el('register').disabled +
      '; studioVisible=' + !el('studio').hidden + '; dimensions=' + el('parameter-summary').textContent);
  };
  async function configure(path, method, body) {
    const res = await fetch('/api/' + path, {method, headers:{'Content-Type':'application/json','x-pswb-host':'27',
      'x-pswb-cep-proof':sessionStorage.getItem('pswb-cep-proof')},
      body:JSON.stringify(body)});
    if (!res.ok) throw Error(path + ': ' + await res.text());
  }
  await wait(() => !el('auth').hidden && !el('register').disabled);
  el('username').value = 'ratio-fixture';
  el('password').value = 'isolated-fixture-password';
  el('register').click();
  await wait(() => !el('studio').hidden && !el('read').disabled);
  await configure('providers/save', 'POST', {name:'验收模型', baseUrl:'https://fixture.invalid/v1',
    key:'fixture-only-key', assignImageModel:'fixture-image'});
  el('reconnect').click();
  await wait(() => !el('read').disabled && el('config-shortcut').hidden);
  el('mode-grid').querySelector('[data-mode="generate"]').click();
  el('prompt').value = '复核输出画幅';
  el('prompt').dispatchEvent(new Event('input', {bubbles:true}));
  el('image-parameters').open = true;
  const size = value => el('size').querySelector('[data-value="' + value + '"]').click();
  const ratio = value => { el('ratio').value = value; el('ratio').dispatchEvent(new Event('change', {bubbles:true})); };
  const summary = () => el('parameter-summary').textContent;
  const selected = () => [el('ratio').value, summary()];
  const result = {};
  await wait(() => handledStatusReplies >= 1); // The opened panel reads its first document identity.
  const beforeSizes = handledStatusReplies;
  size(1);
  await wait(() => summary().includes('720 × 1280'));
  result.coldPortrait = selected();
  await fixture('landscape');
  size(2);
  await wait(() => summary().includes('2560 × 1440'));
  result.switchedLandscape = selected();
  await fixture('hold');
  size(4);
  await wait(async () => (await fixture('state')).held);
  result.submissionDisabled = el('generate').disabled;
  ratio('4:3');
  await fixture('release');
  await wait(() => handledStatusReplies === beforeSizes + 3);
  result.manualDuringCheck = selected();
  const before = (await fixture('state')).checks;
  size(2);
  result.manualScale = selected();
  result.manualReads = (await fixture('state')).checks - before;
  ratio('auto');
  await fixture('hold');
  size(1);
  await wait(async () => (await fixture('state')).held);
  await fixture('portrait');
  size(4);
  await wait(() => summary().includes('2880 × 5120'));
  await fixture('release');
  await wait(() => handledStatusReplies === beforeSizes + 5);
  result.lateReply = selected();
  await fixture('landscape');
  el('generate').click();
  await wait(async () => (await fixture('state')).sizes.length > 0);
  result.submitted = (await fixture('state')).sizes;
  return result;
}

const browser = process.env.PSWB_TEST_BROWSER || ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium','/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync);

test('Chromium panel resolves live document sizes and rejects late status replies', {
  skip:browser ? false : 'Set PSWB_TEST_BROWSER to a Chromium executable.'
}, async t => {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, {recursive:true});
  const dir = await mkdtemp(join(work, 'panel-ratio-'));
  const browserResult = Promise.withResolvers();
  const panelHtml = await readFile(new URL('../ui/panel.html', import.meta.url), 'utf8');
  let portrait = true, hold = false, release = null, checks = 0;
  const sizes = [];
  const server = createWorkbench({dataDirectory:dir, panel:{key:Buffer.alloc(32)},
    protector:async (_, value) => value, adapters:{async generateImage(_, request) {
      sizes.push(request.size);
      throw Error('Local fixture ends at the provider boundary.');
    }}, photoshop:{async photoshopStatus() {
      const document = portrait ? {id:1, width:900, height:1600} : {id:2, width:1600, height:900};
      checks++;
      if (hold) { hold = false; await new Promise(resolve => {release = resolve;}); }
      return {connected:true, version:'27.2', document:{...document, layerId:1, pid:42, name:'尺寸样稿'}};
    }}});
  const [handler] = server.listeners('request');
  server.removeListener('request', handler);
  server.on('request', async (req, res) => {
    if (!req.url.startsWith('/fixture/')) return handler(req, res);
    const command = req.url.slice('/fixture/'.length);
    if (command === 'panel?host=27') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(panelHtml.replace('</head>', '<script defer src="/fixture/driver.js"></script></head>'));
      return;
    }
    if (command === 'driver.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.end('(' + exerciseSizes.toString() + ')().then(result => ({result}), error => ({error:String(error.stack || error)}))' +
        ".then(report => fetch('/fixture/report', {method:'POST', body:JSON.stringify(report)}));");
      return;
    }
    if (command === 'report' && req.method === 'POST') {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const report = JSON.parse(Buffer.concat(chunks).toString());
        if (report.error) throw Error(report.error);
        browserResult.resolve(report.result);
      } catch (error) { browserResult.reject(error); }
      res.end();
      return;
    }
    if (command === 'hold') hold = true;
    if (command === 'release' && release) { release(); release = null; }
    if (command === 'portrait' || command === 'landscape') portrait = command === 'portrait';
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({checks, held:Boolean(release), sizes}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(browser, ['--headless=new','--disable-gpu','--no-sandbox','--disable-background-networking',
    '--no-first-run','--no-default-browser-check','--user-data-dir=' + join(dir,'browser'),
    'http://127.0.0.1:' + server.address().port + '/fixture/panel?host=27#cep=' + panelHeaders['x-pswb-cep-proof']], {windowsHide:true,stdio:'ignore'});
  child.once('error', browserResult.reject);
  const childExit = once(child, 'exit').then(([code]) => {
    browserResult.reject(Error('Browser exited before reporting results. Exit code: ' + code));
  }, browserResult.reject);
  const timer = setTimeout(() => browserResult.reject(Error('Browser never reported: status checks=' + checks +
    ', pending status reply=' + Boolean(release) + ', provider submissions=' + sizes.length)), 60000);
  t.after(async () => {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await childExit;
    if (release) release();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, {recursive:true, force:true, maxRetries:6, retryDelay:200});
  });
  const result = await browserResult.promise;
  t.diagnostic(JSON.stringify(result));
  assert.deepEqual(result, {
    coldPortrait:['9:16','1 张 · 720 × 1280'], switchedLandscape:['16:9','1 张 · 2560 × 1440'],
    submissionDisabled:true, manualDuringCheck:['4:3','1 张 · 4608 × 3456'],
    manualScale:['4:3','1 张 · 2304 × 1728'], manualReads:0,
    lateReply:['9:16','1 张 · 2880 × 5120'], submitted:['5120x2880']
  });
});

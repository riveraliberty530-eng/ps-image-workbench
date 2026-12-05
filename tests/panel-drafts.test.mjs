import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const browser = process.env.PSWB_TEST_BROWSER || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find(existsSync);

test('panel draft editing, native dialog results and submit-time snapshots in Chromium', {
  skip: browser ? false : 'Set PSWB_TEST_BROWSER to a Chromium executable.'
}, async t => {
  const ui = process.env.PSWB_TEST_PANEL_UI
    ? pathToFileURL(resolve(process.env.PSWB_TEST_PANEL_UI) + '/')
    : new URL('../ui/', import.meta.url);
  const pages = new Map();
  const html = await readFile(new URL('panel.html', ui), 'utf8');
  pages.set('/panel', ['text/html', html.replace('<head>', '<head><script src="/fixture.js"></script>')]);
  for (const name of ['panel.js', 'panel-agent.js', 'panel-ime.js', 'panel.css'].filter(name => html.includes('"/' + name + '"'))) {
    pages.set('/' + name, [name.endsWith('.css') ? 'text/css' : 'text/javascript', await readFile(new URL(name, ui))]);
  }
  pages.set('/fixture.js', ['text/javascript', await readFile(new URL('fixtures/panel-drafts.js', import.meta.url))]);
  const server = createServer((req, res) => {
    const page = pages.get(new URL(req.url, 'http://localhost').pathname);
    if (!page) return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type': page[0] + '; charset=utf-8'}).end(page[1]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, {recursive:true});
  const profile = await mkdtemp(join(work, 'panel-draft-browser-'));
  t.after(() => rm(profile, {recursive:true, force:true, maxRetries:4, retryDelay:150}));
  const {stdout} = await promisify(execFile)(browser, [
    '--headless', '--disable-gpu', '--no-sandbox', '--disable-background-networking', '--no-first-run',
    '--no-default-browser-check', '--user-data-dir=' + profile, '--dump-dom', '--virtual-time-budget=10000',
    'http://127.0.0.1:' + server.address().port + '/panel?host=27'
  ], {timeout:45000, maxBuffer:2 * 1024 * 1024, windowsHide:true});
  const marker = /data-draft-result="([^"]+)"/.exec(stdout);
  assert.ok(marker, 'The browser did not complete the panel interactions.');
  const result = JSON.parse(decodeURIComponent(marker[1]));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.whileLoading, '加载期间的草稿');
  assert.deepEqual(result.agentDrafts, ['保留这条指令', '原生确认的指令']);
  assert.equal(result.composeDraft, '原生确认的提示词');
  assert.deepEqual(result.dialogInputs, ['保留这条指令', '保留这条指令', '加载期间的草稿']);
  assert.deepEqual(result.jobRequests, [{action:'series', prompt:'共用风格', prompts:['第一张正面', '第二张背面', '第三张包装']}]);
  assert.deepEqual(result.seriesPayload,{files:['共用皮料.png','正面.png'],pageReferences:[[0,1],[0],[]],layout:'new'});
  assert.equal(result.seriesPreview,'套图 3.png');
  assert.deepEqual(result.seriesRetry,{index:1,hasRequestId:true,acceptUncertain:false});
  assert.equal(result.unsentPrompt, '下一组风格');
  assert.equal(result.unsentPages, '第三张细节\n第四张结构');
  assert.deepEqual(result.unexpectedRequests, []);
  await t.test('CEP leaves native text entry, candidate selection and conversion keys to the focused editor', () => {
    assert.deepEqual(result.capturedTextKeys, [], 'Unmodified text or IME keys registered with CEP');
    assert.equal(result.releasedKeys, true);
  });
  await t.test('simulated composition protects the draft until a separate explicit Agent shortcut', () => {
    const committed = '构图草稿改色\n继续';
    assert.deepEqual(result.agentRequests, [{phase:'explicit shortcut', prompt:committed}]);
    assert.equal(result.candidateEnterAllowed, true);
    assert.equal(result.plainEnterAllowed, true);
    assert.equal(result.agentAfterTabSwitch, committed);
  });
  await t.test('a selected Chinese candidate replaces exactly the original range once, including a stranded preedit', () => {
    const committed = {value:'你好👝你好结尾', committedEdits:1};
    for (const scenario of ['missing commit', 'preedit remains', 'browser wrote before end', 'browser wrote after end',
      'final input without mutation']) {
      assert.deepEqual(result.commits[scenario], committed, scenario);
    }
    for (const scenario of ['late native commit', 'late noncancelable commit']) {
      assert.equal(result.commits[scenario].value, committed.value, scenario);
    }
    assert.equal(result.commits['another composition with same candidate'].value, '你好👝你好你好结尾');
    assert.deepEqual(result.commits['candidate window'], {...committed, bodyStillFocused:true});
  });
  await t.test('candidate recovery respects cancellation, subsequent editing and a different input target', () => {
    assert.deepEqual(result.commits.cancel, {value:'你好👝旧词结尾', committedEdits:0});
    assert.deepEqual(result.commits['new edit'], {value:'用户自己换上的草稿', committedEdits:0});
    assert.deepEqual(result.commits['focus moved'], {value:'你好👝旧词结尾', committedEdits:0});
  });
});

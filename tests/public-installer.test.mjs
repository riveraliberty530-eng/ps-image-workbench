import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'packaging', 'prototype', 'image-panel.iss');
const compiler = path.join(root, 'work', 'compiler-source', '{app}', 'ISCC.exe');

async function scratch(t) {
  const base = path.join(root, 'work');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(path.join(base, 'installer-channel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('public installer detects the enabled top-level platform URL without changing account settings', { skip: process.platform !== 'win32' }, async t => {
  const source = await readFile(script, 'utf8');
  const probe = /PlatformProbe =([\s\S]*?);\s*function InitializeSetup/i.exec(source)[1];
  const command = [...probe.matchAll(/'((?:''|[^'])*)'/g)].map(match => match[1].replaceAll("''", "'")).join('');
  assert.match(source, /if not FileExists\(AddBackslash\(Directory\) \+ 'distribution\.json'\) then Exit;/);
  const directory = await scratch(t);
  const config = path.join(directory, 'distribution.json');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  for (const [data, expected] of [
    ['\ufeff{\n "platformUrl": "https://platform.invalid/", "accountUrl":"https://accounts.invalid"\n}', 42],
    ['{"platform\\u0055rl":"https://platform.invalid"}', 42],
    ['{"accountUrl":"https://accounts.invalid","platformUrl":""}', 0],
    ['{"platformUrl":"  "}', 0], ['{"platformUrl":null}', 0], ['{}', 0],
    ['{"nested":{"platformUrl":"test"},"info":"platformUrl"}', 0],
    ['{"PlatformUrl":"https://example.invalid"}', 0], ['{invalid json', 2]
  ]) {
    await writeFile(config, data);
    const status = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
      { cwd: directory, windowsHide: true }).then(() => 0, error => error.code);
    assert.equal(status, expected, data);
    assert.equal(await readFile(config, 'utf8'), data);
  }
});

test('Inno emits the pre-install check only for a package without the platform runtime', { skip: !existsSync(compiler) }, async t => {
  const directory = await scratch(t);
  const proto = path.join(directory, 'prototype');
  const signed = path.join(directory, 'signed');
  const service = path.join(directory, 'service');
  for (const dir of [proto, signed, path.join(service, 'runtime', 'lib')]) await mkdir(dir, { recursive: true });
  await copyFile(path.join(root, 'packaging', 'zh-CN.isl'), path.join(directory, 'zh-CN.isl'));
  const instructions = '安装与测试说明.txt';
  await copyFile(path.join(path.dirname(script), instructions), path.join(proto, instructions));
  await writeFile(path.join(signed, 'sample.txt'), 'fixture');
  await writeFile(path.join(service, 'runtime', 'panel-server.mjs'), '// fixture');
  const preprocessed = path.join(directory, 'compiled-source.iss');
  const fixture = path.join(proto, 'candidate.iss');
  await writeFile(fixture, (await readFile(script, 'utf8')) + '\n#expr SaveToFile("' + preprocessed + '")\n', 'utf8');
  for (const platform of [false, true]) {
    if (platform) await writeFile(path.join(service, 'runtime', 'lib', 'platform-panel.mjs'), '// fixture');
    await run(compiler, ['/O-', '/Q', '/DPanelVersion=0.0.1', '/DSignedExtension=' + signed, '/DSignedPs27Extension=' + signed, '/DServiceDirectory=' + service, fixture], { windowsHide: true });
    assert.equal((await readFile(preprocessed, 'utf8')).includes('function InitializeSetup:'), !platform);
  }
});

test('installer merges only accountUrl, leaving all other WD settings intact until atomic replacement', { skip: process.platform !== 'win32' }, async t => {
  const source = await readFile(script, 'utf8');
  const merge = /MergeAccountUrl =([\s\S]*?);\s*function ValidAccountUrl/.exec(source)[1];
  const command = [...merge.matchAll(/'((?:''|[^'])*)'/g)].map(match => match[1].replaceAll("''", "'")).join('');
  assert.equal(command.includes('"'), false, 'installer node -e script must not contain double quotes');
  const directory = await scratch(t);
  const config = path.join(directory, 'distribution.json');
  const temporary = path.join(directory, '含空格 temporary.tmp');
  const url = 'https://account2.invalid';
  const previous = { platformUrl: 'https://platform.invalid', accountUrl: 'https://old.invalid', other: { channels: ['图像', '文本'], active: false } };
  const invoke = (address) => new Promise((resolve, reject) => {
    const parameters = '-e "' + command + '" -- "' + address + '" "' + temporary + '"';
    const child = spawn(process.execPath, [parameters], { cwd: directory, windowsHide: true, windowsVerbatimArguments: true });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(Object.assign(new Error(stderr || 'node exited ' + code), { code: code || 1 })));
  });
  const change = () => invoke(url);
  await change();
  assert.deepEqual(JSON.parse(await readFile(temporary, 'utf8')), { accountUrl: url });
  assert.equal(existsSync(config), false);
  const original = '\ufeff' + JSON.stringify({ ...previous, membership: true }, null, 2);
  await writeFile(config, original);
  await change();
  assert.deepEqual(JSON.parse(await readFile(temporary, 'utf8')), { ...previous, accountUrl: url });
  await writeFile(config, original);
  await invoke('https://accounts.example/pswb-members');
  assert.deepEqual(JSON.parse(await readFile(temporary, 'utf8')), { ...previous, membership: true, accountUrl: 'https://accounts.example/pswb-members' });
  assert.equal(await readFile(config, 'utf8'), original);
  await rm(temporary);
  await writeFile(config, '{broken');
  await assert.rejects(change(), { code: 1 });
  assert.equal(await readFile(config, 'utf8'), '{broken');
  assert.equal(existsSync(temporary), false);
  assert.match(source, /if AccountUrl = '' then Exit;/);
  assert.match(source, /if not MoveFileExW\(Temporary, Config, 9\)/);
});

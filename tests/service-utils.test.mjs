import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from '../lib/service-utils.mjs';

const work = fileURLToPath(new URL('../work/', import.meta.url));

async function isolatedTarget(t) {
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'json-write-test-'));
  t.after(async () => {
    assert.equal(dirname(directory), resolve(work));
    assert.match(basename(directory), /^json-write-test-[a-zA-Z0-9]+$/);
    await rm(directory, { force: true, recursive: true });
  });
  return join(directory, 'state.json');
}

test('concurrent JSON writes commit in call order and snapshot mutable values before yielding', async t => {
  const path = await isolatedTarget(t);
  const value = { version: 0, data: [] };
  await writeJson(path, value);
  const committed = [];
  const writers = [];
  let writing = true;
  const checkReads = (async () => {
    do {
      const observed = await readJson(path, null);
      assert.ok(observed);
      assert.equal(observed.data.length, observed.version === 0 ? 0 : 500);
      assert.ok(observed.data.every(item => item === observed.version));
    } while (writing);
  })();
  const count = 32;
  for (let index = 1; index <= count; index++) {
    value.version = index;
    value.data = Array(500).fill(index);
    writers.push(writeJson(path, value).then(() => committed.push(index)));
  }
  value.version = -1;
  value.data.fill(-1);
  const [results] = await Promise.all([
    Promise.allSettled(writers).finally(() => { writing = false; }), checkReads
  ]);
  for (const result of results) assert.equal(result.status, 'fulfilled', result.reason?.message);
  assert.deepEqual(committed, Array.from({ length: count }, (_, i) => i + 1));
  assert.deepEqual(await readJson(path), { version: count, data: Array(500).fill(count) });
  assert.deepEqual(await readdir(dirname(path)), ['state.json']);
});

// FileShare.Read permits readJson() but denies replacement by MoveFileEx until released.
// Node's own file handles share deletion on Windows, so they cannot reproduce this case.
async function holdWindowsReader(path) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$handle = [IO.File]::Open($env:PSWB_TEST_JSON_FILE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
    "try { [Console]::WriteLine('ready'); [Console]::Out.Flush(); [void][Console]::ReadLine() } finally { $handle.Dispose() }"
  ].join('\n');
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const proc = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, PSWB_TEST_JSON_FILE: path }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  proc.stdin.on('error', () => {});
  const lines = createInterface({ input: proc.stdout });
  const closed = once(proc, 'close');
  const release = async () => { proc.stdin.end('\n'); await closed; };
  try {
    const line = await Promise.race([once(lines, 'line').then(([text]) => text), closed.then(() => '')]);
    assert.equal(line, 'ready', 'PowerShell did not acquire the test file');
  } catch (error) { await release(); throw error; }
  return release;
}

test('Windows JSON replacement retries while the previous file is open without delete sharing', {
  skip: process.platform !== 'win32'
}, async t => {
  const path = await isolatedTarget(t);
  await writeJson(path, { version: 1 });
  const release = await holdWindowsReader(path);
  const result = Promise.allSettled([writeJson(path, { version: 2 })]);
  try {
    await delay(65);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { version: 1 });
  } finally { await release(); }
  const [write] = await result;
  assert.equal(write.status, 'fulfilled', write.reason?.message);
  assert.deepEqual(await readJson(path), { version: 2 });
  assert.deepEqual(await readdir(dirname(path)), ['state.json']);
});

test('a Windows replacement failure preserves the previous file and permits the next write', {
  skip: process.platform !== 'win32'
}, async t => {
  const path = await isolatedTarget(t);
  await writeJson(path, { version: 1 });
  const release = await holdWindowsReader(path);
  try {
    await assert.rejects(writeJson(path, { version: 2 }), error => ['EPERM', 'EBUSY', 'EACCES'].includes(error.code));
    assert.deepEqual(await readJson(path), { version: 1 });
    assert.deepEqual(await readdir(dirname(path)), ['state.json']);
  } finally { await release(); }
  await writeJson(path, { version: 3 });
  assert.deepEqual(await readJson(path), { version: 3 });
});

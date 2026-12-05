import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createPanelAccount } from '../lib/panel-account.mjs';

const owner = 'local\0testuser';
const job = 'a12e3456-7890-4abc-bdef-001122334455';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lxkAAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const webp = Buffer.from('RIFF\x0c\x00\x00\x00WEBPVP8L', 'latin1');
const pngOutput = { name: '包面.png', bytes: png, mime: 'image/png' };

async function setup(t) {
  const directory = await mkdtemp(fileURLToPath(new URL('../work/panel-account-', import.meta.url)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { version: '0.3.0', defaultFolder: join(directory, '默认图片') };
  const store = createPanelAccount(directory, options);
  return { directory, options, store };
}

test('panel account persists folder and concurrent feedback per owner across restarts', async t => {
  const { directory, options, store } = await setup(t);
  const first = await store.read(owner, 'testuser');
  assert.equal(first.username, 'testuser');
  assert.equal(first.version, '0.3.0');
  assert.equal(first.folder, options.defaultFolder);
  assert.ok(first.messages.every(m => m.title && m.body && m.date));
  assert.deepEqual(first.feedback, []);
  const folder = join(directory, '试用结果');
  await Promise.all([
    store.feedback(owner, ' 第一条 '),
    store.setFolder(owner, folder),
    store.feedback(owner, '第二条')
  ]);
  const fresh = createPanelAccount(directory, options);
  const saved = await fresh.read(owner, 'testuser');
  assert.deepEqual(saved.feedback.map(item => item.text), ['第二条', '第一条']);
  assert.ok(saved.feedback.every(item => Number.isFinite(Date.parse(item.date))));
  assert.equal(saved.folder, folder);
  assert.equal((await stat(folder)).isDirectory(), true);
  const other = await fresh.read('remote\0testuser', 'testuser');
  assert.equal(other.folder, options.defaultFolder);
  assert.deepEqual(other.feedback, []);
});

test('saving an image preserves the actual format and allocates new names for collisions', async t => {
  const { directory, options, store } = await setup(t);
  const expectedFirst = join(options.defaultFolder, '工作台-包面-a12e3456-1.png');
  const first = await store.save(owner, job, 0, pngOutput);
  assert.equal(first.path, expectedFirst);
  const marker = Buffer.from('user modified the existing file');
  await writeFile(expectedFirst, marker);
  const saves = await Promise.all([
    store.save(owner, job, 0, pngOutput),
    store.save(owner, job, 0, pngOutput)
  ]);
  assert.equal(new Set(saves.map(result => result.path)).size, 2);
  assert.deepEqual(await readFile(expectedFirst), marker);
  for (const item of saves) assert.deepEqual(await readFile(item.path), png);
  const folder = join(directory, '指定目录');
  await store.setFolder(owner, folder);
  for (const [bytes, mime, ext] of [[jpeg, 'image/jpeg', 'jpg'], [webp, 'image/webp', 'webp']]) {
    const item = await store.save(owner, job, 1, { name: '../包面.png', bytes, mime });
    assert.equal(item.path, join(folder, '工作台-包面-a12e3456-2.' + ext));
    assert.deepEqual(await readFile(item.path), bytes);
  }
  await assert.rejects(store.save(owner, job, 0, { bytes: png, mime: 'image/webp' }), { status: 409 });
});

test('invalid folder or feedback leaves the previous working account settings intact', async t => {
  const { directory, options, store } = await setup(t);
  const ordinaryFile = join(directory, 'existing-file');
  await writeFile(ordinaryFile, 'keep');
  await assert.rejects(store.setFolder(owner, ordinaryFile), { status: 400 });
  await assert.rejects(store.setFolder(owner, 'relative/folder'), { status: 400 });
  if (process.platform === 'win32') {
    await assert.rejects(store.setFolder(owner, '\\folder-without-drive'), { status: 400 });
  }
  await assert.rejects(store.feedback(owner, '   '), { status: 400 });
  await assert.rejects(store.feedback(owner, '字'.repeat(2001)), { status: 400 });
  assert.equal(await readFile(ordinaryFile, 'utf8'), 'keep');
  const account = await store.read(owner, 'testuser');
  assert.equal(account.folder, options.defaultFolder);
  assert.deepEqual(account.feedback, []);
});

test('personal prompt favorites support old profiles, concurrent deduplication and account-scoped removal', async t => {
  const { directory, options, store } = await setup(t);
  await store.feedback(owner, '已有的反馈');
  assert.deepEqual(await store.prompts(owner), { prompts: [] });
  const [first, duplicate] = await Promise.all([
    store.addPrompt(owner, '  蓝色帆布，保留提手。  '),
    store.addPrompt(owner, '蓝色帆布，保留提手。')
  ]);
  assert.deepEqual(first, duplicate);
  assert.equal(first.prompts.length, 1);
  assert.equal(first.prompts[0].text, '蓝色帆布，保留提手。');
  const second = await store.addPrompt(owner, '改为皮革材质。');
  assert.equal(second.prompts.length, 2);
  const fresh = createPanelAccount(directory, options);
  assert.deepEqual(await fresh.prompts(owner), second);
  const other = 'local\0another';
  assert.deepEqual(await fresh.removePrompt(other, first.prompts[0].id), { prompts: [] });
  assert.deepEqual(await fresh.prompts(owner), second);
  assert.deepEqual(await fresh.removePrompt(owner, first.prompts[0].id), { prompts: [second.prompts[0]] });
  assert.deepEqual(await fresh.removePrompt(owner, first.prompts[0].id), { prompts: [second.prompts[0]] });
  assert.equal((await fresh.read(owner, 'testuser')).feedback[0].text, '已有的反馈');
  await assert.rejects(fresh.addPrompt(owner, ' '), { status: 400 });
});

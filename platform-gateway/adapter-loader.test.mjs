import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadAdapters } from './adapter-loader.mjs';
import { normalizeChannels } from './channels.mjs';

const examples = fileURLToPath(new URL('examples/', import.meta.url));

test('operator templates load the configured local module and expose the documented operations', async () => {
  const channels = await Promise.all(['sync', 'async', 'adapter'].map(async name =>
    JSON.parse(await readFile(join(examples, name + '-channel.json'), 'utf8'))));
  const config = { channels };
  const adapters = await loadAdapters(config, examples);
  assert.deepEqual([...adapters.keys()], ['multipart-image']);
  assert.equal(typeof adapters.get('multipart-image'), 'function');
  const table = normalizeChannels(config, { adapters });
  assert.deepEqual(table.catalog.map(m => m.id), ['studio-sync','studio-async','studio-multipart']);
  assert.equal(table.resolve('studio-async','images/edits').length, 0);
  assert.equal(table.resolve('studio-multipart','images/edits')[0].name, 'multipart-studio');
});

test('loading is limited to named installed modules with a request export', async t => {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'adapter-registration-'));
  t.after(() => rm(directory,{ recursive: true, force: true }));
  const data = name => ({ channels: [{ image: { protocol:'adapter', adapter:name } }] });
  await writeFile(join(directory,'bad.mjs'), 'export const request = 7;');
  for (const name of ['../x', 'https://other.invalid/x', 'bad', 'not-installed']) {
    await assert.rejects(loadAdapters(data(name), directory));
  }
  assert.equal((await loadAdapters({primary:{image:{model:'old'}}}, directory)).size, 0);
});

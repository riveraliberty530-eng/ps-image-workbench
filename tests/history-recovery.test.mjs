import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createJobs } from '../lib/jobs.mjs';

test('a damaged receipt preserves files and its submission ID without blocking other jobs', async () => {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'isolated-history-'));
  const owner = 'history-owner';
  const parent = join(directory, 'jobs', createHash('sha256').update(owner).digest('hex'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=', 'base64');
  let dispatches = 0;
  const profile = { image: { baseUrl:'https://test.example', model:'fixture', secret:'fixture' } };
  const restart = () => createJobs(directory, {
    async generateImage() { dispatches++; return { bytes: png }; }
  }, { credentials: async () => profile.image });
  async function seed(raw, outputs = []) {
    const id = randomUUID(), folder = join(parent, id);
    await mkdir(folder, { recursive:true });
    if (raw !== undefined) await writeFile(join(folder, 'job.json'), typeof raw === 'function' ? raw(id) : raw);
    for (const name of outputs) await writeFile(join(folder, name), png);
    return id;
  }
  const valid = await seed(id => JSON.stringify({ id, action:'generate', status:'ready', outputs:[{ file:'result-1.png' }] }), ['result-1.png']);
  const partial = await seed('{', ['result-11.png', 'result-2.png', 'ignored.png']);
  const wrongShape = await seed(id => JSON.stringify({id, action:'prompt', status:'ready', outputs:[null]}));
  const orphan = await seed(undefined, ['result-1.png']);
  const idle = await seed(undefined);
  const interrupted = await seed(id => JSON.stringify({id,action:'generate',status:'running',
    outputs:[{file:'result-1.png',name:'original.png',mime:'image/png'}]}), ['result-1.png','result-2.png','result-3.jpg']);
  const interruptedFile = join(parent, interrupted, 'job.json');
  const originalReceipt = await readFile(interruptedFile);
  await writeFile(join(parent,interrupted,'result-4.png'),png.subarray(0,16));
  const olderRecovery = await seed(id => JSON.stringify({id,action:'batch',status:'failed',outputs:[]}), ['result-1.png']);
  const incompleteOnly = await seed(undefined);
  await writeFile(join(parent,incompleteOnly,'result-1.png'),png.subarray(0,16));
  let jobs = restart();
  for (let round = 0; round < 2; round++) {
    const records = new Map((await jobs.list(owner)).map(row => [row.id, row]));
    assert.equal(records.get(valid).status, 'ready');
    assert.equal(records.has(idle), false);
    for (const id of [partial, wrongShape, orphan, incompleteOnly]) {
      assert.equal(records.get(id).action, 'damaged_history');
      assert.equal(records.get(id).canApply, false);
      await assert.rejects(jobs.enqueue(owner, {action:'generate', requestId:id, prompt:'fixture'}, profile), {status:409});
    }
    assert.equal(records.get(incompleteOnly).outputs.length,0);
    for (const id of [interrupted, olderRecovery]) {
      const record = records.get(id);
      assert.equal(record.status,'partial');
      assert.equal(record.canApply,false);
      assert.match(record.message,/未登记/);
      await assert.rejects(jobs.apply(owner,id,profile,{localResultOnly:true}),{status:409});
      assert.deepEqual((await jobs.getOutput(owner,id,record.outputs.length-1)).bytes,png);
    }
    assert.deepEqual(records.get(interrupted).outputs.map(item=>item.name),['original.png','result-2.png']);
    assert.deepEqual(await readFile(interruptedFile),originalReceipt);
    const resubmit = await jobs.enqueue(owner,{action:'generate',requestId:interrupted,prompt:'fixture'},profile);
    assert.equal(resubmit.status,'partial');
    assert.deepEqual(records.get(partial).outputs.map(row => row.name), ['result-2.png','result-11.png']);
    assert.deepEqual((await jobs.getOutput(owner, partial, 0)).bytes, png);
    assert.equal(await jobs.storagePath(owner, partial), join(parent, partial));
    await assert.rejects(jobs.storagePath('someone-else', partial), {status:404});
    assert.equal(await readFile(join(parent, partial, 'job.json'), 'utf8'), '{');
    assert.deepEqual((await jobs.getOutput(owner, valid, 0)).bytes, png);
    jobs = restart();
  }
  assert.equal(dispatches, 0);
  const request = {action:'generate', requestId:randomUUID(), prompt:'fixture'};
  await Promise.all([jobs.enqueue(owner, request, profile), jobs.enqueue(owner, request, profile)]);
  for (let i = 0; i < 100 && (await jobs.get(owner, request.requestId)).status !== 'ready'; i++) await delay(15);
  assert.deepEqual((await jobs.getOutput(owner, request.requestId, 0)).bytes, png);
  assert.equal(dispatches, 1);
});

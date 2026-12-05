import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentRuns } from '../lib/panel-agent-runs.mjs';
import { createAgentSession } from '../lib/panel-agent-session.mjs';

const file = { name: '商品原图.png', mime: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=' };
const empty = { major: 27, pid: 200, processStart: '20261120112233.000000+000', documentId: null,
  historyId: null, activeLayerId: null, layers: [] };

test('Agent image tools use the uploaded product for a new canvas, current canvas edit, or selection edit', async () => {
  const submitted = [];
  let state = { ...empty };
  const client = createAgentSession({
    major: 27, initial: state, imageEnabled: true, owner: 'qa', imageProfile: async () => ({}),
    signal: new AbortController().signal,
    referenceFile: { name: file.name, mime: file.mime, bytes: Buffer.from(file.data, 'base64') },
    photoshop: { inspectAgentDocument: async () => ({ ...state }) },
    jobs: {
      async enqueue(owner, body) {
        submitted.push(body);
        return { id: body.requestId, canApply: true, status: 'ready' };
      },
      async apply(owner, id, profile, options) {
        state = { ...state, documentId: 87, activeLayerId: 31, historyId: (state.historyId || 0) + 1 };
        options.onPlacement({ ...state, document: { id: state.documentId } });
        return { id, status: 'applied' };
      }
    }
  });
  for (const tool of ['generate_image', 'edit_canvas_image', 'retouch_selection']) {
    const result = await client.callTool({ name: tool, arguments: { prompt: '保留原物包装与商标' } });
    assert.equal(result.structuredContent.documentId, 87);
  }
  assert.deepEqual(submitted.map(body => [body.action, body.source]), [
    ['reference', 'files'], ['reference', 'document'], ['retouch', undefined]
  ]);
  for (const body of submitted) assert.deepEqual(body.files, [file]);
  assert.equal(submitted[0].expectedTarget, undefined);
  for (const body of submitted.slice(1)) {
    assert.equal(body.expectedTarget.documentId, 87);
    assert.equal(body.expectedTarget.layerId, 31);
  }
  assert.deepEqual(submitted.slice(1).map(body => body.expectedTarget.historyId),[1,2]);
});

test('only opt-in sends reference pixels to the text endpoint, and neither receipts nor later turns retain them', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-product-ref-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const frames = [];
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    frames.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ type: 'done', message: '当前未打开画布。' }) } }] }));
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => { http.closeAllConnections(); return new Promise(resolve => http.close(resolve)); });
  const config = { baseUrl: 'http://127.0.0.1:' + http.address().port, model: 'text-fixture', key: 'fixture' };
  const textRecipient = {baseUrl:config.baseUrl + '/v1', model:config.model};
  const context = { major: 27, owner: 'qa', token: 'local', scope: ['qa', '1', 27],
    profileFor: async () => ({ vision: textRecipient }), credentials: async () => config };
  const runs = createAgentRuns(directory, { jobs: {}, photoshop: { inspectAgentDocument: async () => ({ ...empty }) } });
  async function complete(body) {
    await runs.start(context, body);
    for (let i = 0; i < 200; i++) {
      const all = await readdir(directory, { recursive: true });
      const record = all.find(name => name.endsWith(body.requestId + '.json') && !name.includes('conversations'));
      if (record) {
        const state = JSON.parse(await readFile(join(directory, record), 'utf8'));
        if (state.status !== 'running') {
          assert.equal(state.status, 'completed', state.error || state.reply);
          return state.conversationId;
        }
      }
      await delay(10);
    }
    assert.fail('Agent run did not finish');
  }
  const first = { requestId: randomUUID(), prompt: '当前打开了哪个文档？', referenceFile: file, textRecipient };
  const conversationId = await complete(first);
  assert.equal((await runs.start(context, first)).status, 'completed');
  await assert.rejects(runs.start(context, { ...first, referenceFile: { ...file, name: '另一张.png' } }), { status: 409 });
  await complete({ ...first, conversationId, requestId: randomUUID(), includePreview: true });
  await complete({ requestId: randomUUID(), conversationId, prompt: '现在文档叫什么？', includePreview: true, textRecipient });
  assert.equal(frames.length, 3);
  const contents = frames.map(body => body.messages.at(-1).content);
  assert.equal(typeof contents[0], 'string');
  assert.equal(contents[1].find(block => block.type === 'image_url').image_url.url, 'data:image/png;base64,' + file.data);
  assert.equal(typeof contents[2], 'string');
  const metadata = contents.map(content => JSON.parse(typeof content === 'string' ? content : content[0].text));
  assert.deepEqual(metadata.map(frame => frame.referenceProvided), [true, true, false]);
  for (const name of (await readdir(directory, { recursive: true })).filter(item => item.endsWith('.json'))) {
    const saved = await readFile(join(directory, name), 'utf8');
    assert.equal(saved.includes(file.data), false);
  }
});

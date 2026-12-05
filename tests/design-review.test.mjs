import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewDesignResult } from '../lib/design-review.mjs';
import { grayscalePng } from './fixtures/grayscale-png.mjs';

const reference = {mime:'image/png', bytes:grayscalePng(5, 6)};

test('reviews the supplied final pixels and reports the visible issue without regenerating', async () => {
  const result = await reviewDesignResult({config:{model:'custom'}, request:'制作修图服务详情图',
    brief:{route:'generate'}, canvas:{layers:[{id:43,kind:'text',name:'标题',text:'纸间'},{id:42,kind:'normal',name:'底图'}]},
    reference, async ask(config, body) {
      assert.equal(config.model, 'custom');
      assert.equal(body.reference, reference);
      assert.equal(body.json, true);
      assert.equal(JSON.parse(body.prompt).request, '制作修图服务详情图');
      assert.deepEqual(JSON.parse(body.prompt).editableType,[{id:43,name:'标题',copy:'纸间'}]);
      return JSON.stringify({findings:'主标题可辨。', issue:'底部小字过密，需要增大字号。'});
    }});
  assert.equal(result.status, 'reviewed');
  assert.match(result.summary, /底部小字/);
});

test('missing pixels and invalid model responses never produce an affirmative review', async () => {
  let calls = 0;
  const ask = async () => { calls++; return '完成'; };
  for (const frame of [null, {bytes:Buffer.from('invalid')}, reference]) {
    assert.equal((await reviewDesignResult({request:'审核成品', reference:frame, ask})).status, 'unavailable');
  }
  assert.equal(calls, 1);
});

test('a cancellation during visual review cannot be reported as a completed review', async () => {
  const controller = new AbortController();
  const ask = async () => { controller.abort(); return '{"findings":"清晰","issue":""}'; };
  await assert.rejects(reviewDesignResult({request:'审核', reference, signal:controller.signal, ask}), {name:'AbortError'});
});

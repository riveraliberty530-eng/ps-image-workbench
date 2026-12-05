import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { literalImagePrompt, organizeImagePrompt, refineDesignPrompt } from '../lib/design-brief.mjs';

const sample = {request:'为奶白色帆布包做一张电商主图，800 × 800，底图无字。', draft:'包的整体正面照', tool:'generate_image'};
const textOnly = {model:'design-fixture'};

test('the original single-image organizer preserves its old request and optional reference', async () => {
  const image = {bytes:Buffer.from('fixture'), name:'商品.png'};
  let captured;
  const answer = await organizeImagePrompt((...args) => { captured = args; return '原始答复'; }, textOnly, '准备商品图', image);
  assert.deepEqual(captured, [textOnly, {
    system:'你是 Photoshop 图像工作流的提示词助手。根据需求与可选参考图写一条可直接使用的中文提示词，明确主体、背景、细节和应保留内容。只输出提示词。',
    prompt:'准备商品图', reference:image
  }]);
  assert.equal(answer, '原始答复');
});

test('a real OpenAI-compatible text request receives the user brief and forwards only design context', async t => {
  let received;
  const response = '800 × 800 的奶白帆布包商品主图，包底压住浅灰台面。左侧擦过的柔光勾出帆布经纬纹和提手弧度，右上留白，底图无字。';
  const server = createServer(async (req,res) => {
    let bytes = '';
    for await (const chunk of req) bytes += chunk;
    received = {url:req.url, body:JSON.parse(bytes)};
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:response}}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {server.closeAllConnections(); await new Promise(resolve => server.close(resolve));});
  const config = {baseUrl:'http://127.0.0.1:' + server.address().port + '/v1', model:'copy-test', key:'fixture'};
  const history = [{role:'user',content:'上一版不要价格'}, {role:'system',content:'omit-this-entry'}];
  const answer = await refineDesignPrompt({...sample, config, history,
    brief:{stage:'主体底图，后续在 PS 加可编辑标题', tools:'omit-catalog', key:'omit-secret'}});
  assert.equal(answer,response);
  assert.equal(received.url,'/v1/chat/completions');
  assert.equal(received.body.model, 'copy-test');
  const [system, user] = received.body.messages;
  const input = JSON.parse(user.content);
  assert.equal(input.request,sample.request);
  assert.equal(input.draft,sample.draft);
  assert.equal(input.stage,'generate_image');
  assert.equal(input.hasPreview,false);
  assert.deepEqual(input.history, [history[0]]);
  assert.match(input.brief,/PS 加可编辑标题/);
  assert.doesNotMatch(user.content, /omit-|fixture/);
  assert.match(system.content, /缩略图/);
  assert.match(system.content, /服务电商主图.*工作示例.*咨询入口/);
  assert.match(system.content, /扁平成图/);
});

test('canvas and selection editing send the right source and boundary directions', async () => {
  const reference = {name:'canvas-preview.jpg', bytes:Buffer.from('test image')};
  for (const [tool, pattern] of [['edit_canvas_image',/可见画布作为源图/], ['retouch_selection',/选区内容.*蒙版回贴/]]) {
    const output = await refineDesignPrompt({config:textOnly, request:'只把室内窗框边缘的冷色反光修暖，保留外墙。', draft:'暖色反光', tool, reference,
      ask(config, message) {
        assert.equal(config,textOnly);
        assert.equal(message.reference, reference);
        assert.equal(JSON.parse(message.prompt).hasPreview, true);
        assert.match(message.system, pattern);
        return '{"prompt":"仅在窗框边缘把蓝反光收暖，保留外墙纹理和阴影边界。"}';
      }});
    assert.match(output, /^仅在窗框/);
  }
});

test('verbatim image requests preserve embedded punctuation, colors, copy and line breaks without another model call', async () => {
  const copy = '画布 3:4，标题严格写「MÖ / 06」。\nUse #0b1620 exactly.';
  const neverCall = () => assert.fail('Literal prompts must bypass the copy model.');
  for (const prefix of ['原样生图：', '把这段提示词原封不动发给生图模型：', 'Use this prompt verbatim:\n']) {
    const request = prefix + copy;
    assert.equal(await refineDesignPrompt({...sample, request, ask:neverCall}),copy);
  }
  assert.equal(literalImagePrompt('保持商品包装原样，生图：替换背景'),null);
  assert.equal(literalImagePrompt('不要原样生图，请帮我重写：画一棵松树'),null);
  assert.equal(literalImagePrompt('保留标题原文：MÖ / 06'),null);
  const request = '不要润色提示词，输入 ' + copy + ' 即可。';
  assert.equal(await refineDesignPrompt({...sample,request,verbatimPrompt:copy,ask:neverCall}), copy);
  await assert.rejects(refineDesignPrompt({...sample,verbatimPrompt:'电商主图',ask:neverCall}),/必须来自用户本轮原文/);
});

test('unusable replies and cancellation stop before any image request', async () => {
  for (const bad of ['', '{"type":"done","message":"已完成"}','字'.repeat(6001)]) {
    let count = 0;
    await assert.rejects(refineDesignPrompt({...sample,ask:async () => { count++; return bad; }}),/尚未提交/);
    assert.equal(count,1);
  }
  const controller = new AbortController();
  await assert.rejects(refineDesignPrompt({...sample, signal:controller.signal, ask:async (_config,_message,opts) => {
    assert.equal(opts.signal,controller.signal);
    controller.abort();
    return '此回执应被丢弃';
  }}), {name:'AbortError'});
});

test('a flattened cover gets one copy correction before dispatch, preserving accents, punctuation and spacing', async () => {
  const requiredCopy = ['ÉTÉ / 07','See you at 08:30'];
  const turns = [];
  const request = '设计封面，主标题「ÉTÉ / 07」，副标题「See you at 08:30」。';
  const prompt = await refineDesignPrompt({...sample,request,requiredCopy,ask:async (_config,message) => {
    const turn = JSON.parse(message.prompt);
    turns.push(turn);
    return turn.correction ? '左上角标题「ÉTÉ / 07」，下方副标题「See you at 08:30」。' : '标题 ETE/07，明早八点半见。';
  }});
  assert.equal(turns.length,2);
  assert.deepEqual(turns[0].requiredCopy,requiredCopy);
  assert.ok(requiredCopy.every(copy => prompt.includes(copy)));
  await assert.rejects(refineDesignPrompt({...sample,request,requiredCopy,ask:async () => 'ETE 07'}),/ÉTÉ \/ 07.*尚未提交/);
});

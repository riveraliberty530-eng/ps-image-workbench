import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runDesignAgent } from '../lib/design-agent.mjs';
import { grayscalePng } from './fixtures/grayscale-png.mjs';
import { requestedImageSize, userIntent, designFor, designReceipts, recordNativeReceipt, deliveryIssue } from '../lib/design-routing.mjs';
import { createAgentSession } from '../lib/panel-agent-session.mjs';

const preview = {
  type: 'image', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII='
};
const state = { documentId: 34, name: '海报', width: 800, height: 800, activeLayerId: 7 };
const inspection = { name: 'inspect_document', inputSchema: { type: 'object', properties: { includePreview: { type: 'boolean' } } } };
const tool = name => ({ name, inputSchema: { type: 'object', properties: {} } });
const response = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const edit = (name, args = {}) => ({ type: 'tool', name, arguments: args });

async function provider(t, decide) {
  const turns = [];
  const requests = [];
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ path: req.url, headers: req.headers, body });
    const content = body.messages.at(-1).content;
    const turn = JSON.parse(typeof content === 'string' ? content : content[0].text);
    turns.push(turn);
    const choice = decide(turn, turns.length);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: typeof choice === 'string' ? choice : JSON.stringify(choice) } }]
    }));
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => http.close(resolve)));
  return { turns, requests, config: { model: 'text-fixture', key: 'fixture-key', baseUrl: 'http://127.0.0.1:' + http.address().port } };
}

test('native copy uses measured Photoshop glyph bounds to inform the next design decision', async t => {
  const client = {
    listTools:async () => ({tools:[inspection,tool('create_text')]}),
    async callTool({name}) {
      if (name === inspection.name) return response(state);
      return response({...state,steps:[{name:'create_text',layerId:105,layerName:'日期',bounds:[78,90,180,102],
        text:{contents:'11.28'}}]});
    }
  };
  const {config,turns} = await provider(t, (_turn,n) => n === 1 ? edit('create_text',{text:'11.28'}) :
    {type:'done',message:'日期已就位。'});
  const run=await runDesignAgent({prompt:'添加日期文字「11.28」',client,config});
  assert.equal(run.status,'completed',run.message);
  assert.deepEqual(turns[1].typeLayoutFeedback.map(row=>[row.layerId,row.code]),[[105,'small-type']]);
  assert.match(turns[1].typeLayoutFeedback[0].message,/375 px.*5.6 px/);
});

test('design agent uses the WD-compatible text wire format and the real layer ID from the prior MCP receipt', async t => {
  const { config, turns, requests } = await provider(t, (turn, index) => {
    if (index === 1) return edit('create_text', { text: '秋日' });
    if (index === 2) return edit('set_layer', { layerId: JSON.parse(turn.latestResult).layerId, opacity: 70 });
    return { type: 'done', message: '已添加「秋日」并设置 70% 不透明度。' };
  });
  let seq = 0;
  config.transport = { headers: () => ({ 'Idempotency-Key': 'fixture.' + (++seq) }) };
  const calls = [];
  const steps = [];
  const client = {
    listTools: async () => ({ tools: [inspection, tool('create_text'), tool('set_layer')] }),
    async callTool(call) {
      calls.push(call);
      if (call.name === inspection.name) return { structuredContent: state, content: [preview] };
      return response({ layerId: 203 });
    }
  };
  const result = await runDesignAgent({ prompt: '加一行秋日，70% 透明度', config, client,
    includePreview: true, onStep: step => steps.push(step) });
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls, [
    { name: 'inspect_document', arguments: { includePreview: true } },
    { name: 'create_text', arguments: { text: '秋日' } },
    { name: 'set_layer', arguments: { layerId: 203, opacity: 70 } },
    { name: 'inspect_document', arguments: { includePreview: true } }
  ]);
  assert.deepEqual(result.steps, steps);
  assert.match(steps[0].detail, /海报.*800 × 800/);
  assert.match(steps[1].detail, /203/);
  assert.equal(turns[0].attachedPreviewStep, 1);
  assert.equal(requests[0].body.messages[1].content[1].image_url.url, 'data:image/png;base64,' + preview.data);
  assert.ok(!JSON.stringify(turns).includes(preview.data));
  assert.equal(turns[1].attachedPreviewStep, null);
  assert.equal(typeof requests[1].body.messages[1].content, 'string');
  assert.deepEqual(requests.map(r => r.headers['idempotency-key']), ['fixture.1', 'fixture.2', 'fixture.3','fixture.4']);
  assert.ok(requests.every(r => r.path === '/v1/chat/completions' && r.body.messages.length === 2 && r.body.response_format.type === 'json_object'));
});

test('design agent refuses unlisted operations and never transmits unrequested canvas pixels', async t => {
  const { config, requests } = await provider(t, () => edit('invented_action', { code: 'unavailable' }));
  const calls = [];
  const client = {
    listTools: async () => ({ tools: [inspection] }),
    async callTool(call) {
      calls.push(call);
      return response({ ...state, preview });
    }
  };
  const result = await runDesignAgent({ prompt: '看画面', config, client });
  assert.deepEqual(calls, [{ name: 'inspect_document', arguments: {} }]);
  assert.equal(result.status, 'stopped');
  assert.match(result.message, /未提供/);
  assert.ok(!JSON.stringify(requests[0].body).includes(preview.data));
  assert.ok(!JSON.stringify(result).includes(preview.data));
});

test('design agent stops after the first failed tool and preserves earlier receipts', async t => {
  const { config, turns } = await provider(t, (_turn, n) => edit(n === 1 ? 'create_text' : 'set_layer'));
  const client = {
    listTools: async () => ({ tools: [inspection, tool('create_text'), tool('set_layer')] }),
    callTool: async ({name}) => name === 'set_layer' ? { isError: true, content: [{ type: 'text', text: '图层已经改变。' }] } :
      response(name === inspection.name ? state : { layerId: 79 })
  };
  const result = await runDesignAgent({ prompt: '改海报', config, client });
  assert.equal(result.status, 'stopped');
  assert.equal(result.message, '图层已经改变。');
  assert.equal(turns.length, 2);
  assert.deepEqual(result.steps.map(s => s.status), ['completed', 'completed', 'failed']);
});

test('design agent records an in-flight edit if cancellation arrives before its receipt', async t => {
  const { config, turns } = await provider(t, () => edit('create_text'));
  const abort = new AbortController();
  const client = {
    listTools: async () => ({ tools: [inspection, tool('create_text')] }),
    async callTool({name}) {
      if (name === 'create_text') abort.abort();
      return response(name === inspection.name ? state : { layerId: 80 });
    }
  };
  const result = await runDesignAgent({ prompt: '排版', config, client, signal: abort.signal });
  assert.equal(result.status, 'stopped');
  assert.match(result.message, /停止/);
  assert.match(result.steps.at(-1).detail, /80/);
  assert.equal(turns.length, 1);
});

test('design agent discovers document-specific tools after creation and blocks accidental duplicate edits', async t => {
  const { config, turns } = await provider(t, (turn, n) => n === 1 ?
    {...edit('create_document'),design:{route:'native',direction:'新建纯矢量海报。'}} : edit('vector', { width: 10 }));
  let created = false;
  let vectorCalls = 0;
  const client = {
    listTools: async () => ({ tools: [inspection, tool('create_document'), ...(created ? [tool('vector')] : [])] }),
    async callTool({name}) {
      if (name === 'create_document') created = true;
      if (name === 'vector') vectorCalls++;
      return response(created ? state : { documentId: null, layers: [] });
    }
  };
  const result = await runDesignAgent({ prompt: '做一张纯矢量海报', config, client });
  assert.equal(result.status, 'stopped');
  assert.match(result.message, /重复/);
  assert.equal(vectorCalls, 1);
  assert.ok(turns[1].tools.some(t => t.name === 'vector'));
});

test('long documents and history fit the managed gateway budget while preserving the editable layer receipt', async t => {
  const { config, requests, turns } = await provider(t, (_turn, index) =>
    index > 12 ? { type: 'done', message: '已排版。' } : edit('create_text', { text: '秋'.repeat(900) + index }));
  const history = Array.from({ length: 12 }, () => ({ role: 'user', content: '文'.repeat(1200) }));
  const extras = Array.from({ length: 25 }, (_, n) => ({ ...tool('tool' + n), description: '专'.repeat(640) }));
  const layers = Array.from({ length: 160 }, (_, n) => ({ id: n + 1, name: '上'.repeat(120) }));
  const client = {
    listTools: async () => ({ tools: [inspection, tool('create_text'), ...extras] }),
    async callTool({ name }) {
      return response(name === inspection.name ? { ...state, layers } : {
        ...state, steps: [{ layerId: 112, layerName: '商品主标题', text: '返'.repeat(1200) }]
      });
    }
  };
  const result = await runDesignAgent({ prompt: '做'.repeat(6000), config, client, history });
  assert.equal(result.status, 'completed');
  assert.ok(result.steps.slice(1).every(step => /商品主标题.*112/.test(step.detail)));
  assert.ok(requests.every(r => r.body.messages[1].content.length <= 60000));
  assert.ok(turns.some(turn => turn.priorConversation.length < history.length));
  assert.ok(turns.every(turn => turn.tools.length === 27 && turn.request.length === 6000));
});

test('planner sees valid layer pages, an off-page active layer and the confirmed target after a native edit', async t => {
  const layers = Array.from({length:220}, (_,i) => ({id:i + 1, name:'商品图层'.repeat(30) + i,
    groupPath:['A','商品'], text:'详细文案'.repeat(75)}));
  const active = layers.at(-1);
  let cursor;
  const {config,turns} = await provider(t, (turn,n) => {
    const snapshot = JSON.parse(turn.latestInspection);
    if (n === 1) {
      cursor = snapshot.nextLayerOffset;
      return edit('inspect_document',{nameContains:'商品',offset:cursor,limit:8});
    }
    if (n === 2) return edit('set_layer',{layerId:snapshot.layers[0].id,opacity:70});
    return {type:'done',message:'已调整指定图层。'};
  });
  const client = {listTools:async () => ({tools:[inspection,tool('set_layer')]}),
    async callTool({name,arguments:args}) {
      if (name !== 'inspect_document') return response({...state,historyId:8,activeLayerId:args.layerId,
        steps:[{name,layerId:args.layerId,layerName:'已调整的图层'}]});
      const start = args.offset || 0, size = args.limit || 160;
      return response({...state,nameContains:args.nameContains,activeLayerId:active.id,activeLayer:active,layerOffset:start,
        nextLayerOffset:start+size,layersTruncated:true,layers:layers.slice(start,start+size)});
    }};
  const result = await runDesignAgent({config,client,prompt:'查找并调整目标图层'});
  assert.equal(result.status,'completed',result.message);
  const [first,second,edited] = turns.map(turn => JSON.parse(turn.latestInspection));
  assert.equal(first.activeLayer.id,220);
  assert.equal(first.layerDetailsAbbreviated,true);
  assert.equal(first.activeLayer.text,active.text);
  assert.deepEqual(first.layers[0].groupPath,['A','商品']);
  assert.equal(second.nameContains,'商品');
  assert.ok(cursor > 0 && cursor < 160);
  assert.equal(cursor,first.layers.length);
  assert.equal(second.layers[0].id,first.layers.at(-1).id + 1);
  assert.equal(edited.activeLayer.id,second.layers[0].id);
  assert.equal(edited.historyId,8);
  assert.equal(edited.layerListNeedsRefresh,true);
  assert.equal(edited.layers,undefined);
});

test('interrupted image requests point to the result list without retrying the generation', async t => {
  const { config, turns } = await provider(t, turn => turn.stage ? '日光下的草地，低机位近景。' : edit('generate_image', { prompt: '草地' }));
  const jobId = 'c6105750-1c73-43bb-a147-fccfbc36c8a2';
  const client = {
    listTools: async () => ({ tools: [inspection, tool('generate_image')] }),
    async callTool({ name }) {
      if (name !== inspection.name) throw Object.assign(new Error('已切换画布。'),{jobId});
      return response(state);
    }
  };
  const result = await runDesignAgent({ prompt: '画草地', config, client });
  assert.equal(result.status, 'stopped');
  assert.match(result.message, /已切换画布.*结果页/);
  assert.equal(turns.length, 2);
  assert.equal(result.steps.at(-1).jobId,jobId);
});

const toolsClient = (names, calls, perform) => ({
  listTools:async () => ({tools:[inspection,...names.map(tool)]}),
  async callTool(call) {
    calls.push(call);
    return perform ? perform(call) : response(call.name === inspection.name ? state : {layerId:8});
  }
});
const done = {type:'done',message:'已完成设计。'};

test('service ecommerce request delivers one finished composition with compiled copy and no native overlays', async t => {
  const prompt = '生成一张3比4，的1K电商详情图，内容是修图作图设计服务';
  const compiled = '768×1024，修图作图设计服务详情页。上下呼应的同一件素材精修前后对比，标题“修图作图设计服务”与清晰的视觉层级。';
  const {config,turns} = await provider(t, turn => {
    if (turn.stage) return compiled;
    if (!turn.design && !turn.correction) return {...edit('create_rectangle'),design:{route:'native',direction:'先画一个占位色块。'}};
    if (!turn.design) return {...edit('generate_image',{prompt:'无字底图，预留 57% 的空白后期加字。',size:'1024x1024'}),
      design:{route:'generate',direction:'预留空白，之后用 PS 补字。',editableText:true,nativeFinish:true,imageCount:3}};
    if (!turn.correction) return edit('create_text',{text:'修图作图设计服务'});
    return done;
  });
  const calls = [];
  const client = toolsClient(['generate_image','create_text','create_rectangle'],calls);
  const result = await runDesignAgent({prompt,config,client});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls,[{name:inspection.name,arguments:{}},{name:'generate_image',arguments:{prompt:compiled,size:'768x1024'}}]);
  const compileTurn = turns.find(turn => turn.stage);
  assert.equal(compileTurn.request,prompt);
  assert.match(compileTurn.brief,/完整成图/);
  assert.deepEqual(result.steps.filter(step => step.imagePrompt).map(step => step.imagePrompt),[compiled,compiled]);
  assert.ok(!turns.at(-1).tools.some(tool => tool.name === 'generate_image' || tool.name === 'create_text'));
});

test('explicit consultation can recover from a mistaken edit without sending pixels or mutating PS', async t => {
  const {config,turns} = await provider(t, turn => turn.correction ?
    {type:'done',message:'建议用暖灰背景和单侧柔光。',design:{route:'advice',direction:'建议调整主体层级。'}} :
    {...edit('generate_image',{prompt:'瓶子'}),design:{route:'generate',direction:'生成海报。'}});
  const calls = [];
  const result = await runDesignAgent({prompt:'只要方案，不要执行。',config,client:toolsClient(['generate_image'],calls),
    referenceProvided:true, includePreview:false});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls.map(c => c.name),[inspection.name]);
  assert.ok(turns.every(turn => turn.tools.length === 1 && turn.referenceProvided && !turn.attachedPreviewSource));
});

test('no image backend and no receipt cannot turn a shape draft into a finished photograph', async t => {
  const {config} = await provider(t,()=>({...done,design:{route:'native',direction:'画矩形替代商品照片。'}}));
  const calls = [];
  const result = await runDesignAgent({prompt:'生成一张商品照片',config,client:toolsClient(['create_rectangle','create_text'],calls)});
  assert.equal(result.status,'stopped');
  assert.deepEqual(calls.map(c => c.name),[inspection.name]);
});

test('the inspection task in the panel only exposes read operations even when the model requests an edit', async t => {
  const {config, turns} = await provider(t, turn => turn.correction ?
    {type:'done',message:'画布为 800 × 800 像素。',design:{route:'advice',direction:'检查交付项目。'}} :
    edit('set_layer',{layerId:7, visible:false}));
  for (const prompt of [
    '读取当前画布尺寸、图层和文字，列出交付前要检查的项目。本轮只检查，不修改文档。',
    '只检查当前 PSD 的图层，不要修改任何图层。', '只检查尺寸和图层',
    '检查当前图层，只读，不改动。', 'Inspect the layer tree without making any changes.'
  ]) {
    const calls = [];
    const result = await runDesignAgent({prompt,config,client:toolsClient(['set_layer'],calls)});
    assert.equal(result.status,'completed',result.message);
    assert.deepEqual(calls.map(call => call.name),['inspect_document']);
  }
  assert.ok(turns.every(turn => turn.tools.every(tool => tool.name === 'inspect_document')));
  for (const editRequest of ['先检查图层，然后把商品居中。','仅检查标题并调整字号','只修改商品，不要修改背景。']) {
    assert.equal(userIntent(editRequest).adviceOnly,false,editRequest);
  }
});

test('missing image API with a visual brief stops before selection setup or model pay-per-image work', async t => {
  const {config,turns} = await provider(t,()=>({...edit(inspection.name),design:{route:'canvas',direction:'保持产品边缘替换摄影背景。'}}));
  const calls = [];
  const result = await runDesignAgent({prompt:'在原图上更换摄影场景，保住瓶身每个字',config,client:toolsClient(['create_rectangle'],calls)});
  assert.equal(result.status,'stopped');
  assert.match(result.message,/配置.*图像 API/);
  assert.equal(turns.length,1);
  assert.equal(calls.length,1);
});

test('editable image request waits for the required strings and accepts compose_layout as a single receipt', async t => {
  const {config,turns} = await provider(t, turn => {
    if (turn.stage) return '背景为暖色织物的柔和褶皱，为后续两行字保留空间。';
    if (!turn.design) return {...edit('generate_image',{prompt:'暖色背景'}),design:{
      route:'generate',direction:'建立暖色材质背景后添加两行文字。',editableText:false,textLayers:['纹理','秋季']}};
    if (turn.recentSteps.at(-1).tool === 'compose_layout') return done;
    if (!turn.correction) return done;
    return edit('compose_layout',{layers:[{kind:'text',text:'纹理'},{kind:'text',text:'秋季'}]});
  });
  const calls = [];
  const client = toolsClient(['generate_image','compose_layout'],calls);
  let saves = 0;
  client.finalizeDesign = async () => {saves++;return {jobId:'c6105750-1c73-43bb-a147-fccfbc36c8a2',message:'已保存最终排版。'};};
  const result = await runDesignAgent({prompt:'生成一张暖色海报，标题“纹理”和“秋季”分别为可编辑文字。',config,client});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls.map(c => c.name),[inspection.name,'generate_image','compose_layout']);
  assert.equal(saves,1);
  assert.equal(result.steps.at(-1).tool,'save_design_result');
  assert.match(turns.find(turn => turn.stage).brief,/视觉底图/);
});

test('compile failure stops before image dispatch and finalize failure preserves native receipts', async t => {
  const miss = await provider(t, turn => turn.stage ? edit('generate_image') : edit('generate_image',{prompt:'草原'}));
  const imageCalls = [];
  const failed = await runDesignAgent({prompt:'画草原',config:miss.config,client:toolsClient(['generate_image'],imageCalls)});
  assert.equal(failed.status,'stopped');
  assert.equal(failed.steps.at(-1).tool,'refine_image_prompt');
  assert.equal(imageCalls.length,1);
  const native = await provider(t, (_turn,n) => n === 1 ? edit('set_layer',{opacity:80}) : done);
  const calls = [];
  const client = toolsClient(['set_layer'],calls);
  client.finalizeDesign = async () => {throw new Error('磁盘写入失败');};
  const result = await runDesignAgent({prompt:'将图层透明度改为80%',config:native.config,client});
  assert.equal(result.status,'stopped');
  assert.match(result.message,/画布中.*未保存.*磁盘/);
  assert.deepEqual(calls.map(c => c.name),[inspection.name,'set_layer']);
});

test('attachment drives reference generation, review sees only the new frame, and flags visible defects', async t => {
  const reference = {name:'样片.png',bytes:grayscalePng(2,2)};
  const final = {type:'image',mimeType:'image/png',data:grayscalePng(3,3).toString('base64')};
  const {config,requests} = await provider(t, turn => {
    if (turn.stage) return '保留参考附件的主题，以侧光突出表面质感。';
    if (!turn.tools) return {findings:'主体对比清晰。',issue:'底部文字太靠近裁切线，建议上移。'};
    return turn.design ? done : {...edit('generate_image',{prompt:'用参考附件出图'}),
      design:{route:'generate',direction:'按附件制作完整主视觉。'}};
  });
  const calls = [];
  const client = toolsClient(['generate_image'],calls,({name}) => ({structuredContent:state,content:[name === inspection.name ? preview : final]}));
  const result = await runDesignAgent({prompt:'按附件设计一张新的品牌海报。',config,client,reference,includePreview:true});
  assert.equal(result.status,'completed',result.message);
  assert.match(result.message,/视觉复核.*问题[\s\S]*裁切线/);
  assert.equal(result.steps.at(-1).status,'needs_review');
  assert.match(result.steps.at(-1).issue,/底部文字/);
  assert.deepEqual(calls.map(call => call.name),[inspection.name,'generate_image']);
  const providersSaw = requests.map(r => r.body.messages[1].content[1].image_url.url.split(',')[1]);
  assert.deepEqual(providersSaw,[reference.bytes.toString('base64'),reference.bytes.toString('base64'),final.data,final.data]);
  assert.ok(!JSON.stringify(result.steps).includes(final.data));
});

test('review skips when the final frame is unavailable and never reuses the initial inspection', async t => {
  const {config,requests} = await provider(t, (_turn,n) => n === 1 ? edit('set_layer',{opacity:70}) : done);
  const calls = [];
  const client = toolsClient(['set_layer'],calls, () => calls.length === 1 ?
    {structuredContent:state,content:[preview]} : response(state));
  const result = await runDesignAgent({prompt:'图层透明度改为70%',config,client,includePreview:true});
  assert.equal(result.status,'completed',result.message);
  assert.equal(result.steps.at(-1).status,'skipped');
  assert.equal(requests.length,2);
  assert.deepEqual(calls.map(call => call.name),[inspection.name,'set_layer',inspection.name]);
});

test('letterhead and print medium measurements do not become arbitrary pixel output dimensions', () => {
  assert.equal(requestedImageSize('制作 300×400 mm 的单页'),null);
  assert.equal(requestedImageSize('将原图 600x800 改成另一种比例'),null);
  assert.equal(requestedImageSize('按参考图 600x800，成品输出 1440x1800 像素'),'1440x1800');
  assert.equal(requestedImageSize('原图 600x800 改为 3:4、2K'),'1536x2048');
  assert.equal(requestedImageSize('素材实物尺寸 30×40 cm，交付 1440×1800 图像'),'1440x1800');
  assert.equal(requestedImageSize('制作横版 16:9、2K 主视觉'),'2048x1152');
  assert.equal(requestedImageSize('输出 1440×1800 像素的封面'),'1440x1800');
});

test('explicit advice mode rejects unlisted writes, permits inspection and never generates or finalizes', async t => {
  const {config,turns} = await provider(t, (_turn,n) => {
    if (n === 1) return edit('generate_image',{prompt:'广告'});
    if (n === 2) return edit('inspect_document',{nameContains:'标题'});
    return {type:'done',message:'让主标题靠近商品，副标题缩短一行。'};
  });
  const calls = [];
  const client = toolsClient([],calls);
  client.finalizeDesign = async () => assert.fail('advice must not save');
  const result = await runDesignAgent({prompt:'给我生成一张广告海报',intent:'advise',config,client});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls.map(c => c.name),['inspect_document','inspect_document']);
  assert.ok(turns.every(turn => turn.intent === 'advise' && turn.tools.every(tool => tool.name === 'inspect_document')));

  const session = createAgentSession({major:27,initial:state,intent:'advise',imageEnabled:true,useExternal:true,signal:new AbortController().signal});
  assert.deepEqual((await session.listTools()).tools.map(t => t.name),['inspect_document','list_fonts']);
  for (const name of ['distribute_layers','generate_image','compose_layout','edit_canvas_image','photoshop_edit_text_advanced']) {
    await assert.rejects(session.callTool({name,arguments:{}}),/仅.*读取/);
  }
  assert.equal(await session.finalizeDesign(),null);
});

test('copy-only feedback binds the existing editable layer, exact text and original typography', async t => {
  const oldTitle = 'SUMMER / 06', newTitle = 'ÉTÉ / 07';
  const prompt = '只把主标题从「SUMMER / 06」改为「ÉTÉ / 07」，其余保持不变。';
  const doc = {...state,activeLayerId:7,layers:[{id:7,kind:'text',name:'副标题',text:'正式发布'},
    {id:21,kind:'text',name:'主标题',text:oldTitle}]};
  const {config} = await provider(t, (_turn,n) => {
    if (n === 1) return {...edit('generate_image',{prompt:'另做一张'}),design:{route:'generate',direction:'重做整张海报。'}};
    if (n === 2) return edit('edit_text',{layerId:7,text:newTitle});
    if (n === 3) return edit('edit_text',{layerId:21,text:newTitle});
    return done;
  });
  const calls = [];
  const client = toolsClient(['generate_image','edit_text'],calls, call => response(call.name === 'inspect_document' ? doc :
    {...state,activeLayerId:21,steps:[{name:'edit_text',layerId:21,layerName:'主标题'}]}));
  const result = await runDesignAgent({prompt,config,client});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls.map(c => [c.name,c.arguments]),[['inspect_document',{}],['edit_text',{layerId:21,text:newTitle}]]);
});

test('each image variant requires its own editable copy, final composite, and correct count even when the model asks for less', async t => {
  const prompt = '生成两张可编辑标题的封面，第一张标题「春醒」，第二张标题「夏至」。';
  let nativeText, opened = 0;
  const {config,turns} = await provider(t, turn => {
    if (turn.stage) return '抽象纤维纹理，在标题区域保持低反差。';
    if (!turn.design) return {...edit('generate_image',{prompt:'第一张'}),design:{route:'generate',direction:'两版季节封面。',
      imageCount:1,editableText:true,textLayers:['错字']}};
    if (opened === 1 && !nativeText) {
      if (!turn.correction) return edit('generate_image',{prompt:'第二张'});
      return edit('create_text',{text:'春醒'});
    }
    if (opened === 1) return edit('generate_image',{prompt:'第二张'});
    if (!nativeText && !turn.correction) return done;
    if (!nativeText) return edit('create_text',{text:'夏至'});
    return done;
  });
  const saved = [], calls = [];
  const client = toolsClient(['generate_image','create_text'],calls,call => {
    if (call.name === 'generate_image') { opened++; nativeText = ''; }
    if (call.name === 'create_text') nativeText = call.arguments.text;
    return response(call.name === 'inspect_document' ? state : {layerId:11});
  });
  client.finalizeDesign = async () => {saved.push([opened,nativeText]);return {message:'已存本版。'};};
  const result = await runDesignAgent({prompt,config,client});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls.map(c => c.name),['inspect_document','generate_image','create_text','generate_image','create_text']);
  assert.deepEqual(saved,[[1,'春醒'],[2,'夏至']]);
  assert.deepEqual(turns.filter(turn => turn.correction).map(turn => turn.correction.match(/「([^」]+)」/u)?.[1]),['春醒','夏至']);
  const visualTurns = turns.filter(turn => turn.stage);
  assert.match(visualTurns[1].brief,/第 2 张，共 2 张/);
  for (const turn of visualTurns) assert.doesNotMatch(JSON.stringify(turn),/春醒|夏至/);
});

test('a generated image with a mandatory native finish cannot be completed after an unrelated layer write', async t => {
  const {config} = await provider(t, turn => {
    if (turn.stage) return '树影铺在草地上。';
    if (!turn.design) return edit('generate_image',{prompt:'草地'});
    if (!turn.correction) return done;
    if (turn.recentSteps.at(-1).tool === 'generate_image') return edit('set_layer',{name:'草地'});
    return edit('smart_filter',{filter:'unsharpMask',radius:1});
  });
  const calls = [];
  const client = toolsClient(['generate_image','set_layer','smart_filter'],calls);
  const result = await runDesignAgent({prompt:'生成一张草地照片，然后对成品做 USM 锐化。',config,client});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls.map(c => c.name),['inspect_document','generate_image','set_layer','smart_filter']);
});

test('layout geometry survives abbreviated native receipts and equal spacing uses a dynamically listed tool', async t => {
  const {config,turns} = await provider(t, (_turn,n) => n === 1 ? edit('set_layer',{layerId:7,visible:true}) :
    n === 2 ? edit('distribute_layers',{layerIds:[7,8,9],axis:'horizontal'}) : done);
  const calls = [];
  const client = toolsClient(['set_layer','distribute_layers'],calls,({name}) => response(name === inspection.name ?
    {...state,resolution:300,layers:[7,8,9].map(id => ({id,name:'卡片'+id}))} :
    {documentId:state.documentId,activeLayerId:7,historyId:12,steps:[{name,layerId:7,layerName:'卡片7'}]}));
  const result = await runDesignAgent({prompt:'显示卡片7，再把三个卡片横向等间距分布。',config,client});
  assert.equal(result.status,'completed',result.message);
  const snapshot = JSON.parse(turns[1].latestInspection);
  assert.deepEqual([snapshot.width,snapshot.height,snapshot.resolution],[800,800,300]);
  assert.ok(turns[1].tools.some(tool => tool.name === 'distribute_layers'));
});

test('explicit document and selection preparation cannot stand in for finished native artwork', async t => {
  const {config} = await provider(t, (_turn,n) => n === 1 ?
    {...edit('create_document',{width:900,height:1200}),design:{route:'native',direction:'矢量音乐海报。'}} : done);
  const calls = [];
  const result = await runDesignAgent({prompt:'设计一张纯矢量音乐海报',config,client:toolsClient(['create_document'],calls)});
  assert.equal(result.status,'stopped');
  assert.match(result.message,/没有制作/);
  assert.deepEqual(calls.map(call => call.name),['inspect_document','create_document']);
});

test('a named-title revision keeps a subtitle untouched even without a quoted previous title', async t => {
  const bindings = { ...state,layers:[{id:7,kind:'text',name:'副标题',text:'春日'},
    {id:22,kind:'text',name:'主标题',text:'春日'}]};
  const {config} = await provider(t, (_turn,n) => {
    if (n === 1) return edit('edit_text',{layerId:7,text:'夏日'});
    if (n === 2) return edit('edit_text',{layerId:22,text:'夏日',size:140});
    if (n === 3) return edit('edit_text',{layerId:22,text:'夏日'});
    return done;
  });
  const calls = [];
  const client = toolsClient(['edit_text'],calls,call => response(call.name === 'inspect_document' ? bindings : {layerId:22}));
  const result = await runDesignAgent({prompt:'把标题改成「夏日」，位置和样式不变。',config,client});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls[1],{name:'edit_text',arguments:{layerId:22,text:'夏日'}});
  assert.equal(calls.length,2);
});

test('count limits respect a single montage, negative examples and the documented image cap', async t => {
  for (const prompt of ['生成两张效果对照放在同一张详情图上','不要做两张，只生成一张海报','generate 300 dpi artwork']) {
    assert.equal(userIntent(prompt).maxImages,1,prompt);
  }
  const {config} = await provider(t, () => edit('generate_image',{prompt:'四版封面'}));
  const calls = [];
  const result = await runDesignAgent({prompt:'生成四张封面',config,client:toolsClient(['generate_image'],calls)});
  assert.equal(result.status,'stopped');
  assert.match(result.message,/最多.*3.*4/);
  assert.equal(calls.length,1);
});

test('session switches the conversation document name on a fresh document, including a nameless receipt', async () => {
  let id = 11;
  const initial = {...state,documentId:id,major:27,pid:8,processStart:'local',historyId:31};
  const session = createAgentSession({major:27,initial,useExternal:false,signal:new AbortController().signal,
    photoshop:{async applyAgentSteps({steps}) {
      return {...initial,name:id === 11 ? '第二稿' : undefined,documentId:++id,
        steps:steps.map(step => ({name:step.name,layerId:7}))};
    }}});
  assert.equal(session.documentName(),'海报');
  const call = {name:'create_document',arguments:{name:'草稿',width:800,height:800}};
  await session.callTool(call);
  assert.equal(session.documentName(),'第二稿');
  await session.callTool(call);
  assert.equal(session.documentName(),'');
  assert.equal(session.target().documentId,13);
  assert.ok(!Object.hasOwn(session.target(),'name'));
});

test('a submitted generation keeps the job receipt when cancellation interrupts polling', async () => {
  const initial = {...state,major:27,pid:8,processStart:'local',historyId:31};
  const abort = new AbortController(), id = 'c6105750-1c73-43bb-a147-fccfbc36c8a2';
  const client = createAgentSession({major:27,initial,useExternal:false,imageEnabled:true,signal:abort.signal,
    imageProfile:async () => ({}),photoshop:{inspectAgentDocument:async () => initial},
    jobs:{async enqueue() {abort.abort();return {id,status:'queued'};}}});
  await assert.rejects(client.callTool({name:'generate_image',arguments:{prompt:'春日封面'}}),error => error.jobId === id);
});

test('selection retouch keeps the original selection and refuses a second edit if its mask disappears', async t => {
  const box = [15,40,150,260];
  const {config,turns} = await provider(t, (_turn,n) => {
    if (n === 1) return {...edit('select_region',{shape:'rectangle',x:0,y:0,width:800,height:800}),
      design:{route:'native',direction:'在原选区内分别微调亮度与饱和度。'}};
    if (n === 2) return edit('adjust_brightness_contrast',{brightness:6,contrast:0});
    return edit('adjust_hue_saturation',{saturation:8,hue:0,lightness:0});
  });
  let adjusted = false;
  const calls = [], client = toolsClient(['select_region','adjust_brightness_contrast','adjust_hue_saturation'],calls,({name}) => {
    if (name === 'inspect_document') return response({...state,selection:adjusted ? null : box});
    adjusted = true;
    return response({...state,steps:[{name,layerId:7}]});
  });
  const result = await runDesignAgent({prompt:'只处理当前选区，增加亮度和饱和度，选区外不要动。',config,client});
  assert.equal(result.status,'stopped');
  assert.match(result.message,/选区已改变/);
  assert.ok(turns.every(turn => !turn.tools.some(t => t.name === 'select_region')));
  assert.deepEqual(calls.map(c => c.name),['inspect_document','adjust_brightness_contrast','inspect_document']);
});

test('a selection mask is unavailable for a selection-only retouch and available when explicitly requested', async t => {
  for (const [prompt,approved] of [
    ['只修改当前选区，选区之外不要动',false], ['仅调整当前选区的亮度，不要动其他地方',false],
    ['只把选区变亮，其他地方保持不变',false], ['仅修改选区，其余不动',false],
    ['在当前图层上按选区建立图层蒙版',true]
  ]) {
    const calls = [];
    const client = toolsClient(['mask_selection'],calls,({name}) => response(name === 'inspect_document' ?
      {...state,selection:[10,10,30,30]} : {...state,steps:[{name,layerId:7}]}));
    const {config,turns} = await provider(t, (_turn,n) => n === 1 || !approved ? edit('mask_selection',{layerId:7}) : done);
    const result = await runDesignAgent({prompt,config,client});
    assert.equal(result.status,approved ? 'completed' : 'stopped',result.message);
    assert.equal(calls.some(c => c.name === 'mask_selection'),approved);
    assert.equal(turns[0].tools.some(c => c.name === 'mask_selection'),approved);
  }
});

test('local font questions require a query receipt in both modes and grant no edits', async t => {
  const fonts = Array.from({length:40},(_,i) => ({postScriptName:'Fixture-PostScript-Font-' + i,
    family:'Fixture family ' + i,style:'Regular',name:'Fixture font ' + i}));
  for (const intent of ['execute','advise']) {
    const calls = [];
    const session = createAgentSession({major:27,initial:state,intent,useExternal:false,signal:new AbortController().signal,
      photoshop:{async listPhotoshopFonts(args) {calls.push(args);return {count:40,totalInstalled:40,fonts};}}});
    const {config,turns} = await provider(t, (turn,n) => {
      if (n === 1) return {type:'done',message:'猜测字体为 Imaginary。'};
      if (n === 2) return {...edit('list_fonts',{}),design:{route:'native',direction:'查询本机字体'}};
      assert.match(turn.latestResult,/Fixture-PostScript-Font-39/);
      return {type:'done',message:'包括 Fixture-PostScript-Font-39。'};
    });
    const result = await runDesignAgent({prompt:'列出本机可用字体',intent,client:session,config});
    assert.equal(result.status,'completed',result.message);
    assert.equal(calls.length,1);
    assert.match(turns[1].correction,/先用 list_fonts/);
    assert.ok(turns.every(turn => turn.tools.every(tool => ['inspect_document','list_fonts'].includes(tool.name))));
    assert.deepEqual(result.steps.filter(row => row.tool !== 'design_brief').map(row => row.tool),['inspect_document','list_fonts']);
  }
});

test('font lookup can precede a native text write without satisfying the write on its own', async t => {
  const calls = [];
  const {config} = await provider(t,(_turn,n) => n === 1 ? edit('list_fonts',{}) : n === 2 ? done :
    n === 3 ? edit('create_text',{text:'标题',font:'Fixture-Regular'}) : done);
  const client = toolsClient(['list_fonts','create_text'],calls,({name}) => response(name === 'inspect_document' ? state :
    name === 'list_fonts' ? {count:1,fonts:[{postScriptName:'Fixture-Regular'}]} : {layerId:18}));
  const result = await runDesignAgent({prompt:'先查字体，然后添加标题',config,client});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls.map(c => c.name),['inspect_document','list_fonts','create_text']);
});

test('an explicit type-size restriction survives clipping and the final response explains overflow', async t => {
  const title = {id:7,name:'标题',kind:'text',text:'旧'};
  const doc = {...state,width:200,height:100,layers:[title]};
  for (const [tool,sizeArg,idArg] of [['edit_text','size','layerId'],['photoshop_edit_text_advanced','size_pt','layer_id']]) {
    const calls = [];
    const {config,turns} = await provider(t,(_turn,n) => n === 1 ? edit(tool,{[idArg]:7,text:'新标题'}) :
      n === 2 ? edit(tool,{[idArg]:7,[sizeArg]:12}) : {type:'done',message:'已改文案。'});
    const client = toolsClient([tool],calls,({name}) => response(name === 'inspect_document' ? doc :
      {...doc,steps:[{name,layerId:7,text:{contents:'新标题'},bounds:[0,10,215,80]}]}));
    const result = await runDesignAgent({prompt:'把标题「旧」改成「新标题」，字号不变',config,client});
    assert.equal(result.status,'completed',result.message);
    assert.equal(calls.length,2);
    assert.match(turns[2].correction,/保留原字号/);
    assert.match(result.message,/保留原字号.*右侧 15 px/s);
  }
});

test('specified finishes must match operation, direction and layer, including composite layouts', () => {
  const layer = {id:7,name:'标题'};
  const prior = {...state,activeLayer:layer,layers:[layer,{id:9,name:'角标'}]};
  const checks = [
    ['给图层 7 加投影','apply_layer_style',{layerId:7,clear:true},false],
    ['给图层 7 加投影','apply_layer_style',{layerId:7,stroke:{color:'#fff',width:1}},false],
    ['给图层 7 加投影','apply_layer_style',{layerId:9,dropShadow:{}},false],
    ['给图层 7 加投影','apply_layer_style',{layerId:7,dropShadow:{}},true],
    ['给图层「标题」加外发光','apply_layer_style',{layerId:9,outerGlow:{color:'#fff',size:8}},false],
    ['给图层「标题」加外发光','apply_layer_style',{layerId:7,outerGlow:{color:'#fff',size:8}},true],
    ['按选区建立蒙版','set_layer',{clipped:true},false],
    ['按选区建立蒙版','set_layer',{clipped:false},false],
    ['按选区建立蒙版','photoshop_set_mask_properties',{layer_id:7,enabled:true},false],
    ['按选区建立蒙版','mask_selection',{layerId:7},true],
    ['建立剪贴蒙版','set_layer',{clipped:false},false],
    ['建立剪贴蒙版','set_layer',{clipped:true},true],
    ['解除剪贴蒙版','set_layer',{clipped:false},true],
    ['调整蒙版羽化','photoshop_set_mask_properties',{layer_id:7,feather_px:6},true],
    ['清除图层样式','apply_layer_style',{clear:true},true],
    ['添加描边','create_shape',{strokeWidth:2},true],
    ['添加描边','compose_layout',{layers:[{kind:'ellipse',strokeColor:'#ffffff',strokeWidth:2}]},true],
    ['添加投影','compose_layout',{layers:[{kind:'ellipse',strokeColor:'#ffffff',strokeWidth:2}]},false]
  ];
  for (const [instruction,name,args,accepted] of checks) {
    const intent = userIntent('生成一张海报，然后' + instruction);
    const plan = designFor({design:{route:'generate',direction:instruction}},intent);
    const receipts = designReceipts(), id = args.layerId ?? args.layer_id ?? 7;
    const step = {name:name === 'compose_layout' ? 'create_shape' : name,layerId:id,layerName:prior.layers.find(l => l.id === id)?.name};
    recordNativeReceipt(receipts,name,args,{steps:[step]},prior);
    assert.equal(!deliveryIssue(plan,2,1,receipts),accepted,JSON.stringify([instruction,name,args]));
  }
  const receipts = designReceipts();
  const plan = designFor({design:{route:'native',direction:'投影'}},userIntent('给图层 7 加投影'));
  for (const args of [{dropShadow:{}},{clear:true}]) recordNativeReceipt(receipts,'apply_layer_style',args,{layerId:7},prior);
  assert.match(deliveryIssue(plan,2,0,receipts),/投影/);
});

test('an opposite or wrong-layer style is blocked before Photoshop receives it', async t => {
  const calls = [];
  const {config} = await provider(t,(_turn,n) => n === 1 ? edit('apply_layer_style',{layerId:9,dropShadow:{}}) :
    n === 2 ? edit('apply_layer_style',{layerId:7,dropShadow:{}}) : done);
  const client = toolsClient(['apply_layer_style'],calls,({name,arguments:args}) => response(name === 'inspect_document' ?
    {...state,layers:[{id:7,name:'标题'},{id:9,name:'角标'}]} : {layerId:args.layerId}));
  const result = await runDesignAgent({prompt:'给图层 7 加投影',client,config});
  assert.equal(result.status,'completed',result.message);
  assert.deepEqual(calls.slice(1).map(call => call.arguments),[{layerId:7,dropShadow:{}}]);
});

test('compound edits cannot alter effects or layer properties protected by the request', async t => {
  const stroke = {color:'#FF0000',width:24}, dropShadow = {opacity:45};
  const cases = [
    ['只给图层 ID 7 添加投影，保留原来的绿色描边','apply_layer_style',{dropShadow,stroke},{dropShadow}],
    ['只解除图层 ID 7 的剪贴蒙版，其他不要动','set_layer',{clipped:false,visible:false},{clipped:false}],
    ['给图层 ID 7 添加投影和描边','apply_layer_style',null,{dropShadow,stroke}]
  ];
  for (const [prompt,name,extra,requested] of cases) {
    const calls = [], good = {layerId:7,...requested}, bad = {layerId:7,...extra};
    const {config} = await provider(t,(_turn,n) => extra && n === 1 ? edit(name,bad) :
      n === (extra ? 2 : 1) ? edit(name,good) : done);
    const client = toolsClient([name],calls,() => response({...state,layerId:7}));
    const result = await runDesignAgent({prompt,config,client});
    assert.equal(result.status,'completed',result.message);
    assert.deepEqual(calls.filter(c => c.name === name).map(c => c.arguments),[good]);
    if (extra) {
      const plan = designFor({design:{route:'native',direction:prompt}},userIntent(prompt));
      const receipts = designReceipts();
      recordNativeReceipt(receipts,name,bad,{layerId:7},state);
      assert.ok(deliveryIssue(plan,1,0,receipts));
    }
  }
});

test('native and selection-only JPEG delivery writes exactly once and accepts the host receipt without steps', async t => {
  const initial = {...state,major:27,pid:1,processStart:'fixture',historyId:1,selection:[10,10,40,40]};
  const fixture = Buffer.from([0xff,0xd8,0xff,0xd9]);
  for (const {localEdit,explicitPlan} of [
    {localEdit:false,explicitPlan:true}, {localEdit:false,explicitPlan:false}, {localEdit:true,explicitPlan:true}
  ]) {
    const work = fileURLToPath(new URL('../work/', import.meta.url));
    await mkdir(work, {recursive:true});
    const folder = await mkdtemp(join(work, 'agent-export-'));
    t.after(() => rm(folder,{recursive:true,force:true}));
    const calls = [];
    let active = initial;
    const session = createAgentSession({major:27,initial,useExternal:false,exportFolder:async () => folder,
      signal:new AbortController().signal,jobs:{saveAgentComposite:async () => ({id:'fixture',message:'saved'})},photoshop:{
        async inspectAgentDocument() {return active;},
        async applyAgentSteps({steps}) {
          calls.push(steps[0].name);
          active = {...initial,historyId:2,steps:[{name:steps[0].name,layerId:7}]};
          return active;
        },
        async exportPhotoshopDocument({target,format,outputPath}) {
          assert.equal(target.historyId,active.historyId);
          calls.push('export-' + format);
          await writeFile(outputPath,fixture);
          return {documentId:initial.documentId,format,width:800,height:800,outputPath};
        }
      }});
    const {config} = await provider(t,(_turn,n) => {
      if (localEdit && n === 1) return edit('adjust_brightness_contrast',{brightness:8,contrast:0});
      const sequence = n - (localEdit ? 1 : 0);
      const plan = explicitPlan ? {design:{route:'native',direction:'导出成品'}} : {};
      if (sequence === 1) return {...edit('export_document',{format:'png'}),...plan};
      if (sequence === 2) return {...edit('export_document',{format:'jpeg'}),...plan};
      return done;
    });
    const prompt = localEdit ? '只处理选区，增加亮度，然后导出 JPEG' : '把当前画布导出成 JPEG 文件';
    const result = await runDesignAgent({prompt,config,client:session});
    assert.equal(result.status,'completed',result.message);
    assert.deepEqual(calls,localEdit ? ['adjust_brightness_contrast','export-jpeg'] : ['export-jpeg']);
    const files = await readdir(folder);
    assert.equal(files.length,1);
    assert.match(files[0],/\.jpg$/i);
    assert.deepEqual(await readFile(join(folder,files[0])),fixture);
  }
});

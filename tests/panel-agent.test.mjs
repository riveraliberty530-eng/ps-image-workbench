import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = (await Promise.all(['panel-ime.js', 'panel-agent.js'].map(
  name => readFile(new URL('../ui/' + name, import.meta.url), 'utf8')
))).join('\n');
const html = await readFile(new URL('../ui/panel.html', import.meta.url), 'utf8');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.dataset = {};
    this.children = [];
    this.value = '';
    this.checked = false;
    this.text = '';
  }
  set textContent(value) { this.children = []; this.text = value; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  appendChild(child) { this.children.push(child); }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(type, callback) { this['on' + type] = callback; }
  querySelectorAll(tag) {
    return this.children.flatMap(child => (child.tag === tag ? [child] : []).concat(child.querySelectorAll(tag)));
  }
  focus() {}
}
const storage = () => ({
  getItem(key) { return this[key] || null; },
  setItem(key, value) { this[key] = value; },
  removeItem(key) { delete this[key]; }
});

function panel(api, { localStorage = storage(), sessionStorage = storage(), clipboard, readReference, openResult, consent = true } = {}) {
  const inputs = new Map(Array.from(html.matchAll(/id="(agent[-\w]*)"/g), ([, id]) => [id, new Element('div')]));
  const el = id => {
    assert(inputs.has(id), 'The panel is missing ' + id);
    return inputs.get(id);
  };
  let timer;
  const create = runInNewContext(script + '\ncreatePanelAgent', {
    document: {createElement: tag => new Element(tag)}, localStorage, sessionStorage, navigator: { clipboard }, URL,
    setTimeout: fn => { timer = fn; return 1; }, clearTimeout: () => { timer = null; }
  });
  const state = { user: 'tester', slot: '1', slotName: '配置一', major: 27, ready: true, model: 'qa-text' };
  const controller = create({ el, api, newRequestId: randomUUID, context: () => state, openSettings() {}, readReference, openResult });
  controller.update();
  controller.show(true);
  function allowTextService() {
    el('agent-data-consent').checked = true;
    el('agent-data-consent').onchange();
  }
  if (consent) allowTextService();
  return {
    el, state, controller,
    async tick() { assert(timer); await timer(); },
    async submit(prompt) {
      if (consent) allowTextService();
      el('agent-prompt').value = prompt;
      el('agent-prompt').oninput();
      return el('agent-form').onsubmit({preventDefault() {}});
    }
  };
}

test('Agent waits for text-service consent again when the destination changes', async () => {
  const sent = [];
  const ui = panel(async (path, method, body) => {
    if (path.endsWith('/capabilities')) return {};
    sent.push(body);
    return {run:{id:body.requestId, status:'completed'}};
  }, {consent:false});
  ui.state.textService = 'https://first.example/v1';
  await ui.submit('请给排版建议');
  assert.equal(sent.length, 0);
  assert.match(ui.el('agent-data-scope').textContent, /first\.example.*文档名、图层名和文字图层内容/);
  ui.el('agent-data-consent').checked = true;
  ui.el('agent-data-consent').onchange();
  await ui.submit('请给排版建议');
  assert.equal(sent.length, 1);
  ui.state.textService = 'https://second.example/v1';
  await ui.submit('请再给一个方案');
  assert.equal(sent.length, 1);
  assert.equal(ui.el('agent-data-consent').checked, false);
  assert.match(ui.el('agent-data-scope').textContent, /second\.example/);
});

test('recover the accepted Agent turn after a lost submission response without repeating Photoshop operations', async () => {
  const requests = [], shared = { localStorage: storage() };
  let id;
  async function api(path, method, body) {
    if (path === '/api/agent/capabilities') return {externalAvailable: true};
    requests.push({path, method, body});
    if (path === '/api/agent/runs') {
      id = body.requestId;
      throw Error('连接中断');
    }
    assert.equal(path, '/api/agent/runs/' + id);
    return {run: {id, conversationId: 'thread', status: 'completed', reply: '已提亮画面。'}};
  }
  const first = panel(api, shared);
  await first.submit('提亮画面');
  assert.equal(first.el('agent-reconnect').hidden, false);
  assert.equal(requests[0].body.includePreview, false);
  assert.equal(requests[0].body.useExternal, true);
  // Closing the CEP window clears sessionStorage. Only the original run ID is persisted.
  const reopened = panel(api, shared);
  await reopened.tick();
  assert.match(reopened.el('agent-log').textContent, /已提亮画面/);
  assert.equal(requests.filter(r => r.method === 'POST').length, 1);
  assert.equal(shared.localStorage.getItem('pswb-agent-tester:1:27:active'), null);
});

test('bundled tools default on and remember an explicit choice across reloads for each account, preset and host', async () => {
  const shared = {localStorage:storage()}, submitted = [];
  let capability = {bundledAvailable:true, externalAvailable:false};
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function api(path, method, body) {
    if (path.endsWith('/capabilities')) return capability;
    submitted.push(body);
    return {run:{id:body.requestId, status:'completed'}};
  }
  const original = panel(api, shared);
  await original.submit('使用增强曲线');
  assert.equal(submitted[0].useExternal, true);
  assert.match(html, /使用内置 Photoshop 增强工具/);
  original.el('agent-external').checked = false;
  original.el('agent-external').onchange();
  original.controller.show(false);
  original.controller.show(true);
  await settle();
  assert.equal(original.el('agent-external').checked, false);

  const reopened = panel(api, shared);
  await reopened.submit('沿用上次关闭的设置');
  assert.equal(submitted[1].useExternal, false);
  reopened.state.slot = '2';
  reopened.controller.update();
  await settle();
  assert.equal(reopened.el('agent-external').checked, true);
  reopened.state.slot = '1';
  reopened.state.user = 'another-user';
  reopened.controller.update();
  await settle();
  assert.equal(reopened.el('agent-external').checked, true);

  reopened.state.user = 'tester';
  reopened.controller.update();
  await settle();
  assert.equal(reopened.el('agent-external').checked, false);
  reopened.state.major = 21;
  reopened.controller.update();
  assert.equal(reopened.el('agent-external-row').hidden, true);
  await reopened.submit('使用基础工具');
  assert.equal(submitted[2].useExternal, false);
  reopened.state.major = 27;
  capability = {bundledAvailable:false, externalAvailable:true};
  reopened.controller.update();
  await settle();
  assert.equal(reopened.el('agent-external-row').hidden, true);
});

test('an old capability response cannot enable tools or submit a pending instruction in a different host', async () => {
  let resolveCaps, requests = 0;
  const ready = new Promise(resolve => { resolveCaps = resolve; });
  const ui = panel(async (path, method, body) => {
    if (path.endsWith('capabilities')) return ready;
    requests++;
    return {run:{id:body.requestId, status:'completed'}};
  });
  const pending = ui.submit('给当前文档增加参考线');
  ui.state.major = 21;
  ui.controller.update();
  resolveCaps({bundledAvailable:true});
  await pending;
  assert.equal(ui.el('agent-external-row').hidden, true);
  assert.equal(ui.el('agent-external').checked, false);
  assert.equal(requests, 0);
});

test('Agent can stop, follow up in the same conversation, and start a new one', async () => {
  const payloads = [];
  let run;
  const panelUi = panel(async (path, method, body) => {
    if (path === '/api/agent/capabilities') return {externalAvailable: true};
    if (path === '/api/agent/runs') {
      payloads.push(body);
      run = {id: body.requestId, status: 'running', conversationId: 'conversation', steps: []};
    } else if (path.endsWith('/cancel')) {
      assert.equal(method, 'POST');
      run.status = 'stopped';
    } else {
      assert.equal(path, '/api/agent/runs/' + run.id);
      run.steps = [{tool: 'inspect_document', status: 'completed', detail: '4 个图层'}];
    }
    return {run: {...run}};
  });
  const {el, submit, tick} = panelUi;
  await submit('检查图层');
  assert.equal(el('agent-stop').disabled, false);
  await submit('不应重复发送');
  assert.equal(payloads.length, 1);
  await el('agent-stop').onclick();
  await tick();
  assert.match(el('agent-log').textContent, /4 个图层/);
  assert.equal(el('agent-new').disabled, false);
  el('agent-preview').checked = true;
  el('agent-external').checked = true;
  await submit('添加标题');
  assert.equal(payloads[1].conversationId, 'conversation');
  assert.equal(payloads[1].includePreview, true);
  assert.equal(payloads[1].useExternal, true);
  run.status = 'completed';
  await tick();
  el('agent-new').onclick();
  assert.equal(el('agent-log').textContent, '');
  await submit('新建文档');
  assert.equal(payloads[2].conversationId, undefined);
});

test('the Agent distinguishes a draft prompt from the exact sent prompt and opens the composed result', async () => {
  const prompt = '保留商标原样。\n' + '背光下的玻璃瓶身。'.repeat(100);
  const brief = { tool: 'design_brief', status: 'completed', detail: '正方形酒瓶广告，左侧给标题留白。' };
  const refined = { tool: 'refine_image_prompt', status: 'completed', detail: '已整理', imagePrompt: prompt };
  let run, copied, opened;
  const ui = panel(async (path, method, body) => {
    if (path.endsWith('capabilities')) return { externalAvailable: false };
    if (method === 'POST') run = { id: body.requestId, status: 'running', steps: [brief, refined] };
    return { run: { ...run, steps: run.steps.slice() } };
  }, { clipboard: { writeText: async value => { copied = value; } }, openResult: id => { opened = id; } });
  await ui.submit('生成酒瓶广告');
  const log = ui.el('agent-log');
  assert.match(log.textContent, /拟用生图提示词/);
  assert.doesNotMatch(log.textContent, /实际生图提示词/);
  log.querySelectorAll('details')[0].open = true;
  run.status = 'completed';
  run.steps.push({ tool: 'generate_image', status: 'completed', imagePrompt: prompt, jobId: 'base' },
    { tool: 'review_design', status: 'skipped', detail: '本轮未启用预览。' },
    { tool: 'save_design_result', status: 'completed', jobId: 'composite' });
  await ui.tick();
  assert.equal(log.querySelectorAll('details')[0].open, true);
  assert.match(log.textContent, /成品复核 · 已跳过/);
  assert.match(log.textContent, /实际生图提示词/);
  assert.doesNotMatch(log.textContent, /拟用生图提示词/);
  const fields = log.querySelectorAll('textarea');
  assert.equal(fields.length, 1);
  assert.equal(fields[0].value, prompt);
  await log.querySelectorAll('button').find(button => button.textContent === '复制提示词').onclick();
  assert.equal(copied, prompt);
  log.querySelectorAll('button').find(button => button.textContent === '查看排版成品').onclick();
  assert.equal(opened, 'composite');
});

test('an Agent file reference belongs to one accepted turn and only its name enters browser history', async () => {
  const shared = { sessionStorage: storage(), localStorage: storage() };
  const image = { name: '瓶身.png', mime: 'image/png', data: 'PRIVATE_BASE64_FIXTURE' };
  const sent = [];
  const ui = panel(async (path, method, body) => {
    if (path.endsWith('capabilities')) return { externalAvailable: false };
    sent.push(body);
    if (sent.length === 1) throw Object.assign(Error('模型未配置'), { status: 400 });
    return { run: { id: body.requestId, status: 'completed' } };
  }, { ...shared, readReference: async file => file });
  ui.state.imageReady = true;
  const choose = file => ui.el('agent-ref-file').onchange({ target: { files: [file] } });
  await choose({ ...image, name: '原图.png' });
  ui.el('agent-ref-remove').onclick();
  assert.equal(ui.el('agent-ref-name').textContent, '');
  await choose({ ...image, name: '原图.png' });
  await choose(image);
  await ui.submit('按参考图做主图');
  assert.equal(ui.el('agent-ref-name').textContent, image.name);
  assert.equal(ui.el('agent-prompt').value, '按参考图做主图');
  await ui.submit('按参考图做主图');
  assert.equal(ui.el('agent-ref-name').textContent, '');
  await ui.submit('把标题改大');
  assert.deepEqual(sent[1].referenceFile, image);
  assert.equal(sent[1].includePreview, false);
  assert.equal(sent[2].referenceFile, undefined);
  assert.doesNotMatch(JSON.stringify(shared), /PRIVATE_BASE64_FIXTURE/);
  assert.doesNotMatch(ui.el('agent-log').textContent, /PRIVATE_BASE64_FIXTURE/);
});

test('advice needs explicit per-turn image access, sends once with Ctrl+Enter, and keeps its follow-up draft', async () => {
  const requests = [];
  let done;
  const wait = new Promise(resolve => { done = resolve; });
  const ui = panel(async (path, method, body) => {
    if (path.endsWith('capabilities')) return {bundledAvailable:true};
    requests.push(body);
    await wait;
    return {run:{id:body.requestId,conversationId:'same-design',status:'completed',intent:body.intent,reply:'先放大标题。'}};
  }, {readReference: async file => file});
  await new Promise(resolve => setImmediate(resolve));
  const {el} = ui, field = el('agent-prompt');
  el('agent-advise').onclick();
  const file = {name:'参考.png',mime:'image/png',data:'private'};
  await el('agent-ref-file').onchange({target:{files:[file]}});
  field.value = '点评版式'; field.oninput();
  const chord = {key:'Enter', ctrlKey:true, preventDefault() {}};
  for (const event of [{...chord,ctrlKey:false}, {...chord,isComposing:true}, {...chord,keyCode:229}, {...chord,repeat:true},chord]) {
    await field.onkeydown(event);
  }
  assert.equal(requests.length,0);
  assert.match(el('agent-ref-help').textContent,/允许文本模型/);
  el('agent-preview').checked = true; el('agent-preview').onchange();
  const sending = field.onkeydown(chord);
  field.value = '继续分析'; field.oninput();
  await field.onkeydown(chord);
  assert.equal(requests.length,1);
  assert.equal(requests[0].intent,'advise');
  assert.equal(requests[0].useExternal,false);
  assert.equal(requests[0].includePreview,true);
  assert.deepEqual(requests[0].referenceFile,file);
  done();
  await sending;
  assert.equal(el('agent-preview').checked,false);
  assert.equal(field.value,'继续分析');
  el('agent-new').onclick();
  assert.equal(field.value,'继续分析');
  el('agent-restore-chat').onclick();
  el('agent-execute').onclick();
  await field.onkeydown(chord);
  assert.equal(requests[1].intent,'execute');
  assert.equal(requests[1].referenceFile,undefined);
  assert.equal(requests[1].conversationId,'same-design');
});

test('local document checks work without a model, append findings without sending and isolate pending reports', async () => {
  const requests = [];
  let complete;
  const report = {document:{name:'商品海报',width:1200,height:900},layerCount:12,textCount:3,partial:true,
    summary:'发现 4 项需要复核。',findings:Array.from({length:4},(_,i) => ({
      layerName:'标题' + i,groupPath:['主图'],sampleText:'11.24 开展',message:'距离边缘 ' + i + ' px。'
    }))};
  const ui = panel(async (path, method, body) => {
    if (path.endsWith('capabilities')) return {};
    requests.push({path,method,body});
    return new Promise(resolve => { complete = resolve; });
  });
  ui.state.ready = false;
  ui.controller.update();
  const {el} = ui, field = el('agent-prompt');
  field.value = '保留品牌色'; field.oninput();
  const checking = el('agent-check').onclick();
  await el('agent-check').onclick();
  assert.equal(requests.length,1);
  assert.equal(requests[0].path,'/api/agent/preflight');
  assert.equal(requests[0].body.major,27);
  complete(report);
  await checking;
  const receipt = el('agent-check-result');
  assert.match(receipt.textContent,/商品海报/);
  assert.match(receipt.textContent,/主图 \/ 标题0/);
  assert.match(receipt.textContent,/当前文字「11.24 开展」/);
  assert.equal(receipt.querySelectorAll('details')[0].open,false);
  receipt.querySelectorAll('button').find(item => item.textContent.includes('带入草稿')).onclick();
  assert.match(field.value,/^保留品牌色\n.*商品海报[\s\S]*标题0/);
  assert.match(field.value,/11.24 开展/);
  assert.equal(requests.length,1);
  const stale = el('agent-check').onclick();
  ui.state.slot = '2'; ui.controller.update();
  complete(report);
  await stale;
  assert.equal(receipt.textContent,'');
  assert.equal(el('agent-check-status').textContent,'');
});

test('model lists and emphasis render as safe DOM while copy preserves the complete original', async () => {
  const raw = '先看整体。\n\n1. **标题落点**：左对齐。\n2. **排期**：<img src=x onerror=x>。\n\n- 留白充足。';
  const instruction = '请保留 **原文**。';
  let copied;
  const ui = panel(async (path, method, body) => path.endsWith('capabilities') ? {} : {run:{
    id:body.requestId,status:'completed',reply:raw,
    steps:[{tool:'review_design',status:'completed',detail:'1. **复核**：日期已更新。'}]
  }}, {clipboard:{writeText:async value=>{copied=value;}}});
  await ui.submit(instruction);
  const log=ui.el('agent-log');
  assert.deepEqual(log.querySelectorAll('strong').map(item=>item.textContent),['标题落点','排期','复核']);
  assert.equal(log.querySelectorAll('img').length,0);
  assert.match(log.textContent,/<img src=x onerror=x>/);
  assert.ok(log.textContent.includes(instruction));
  assert.equal(log.querySelectorAll('ul').length,1);
  assert.deepEqual(log.querySelectorAll('ol')[0].querySelectorAll('li').map(item=>item.value),[1,2]);
  await log.querySelectorAll('button').find(item=>item.textContent==='复制答复').onclick();
  assert.equal(copied,raw);
  await log.querySelectorAll('button').find(item=>item.textContent==='复制复核意见').onclick();
  assert.equal(copied,'1. **复核**：日期已更新。');
});

test('a failed Photoshop placement keeps the generated image job reachable', async () => {
  let opened;
  const ui = panel(async (path, method, body) => path.endsWith('capabilities') ? {} : {
    run: { id: body.requestId, status: 'stopped', steps: [{ tool: 'generate_image', status: 'failed',
      jobId: 'recoverable-output', detail: '图片已生成，目标画布已切换。' }] }
  }, { openResult: id => { opened = id; } });
  await ui.submit('生成广告');
  ui.el('agent-log').querySelectorAll('button').find(button => button.textContent === '查看图像任务').onclick();
  assert.equal(opened, 'recoverable-output');
});

test('common tasks append to an editable draft across turns, without sending it or overwriting later edits', async () => {
  const sent = [];
  const ui = panel(async (path, method, body) => {
    if (path.endsWith('capabilities')) return {};
    sent.push(body);
    return {run:{id:body.requestId,status:'completed',conversationId:'thread'}};
  });
  const {el} = ui, field = el('agent-prompt');
  field.maxLength = 6000;
  const choose = (text, disabled = false) => el('agent-examples').onclick({target:{
    closest: () => ({dataset:{example:text}, matches:() => disabled})
  }});
  field.value = '保留商标与尺寸。';
  field.oninput();
  choose('将当前图层居中。');
  assert.equal(field.value, '保留商标与尺寸。\n将当前图层居中。');
  assert.equal(el('agent-templates').open, false);
  assert.equal(sent.length, 0);
  el('agent-undo-template').onclick();
  assert.equal(field.value, '保留商标与尺寸。');
  assert.equal(el('agent-undo-template').hidden, true);
  await ui.submit(field.value);
  choose('核对标题排版。');
  assert.equal(field.value, '核对标题排版。');
  assert.equal(sent.length, 1);
  field.value += '文字必须可编辑。';
  field.oninput();
  el('agent-undo-template').onclick();
  assert.match(field.value, /可编辑。$/);
  field.value = '图'.repeat(5999);
  field.oninput();
  choose('将当前图层居中。');
  assert.equal(field.value.length, 5999);
  assert.match(el('agent-status').textContent, /字数上限/);
  assert.equal(el('agent-image-examples').disabled, true);
  choose('A', true);
  assert.equal(field.value.length, 5999);
});

test('the collapsed settings summarize the effective preview choice and describe image transfers', async () => {
  const ui = panel(async () => ({bundledAvailable:true}));
  ui.state.imageReady = true;
  ui.controller.update();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.el('agent-image-examples').disabled, false);
  assert.match(ui.el('agent-options-summary').textContent, /视觉复核关 · 增强工具开/);
  assert.match(ui.el('agent-images').textContent, /选区图像将发送给图像模型/);
  ui.el('agent-preview').checked = true;
  ui.el('agent-preview').onchange();
  assert.match(ui.el('agent-options-summary').textContent, /视觉复核开/);
  assert.match(ui.el('agent-images').textContent, /文本模型可接收画布预览和参考图/);
});

test('a review issue is visible immediately while the completed composite remains accessible', async () => {
  const issue = '右下角副标题碰到边缘，向左移动 30 像素。';
  let opened;
  const ui = panel(async (path, method, body) => path.endsWith('capabilities') ? {} : {
    run: { id: body.requestId, status: 'completed', steps: [
      { tool: 'review_design', status: 'needs_review', detail: '商品清晰，副标题留白不足。', issue },
      { tool: 'save_design_result', status: 'completed', jobId: 'poster' }
    ] }
  }, { openResult: id => { opened = id; } });
  await ui.submit('设计主图');
  const log = ui.el('agent-log');
  const warning = log.querySelectorAll('details').find(item => item.textContent.includes('复核发现问题'));
  assert.equal(warning.open, true);
  assert.ok(warning.textContent.includes(issue));
  assert.match(log.textContent, /已完成/);
  log.querySelectorAll('button').find(button => button.textContent === '查看排版成品').onclick();
  assert.equal(opened, 'poster');
});

test('recent history loads on demand, scopes delayed responses, and resumes legacy turns without posting the draft', async () => {
  const log = [], shared = {sessionStorage:storage()};
  let detail = async () => ({id:'saved', turns:[{status:'history',conversationId:'saved',prompt:'旧指令',reply:'旧答复'}]});
  const api = async (path,method,body) => {
    log.push({path,method,body});
    if (path.endsWith('capabilities')) return {};
    if (path.endsWith('/conversations')) return {conversations:[{id:'saved',title:'旧稿',documentName:'封面.psd'}]};
    if (path.endsWith('/conversations/saved')) return detail();
    return {run:{id:body.requestId,conversationId:'saved',status:'running'}};
  };
  const ui = panel(api,shared), {el} = ui;
  el('agent-prompt').value = '保留原来的草稿';
  el('agent-prompt').oninput();
  assert.equal(log.some(entry=>entry.path.includes('conversations')),false);
  await el('agent-history-toggle').onclick();
  const list = el('agent-history-list');
  assert.match(list.textContent,/封面.psd/);
  await list.querySelectorAll('button')[0].onclick();
  assert.equal(el('agent-history').hidden,true);
  assert.match(el('agent-log').textContent,/旧答复/);
  assert.equal(el('agent-prompt').value,'保留原来的草稿');
  assert.equal(log.some(entry=>entry.method==='POST'),false);
  await el('agent-history-toggle').onclick();
  detail = async () => {throw Error('无法读取');};
  await list.querySelectorAll('button')[0].onclick();
  assert.match(el('agent-history-status').textContent,/无法读取/);
  assert.match(el('agent-log').textContent,/旧答复/);
  let release;
  detail = () => new Promise(resolve => {release=resolve;});
  const stale = list.querySelectorAll('button')[0].onclick();
  ui.state.user = 'other'; ui.controller.update();
  release({id:'saved',turns:[{status:'history',conversationId:'saved',prompt:'旧指令',reply:'旧答复'}]});
  await stale;
  assert.equal(el('agent-log').textContent,'');
  const resumed = panel(api,shared);
  assert.match(resumed.el('agent-log').textContent,/旧答复/);
  await resumed.submit(resumed.el('agent-prompt').value);
  assert.equal(log.filter(entry=>entry.method==='POST').length,1);
  assert.equal(log.find(entry=>entry.method==='POST').body.conversationId,'saved');
  assert.equal(resumed.el('agent-history-toggle').disabled,true);
  await resumed.el('agent-history-toggle').onclick();
  assert.equal(resumed.el('agent-history').hidden,true);
});

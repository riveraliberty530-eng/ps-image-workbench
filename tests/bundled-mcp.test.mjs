import test from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { createAgentSession } from '../lib/panel-agent-session.mjs';
import { bundledPhotoshopMcpAvailable, embeddedTools } from '../lib/embedded/catalog.mjs';
import { createBundledMcpTransport, openBundledPhotoshopMcp } from '../lib/embedded/server.mjs';
import { photoshopHostSource } from '../lib/photoshop.mjs';

const pin = {major:27, pid:42, processStart:'start', documentId:12, activeLayerId:9, historyId:1};
const select = 'photoshop_select_polygon';
const points = {points:[[0,0],[10,0],[0,10]]};
function setup() {
  const calls = [];
  let state = {...pin};
  const photoshop = {
    async inspectAgentDocument() { return {...state}; },
    async applyAgentSteps({target, steps}) {
      assert.equal(target.historyId,state.historyId);
      assert.equal(target.documentId,state.documentId);
      calls.push(steps);
      state = {...state,historyId:state.historyId + 1, steps:steps.map(step => ({name:step.name,layerId:9}))};
      return state;
    }
  };
  return {calls, photoshop, state:() => state};
}

test('bundled server negotiates MCP and discovers exactly eleven named tools without an external install', async () => {
  const {photoshop} = setup();
  const wire = createBundledMcpTransport({major:27,target:pin,photoshop});
  let id = 0;
  const request = (method, params) => wire.dispatch({jsonrpc:'2.0', id:++id, method, params});
  assert.equal((await request('tools/list')).error.code, -32002);
  assert.deepEqual((await request('initialize', {protocolVersion:'2025-03-26'})).result.capabilities, {tools:{}});
  await wire.dispatch({jsonrpc:'2.0',method:'notifications/initialized'});
  const tools = (await request('tools/list')).result.tools;
  assert.equal(new Set(tools.map(tool => tool.name)).size,11);
  assert.ok(tools.every(tool => !Object.hasOwn(tool.inputSchema.properties,'document_id')));
  assert.equal((await request('shell/start')).error.code,-32601);
  const actual = await request('tools/call',{name:select,arguments:points});
  assert.equal(actual.result.structuredContent.historyId,2);
  assert.equal(JSON.parse(actual.result.content[0].text).steps[0].name,select);
  wire.close();
  await assert.rejects(request('tools/list'), {status:409});
});

test('static catalog, host, and family dispatcher match all eleven installed operations', async () => {
  const source = await photoshopHostSource(embeddedTools);
  const vm = createContext({});
  runInContext(source,vm);
  let selected;
  for (const [family,fn] of [['type','pswbTypeStep'],['retouch','pswbRetouchStep'],['geometry','pswbGeometryStep']]) {
    assert.equal(typeof vm[fn],'function');
    const original = vm[fn];
    vm[fn] = (_doc,name) => { selected = name; };
    const familyModule = await import('../lib/embedded/' + family + '.mjs');
    for (const tool of familyModule[family + 'Tools']) {
      vm.pswbAgentStep({}, {family, name:tool.name, arguments:{}}, {});
      assert.equal(selected,tool.name);
      assert.ok(source.includes("'" + tool.name + "'"));
    }
    vm[fn] = original;
  }
});

test('session lists bundled tools only for enabled 27.x documents and follows the last confirmed edit', async () => {
  for (const opts of [{major:21},{useExternal:false},{initial:{...pin,documentId:null}}]) {
    const client = createAgentSession({major:27,initial:pin,signal:new AbortController().signal,...opts});
    assert.equal((await client.listTools()).tools.some(tool => tool.name === select),false);
  }
  assert.equal(bundledPhotoshopMcpAvailable(27),true);
  const {photoshop,calls} = setup();
  const client = createAgentSession({major:27,initial:pin,photoshop,signal:new AbortController().signal});
  assert.equal((await client.listTools()).tools.filter(tool => tool.name.startsWith('photoshop_')).length,11);
  await client.callTool({name:select,arguments:points});
  await client.callTool({name:'set_layer',arguments:{opacity:80}});
  const last = await client.callTool({name:select,arguments:points});
  assert.equal(last.structuredContent.historyId,4);
  assert.deepEqual(calls.map(steps => steps[0].name),[select,'set_layer',select]);
  assert.deepEqual(client.target(),{...pin,historyId:4});
  client.close();
});

test('malformed coordinates, re-targeting, invalid overrides and unknown outcomes stop before a second write', async () => {
  let target = {...pin}, calls = 0;
  const mcp = await openBundledPhotoshopMcp({major:27,target,currentTarget:() => target,
    photoshop:{async applyAgentSteps() { calls++; throw Object.assign(new Error('receipt lost'), {unknown:true}); }}});
  for (const args of [{points:[[1],[2],[3]]},{...points,document_id:88},{...points,replace_existing:true}]) {
    await assert.rejects(mcp.callTool(select,args),{status:400});
  }
  await assert.rejects(mcp.callTool('photoshop_execute_native_actions',{}),{status:400});
  target = {...pin,documentId:77};
  await assert.rejects(mcp.callTool(select,points),{status:409});
  target = pin;
  await assert.rejects(mcp.callTool(select,points),{unknown:true});
  await assert.rejects(mcp.callTool(select,points),{status:409});
  assert.equal(calls,1);
});

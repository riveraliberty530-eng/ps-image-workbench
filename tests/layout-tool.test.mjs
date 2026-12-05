import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { agentTools } from '../lib/ps-agent-tools.mjs';
import { layoutTool, layoutSteps } from '../lib/layout-tool.mjs';

const card = {kind:'rectangle',name:'标题底色',x:40,y:60,width:700,height:155,color:'#FEEDAA'};
const headline = {kind:'text',name:'主标题',text:'好好生活\nNo. 08',font:'SourceHanSansSC-Bold',
  x:64,y:135,size:36,color:'#161616',align:'left'};
const jsx = await readFile(new URL('../lib/ps-host.jsx',import.meta.url),'utf8');

test('layout catalog and validation follow the same native text and shape definitions', () => {
  assert.equal(layoutTool.name,'compose_layout');
  assert.deepEqual(layoutTool.inputSchema.required,['layers']);
  const list = layoutTool.inputSchema.properties.layers;
  assert.equal(list.minItems,1);
  assert.equal(list.maxItems,20);
  const byKind = Object.fromEntries(list.items.oneOf.map(c => [c.properties.kind.enum[0], c]));
  assert.deepEqual(Object.keys(byKind).sort(), ['ellipse','gradient','rectangle','text']);
  const textNative = agentTools.find(row => row.name === 'create_text').inputSchema;
  const {kind: _tk, ...textProps} = byKind.text.properties;
  assert.deepEqual(textProps, textNative.properties);
  assert.deepEqual(byKind.text.required, ['kind', ...textNative.required]);
  const gradNative = agentTools.find(row => row.name === 'create_gradient_fill').inputSchema;
  const {kind: _gk, ...gradProps} = byKind.gradient.properties;
  assert.deepEqual(gradProps, gradNative.properties);
  assert.deepEqual(byKind.gradient.required, ['kind', ...gradNative.required]);
  assert.ok(list.items.oneOf.every(candidate => candidate.additionalProperties === false));
});

test('layout keeps native coordinates, exact copy, and bottom-to-top order while validating every row', () => {
  const steps = layoutSteps({layers:[card,headline]});
  const {kind:cardKind,...area} = card;
  const {kind:headlineKind,...type} = headline;
  assert.deepEqual(steps,[{name:'create_rectangle',arguments:area},{name:'create_text',arguments:type}]);
  const rounded = layoutSteps({layers:[{...card, radius:16}, {kind:'ellipse',name:'亮点',x:10,y:10,width:50,height:50,color:'#FF0000'}, {kind:'gradient',name:'压暗',startColor:'#000000',endColor:'#000000',startOpacity:60,endOpacity:0}]});
  assert.deepEqual(rounded.map(s => s.name), ['create_shape','create_shape','create_gradient_fill']);
  assert.equal(rounded[0].arguments.shape, 'roundedRectangle');
  assert.equal(rounded[1].arguments.shape, 'ellipse');
  assert.equal(layoutSteps({layers:Array(20).fill(card)}).length,20);
  for (const bad of [null, [], {}, {layers:[]}, {layers:Array(21).fill(headline)}, {layers:[card],title:'ignore'}]) {
    assert.throws(() => layoutSteps(bad), /layers/);
  }
  for (const invalid of [null, {}, {kind:'__proto__'}, {kind:'set_layer'}, {...card,kind:'text'},
    {...card,width:0}, {...headline,font:''}, {...headline,color:'white'}, {...headline,layerId:12}]) {
    assert.throws(() => layoutSteps({layers:[card,invalid]}), /第 2 层/);
  }
});

// Exercise the shipping JSX transaction and receipt handlers using a small
// history adapter. No desktop, fonts or user document are required for the test.
function host({failedAt, rollbackFails = false, receiptFails = false} = {}) {
  let state = {layers:[]};
  let historyCalls = 0;
  const context = {app:{}, $:{global:{}}};
  runInNewContext(jsx,context);
  const doc = {id:7,activeLayer:{id:14},
    get activeHistoryState() {return state;},
    set activeHistoryState(before) {
      if (rollbackFails) throw Error('history unavailable');
      state = before;
    },
    suspendHistory(_name,callback) {
      assert.equal(callback,'$.global.__pswbOperation()');
      historyCalls++;
      state = {layers:[...state.layers]};
      context.$.global.__pswbOperation();
    }
  };
  context.pswbAgentStep = (_,step) => {
    if (state.layers.length === failedAt) throw Error('font unavailable');
    state.layers.push(step.arguments.name);
    return {name:step.name, layerId:40+state.layers.length, layerName:step.arguments.name};
  };
  context.pswbHistory = () => {
    if (receiptFails && historyCalls) throw Error('receipt unavailable');
    return {id:historyCalls ? 16 : 15};
  };
  const request = {target:{documentId:7,activeLayerId:14,historyId:15},steps:layoutSteps({layers:[card,headline]})};
  return {run:() => context.pswbAgentApply(doc,request), get layers(){return state.layers;},get transactions(){return historyCalls;}};
}

test('host commits the entire layout in one history state and rolls back a known failure in a later row', () => {
  const success = host();
  assert.equal(success.run().steps.length,2);
  assert.deepEqual(success.layers,[card.name,headline.name]);
  assert.equal(success.transactions,1);
  const failed = host({failedAt:1});
  assert.throws(() => failed.run(),{rolledBack:true,message:'font unavailable'});
  assert.deepEqual(failed.layers,[]);
  assert.equal(failed.transactions,1);
});

test('host marks a lost receipt or failed rollback as an unknown outcome', () => {
  const committed = host({receiptFails:true});
  assert.throws(() => committed.run(),{uncertain:true,message:'receipt unavailable'});
  assert.deepEqual(committed.layers,[card.name,headline.name]);
  const partial = host({failedAt:1,rollbackFails:true});
  assert.throws(() => partial.run(),{uncertain:true,code:'photoshop_unknown'});
  assert.deepEqual(partial.layers,[card.name]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { agentTools, validateAgentStep } from '../lib/ps-agent-tools.mjs';
import { applyAgentSteps, inspectAgentDocument } from '../lib/photoshop.mjs';

const jsx = await readFile(new URL('../lib/ps-host.jsx',import.meta.url),'utf8');
const pin = {major:21,pid:42,processStart:'first',documentId:7,historyId:8,activeLayerId:9};
function host(overrides = {}) {
  const context = {app:{version:'21.0',preferences:{},documents:[],displayDialogs:'all'},
    Units:{PIXELS:'px'},TypeUnits:{POINTS:'pt'},DialogModes:{NO:'no'},...overrides};
  runInNewContext(jsx,context);
  return context;
}
function step(name,args = {}) { return {name,arguments:args}; }

test('published Photoshop tools reject unknown fields and invalid edits before starting the bridge', async () => {
  assert.equal(new Set(agentTools.map(tool => tool.name)).size,agentTools.length);
  assert.deepEqual(validateAgentStep(step('create_text',{text:'主标题',x:12,y:48,size:24,color:'#AaCC33'})),
    step('create_text',{text:'主标题',x:12,y:48,size:24,color:'#AaCC33'}));
  for (const invalid of [
    step('eval',{code:'void 0'}),step('create_text',{text:'无位置'}),
    step('group_layers',{name:'组',layerIds:[2,2]}),
    step('set_layer',{layerId:2}),step('set_layer',{opacity:105}),step('set_layer',{path:'ignored'}),
    step('smart_filter',{radius:3,filter:'gaussianBlur',threshold:1}),
    step('align_layer',{reference:'canvas'}),step('align_layer',{horizontal:'center'}),
    step('align_layer',{horizontal:'right',reference:'guess'}),
    step('adjust_hue_saturation',{hue:12,lightness:0,saturation:0,clipToLayer:'true'}),
    step('create_document',{name:'大',width:30000,height:30000}),step('inspect_document',{includePreview:'1'}),
    step('select_region',{shape:'ellipse',x:5,width:10,height:10}),step('select_region',{shape:'clear',x:5})
  ]) await assert.rejects(applyAgentSteps({major:21,target:pin,steps:[invalid]}));
  await assert.rejects(applyAgentSteps({major:21,target:pin,steps:[step('inspect_document')]}),{code:'photoshop_agent_steps'});
  await assert.rejects(applyAgentSteps({major:21,target:pin,steps:[
    step('create_document',{name:'new',width:64,height:64}),step('set_layer',{opacity:75})
  ]}),{code:'photoshop_agent_steps'});
  await assert.rejects(inspectAgentDocument({major:27,target:pin}),{code:'photoshop_version'});
  await assert.rejects(applyAgentSteps({major:21,target:{...pin,pid:0},steps:[]}),{code:'photoshop_missing_host'});
});

test('aligns the whole layer from pixel bounds and restores the original feathered selection', () => {
  const context = host(), px = n => ({as:() => n});
  context.pswbPx = n => n;
  const bounds = [4,15,14,32], original = {box:[20,12,45,45],alpha:[0,19,203,255]};
  let selection = original, backup, moves = 0;
  const layer = {id:31,name:'标题',typename:'ArtLayer',linkedLayers:[],get bounds(){return bounds.map(px);},
    translate(dx,dy) {
      assert.equal(selection,null);
      moves++;
      bounds[0] += dx; bounds[2] += dx; bounds[1] += dy; bounds[3] += dy;
    }};
  const rgb = [{name:'Red',kind:'component'},{name:'Green',kind:'component'},{name:'Blue',kind:'component'}];
  const doc = {typename:'Document',width:px(65),height:px(100),activeLayer:layer,activeChannels:rgb,componentChannels:rgb,
    channels:{add(){return backup = {remove(){backup = null;}};}},
    selection:{
      get bounds(){if (!selection) throw Error('empty'); return selection.box.map(px);},
      store(channel){channel.selection = selection;},
      deselect(){selection = null;},load(channel){selection = channel.selection;}
    }};
  layer.parent = doc;
  context.pswbSelectLayer = id => assert.equal(id,31);
  for (const [args,expected] of [
    [{reference:'selection',horizontal:'right',vertical:'bottom'},[35,28,45,45]],
    [{reference:'canvas',horizontal:'center'},[28,28,38,45]],
    [{reference:'canvas',vertical:'top'},[28,0,38,17]]
  ]) {
    const out = context.pswbAgentStep(doc,validateAgentStep(step('align_layer',{layerId:31,...args})),{});
    assert.deepEqual(Array.from(out.bounds),expected);
    assert.equal(out.reference,args.reference);
    assert.equal(out.layerId,31);
    assert.equal(selection,original);
    assert.equal(backup,null);
  }
  assert.equal(moves,3);
  doc.activeChannels = [{name:'Alpha 1',kind:'mask'}];
  assert.throws(() => context.pswbAgentStep(doc,step('align_layer',{reference:'canvas',vertical:'top'}),{}),
    {code:'photoshop_channel_target'});
  assert.throws(() => context.pswbAgentCheckComponentChannels({get activeChannels(){throw Error('Get is unavailable');}}),
    {code:'photoshop_channel_target'});
  doc.activeChannels = rgb;
  selection = null;
  assert.throws(() => context.pswbAgentAlign(doc,layer,{reference:'selection',horizontal:'left'}),{code:'photoshop_no_selection'});
  layer.parent = {typename:'LayerSet',allLocked:true,parent:doc};
  assert.throws(() => context.pswbAgentAlign(doc,layer,{reference:'canvas',horizontal:'left'}),{code:'photoshop_align_locked'});
  layer.parent = doc;
  layer.linkedLayers = [{}];
  assert.throws(() => context.pswbAgentAlign(doc,layer,{reference:'canvas',horizontal:'left'}),{code:'photoshop_align_linked'});
  layer.linkedLayers = [];
  bounds[0] = bounds[2];
  assert.throws(() => context.pswbAgentAlign(doc,layer,{reference:'canvas',horizontal:'left'}),{code:'photoshop_align_empty'});
  assert.equal(moves,3);
});

test('scoped adjustments verify the exact clipping base and refuse a clipped member, group or adjustment layer', () => {
  class Descriptor {
    putInteger(){} putBoolean(key,value){this[key] = value;} putObject(){} putList(){}
  }
  const context = host({ActionDescriptor:Descriptor,ActionList:Descriptor,stringIDToTypeID:n=>n,charIDToTypeID:n=>n,
    LayerKind:{NORMAL:'pixel',SMARTOBJECT:'smart',TEXT:'text',SOLIDFILL:'shape',GRADIENTFILL:'gradient',PATTERNFILL:'pattern'}});
  const base = {id:11,name:'商品',kind:'pixel',typename:'ArtLayer',grouped:false};
  const other = {id:12,name:'高光',grouped:true};
  const parent = {layers:[other,base]};
  base.parent = parent;
  const colorChannel = {name:'Gray',kind:'component'};
  const doc = {activeLayer:base,activeChannels:[colorChannel],componentChannels:[colorChannel]};
  let creations = 0, insertIndex = 1, newLayer;
  context.pswbAgentMake = (_doc,kind,details) => {
    assert.equal(kind,'adjustmentLayer'); assert.equal(details.group,true);
    newLayer = {id:24,name:'亮度',grouped:false};
    parent.layers.splice(insertIndex,0,newLayer);
    doc.activeChannels = [{name:'Adjustment mask',kind:'mask'}];
    creations++;
    return doc.activeLayer = newLayer;
  };
  context.pswbSelectLayer = id => {doc.activeLayer = parent.layers.find(layer => layer.id === id);};
  for (const [name,args] of [
    ['adjust_brightness_contrast',{brightness:10,contrast:0}],['adjust_hue_saturation',{hue:10,saturation:0,lightness:0}]
  ]) {
    parent.layers = [other,base];
    const result = context.pswbAgentStep(doc,validateAgentStep(step(name,{layerId:11,clipToLayer:true,...args})),{});
    assert.equal(result.clippedToLayerId,base.id); assert.equal(result.layerId,newLayer.id);
    assert.equal(newLayer.grouped,true); assert.equal(other.grouped,true);
    assert.deepEqual(doc.activeChannels,doc.componentChannels);
    assert.deepEqual(parent.layers,[other,newLayer,base]);
  }
  for (const unsupported of [{...base,grouped:true},{...base,typename:'LayerSet'},{...base,kind:'brightness'}]) {
    doc.activeLayer = unsupported;
    assert.throws(() => context.pswbAgentAdjustment(doc,'adjust_brightness_contrast',{clipToLayer:true}),{code:'photoshop_clip_base'});
  }
  assert.equal(creations,2);
  parent.layers = [other,base]; doc.activeLayer = base; insertIndex = 0;
  assert.throws(() => context.pswbAgentAdjustment(doc,'adjust_brightness_contrast',{clipToLayer:true}),{code:'photoshop_clip_base'});
  context.pswbAgentMake = (_doc,_kind,details) => {
    assert.equal(details.group,undefined);
    return {id:25,grouped:false};
  };
  for (const options of [{},{clipToLayer:false}]) {
    doc.activeLayer = {...base,kind:'brightness',grouped:true};
    const globalAdjustment = context.pswbAgentAdjustment(doc,'adjust_brightness_contrast',{brightness:10,contrast:0,...options});
    assert.equal(globalAdjustment.grouped,false);
  }
});

test('selection tool clears an existing region and refuses out-of-canvas geometry before Photoshop changes it', () => {
  const context = host();
  let selection = [2,3,10,10];
  context.pswbSelection = () => selection;
  const doc = {width:{as:()=>30},height:{as:()=>40},selection:{deselect(){selection = null;}}};
  assert.throws(() => context.pswbAgentSelectRegion(doc,{shape:'ellipse',x:25,y:0,width:10,height:10}),
    {code:'photoshop_invalid_bounds'});
  assert.deepEqual(selection,[2,3,10,10]);
  assert.equal(context.pswbAgentSelectRegion(doc,{shape:'clear'}),null);
  assert.equal(selection,null);
});

test('host refuses stale document, active layer or history before any write or photo import', () => {
  const context = host(), doc = {id:7,activeLayer:{id:9}};
  context.app.documents = [doc];
  context.app.activeDocument = doc;
  context.pswbHistory = () => ({id:8});
  context.pswbOpenResult = () => assert.fail('unexpected import');
  context.pswbMutate = () => assert.fail('unexpected edit');
  for (const change of [{documentId:5},{historyId:6},{activeLayerId:7}]) {
    for (const action of ['agentApply','open','apply','agentInspect']) {
      const reply = JSON.parse(context.pswbRun({action,target:{...pin,...change},expectedMajor:21,steps:[step('set_layer',{opacity:25})]}));
      assert.equal(reply.code,'photoshop_target_changed');
    }
  }
  assert.equal(context.app.activeDocument,doc);
});

test('a blank Photoshop session can create a first document and return a pin for the next command', () => {
  const context = host({NewDocumentMode:{RGB:'rgb'},DocumentFill:{WHITE:'white',TRANSPARENT:'transparent'}});
  context.pswbPx = value => value;
  context.pswbHistory = () => ({id:17});
  const empty = JSON.parse(context.pswbRun({action:'agentInspect',expectedMajor:21})).value;
  assert.deepEqual(empty,{documentId:null,activeLayerId:null,historyId:null,layers:[],selection:null});
  context.app.documents.add = (...args) => {
    assert.deepEqual(args,[120,80,72,'海报','rgb','transparent']);
    const doc = {id:15,name:'海报',activeLayer:{id:16,name:'1'}};
    context.app.documents.push(doc);
    context.app.activeDocument = doc;
    return doc;
  };
  const reply = JSON.parse(context.pswbRun({action:'agentApply',expectedMajor:21,target:empty,
    steps:[step('create_document',{name:'海报',width:120,height:80,background:'transparent'})]}));
  assert.equal(reply.ok,true);
  assert.equal(reply.value.documentId,15);
  assert.equal(reply.value.activeLayerId,16);
  assert.equal(reply.value.historyId,17);
  assert.equal(context.app.activeDocument.id,15);
});

test('grouping retains layer stacking order and rejects layers in separate parent groups', () => {
  const context = host({ElementPlacement:{PLACEBEFORE:'before',INSIDE:'inside'}}), moves = [];
  const parent = {id:10,typename:'Document'}, other = {id:10,typename:'LayerSet'};
  const make = (id, owner) => ({id,parent:owner,move(anchor,place) {moves.push([id,anchor.id,place]);}});
  const top = make(20,parent), bottom = make(30,parent), nested = make(40,other);
  parent.layers = [top,bottom];
  parent.layerSets = {add() { return make(99,parent); }};
  context.pswbSelectLayer = id => {parent.activeLayer = [top,bottom,nested].find(layer => layer.id === id);};
  assert.throws(() => context.pswbAgentGroup(parent,{name:'分组',layerIds:[40,20]}),{code:'photoshop_agent_group'});
  assert.equal(context.pswbAgentGroup(parent,{name:'分组',layerIds:[30,20]}).name,'分组');
  assert.deepEqual(moves,[[99,20,'before'],[30,99,'inside'],[20,99,'inside']]);
});

test('multiple edits run in one history transaction and restore the original document if a later layer disappeared', () => {
  const context = host({$:{global:{}}}), layer = {id:9,name:'背景',opacity:100};
  let history = 'before', calls = 0;
  const doc = {id:7,name:'海报',activeLayer:layer,
    get activeHistoryState() {return history;},set activeHistoryState(state) {history = state; layer.opacity = 100;},
    suspendHistory(_name,cmd) {assert.equal(cmd,'$.global.__pswbOperation()');calls++;context.$.global.__pswbOperation();history = 'after';}};
  context.pswbHistory = () => ({id:history === 'before' ? 8 : 10});
  context.pswbSelectLayer = id => {if (id !== 9) throw Error('missing layer');};
  context.app.documents = [doc]; context.app.activeDocument = doc;
  const reply = steps => JSON.parse(context.pswbRun({action:'agentApply',expectedMajor:21,target:pin,steps}));
  const failed = reply([step('set_layer',{opacity:25}),step('set_layer',{layerId:100,visible:false})]);
  assert.equal(failed.rolledBack,true);
  assert.equal(layer.opacity,100);
  const ok = reply([step('set_layer',{opacity:25}),step('set_layer',{name:'商品'})]);
  assert.deepEqual(ok.value.steps.map(item => item.layerName),['背景','商品']);
  assert.equal(ok.value.historyId,10);
  assert.equal(layer.opacity,25);
  assert.equal(calls,2);
});

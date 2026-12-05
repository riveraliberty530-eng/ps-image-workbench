import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { retouchTools } from '../lib/embedded/retouch.mjs';
import { validateValue } from '../lib/embedded/schema.mjs';

const program = await readFile(new URL('../lib/embedded/retouch.jsx', import.meta.url), 'utf8');

class Descriptor {
  fields = {};
  get count() { return Object.keys(this.fields).length; }
  putBoolean(k, value) { this.fields[k] = value; }
  putInteger(k, value) { this.fields[k] = value; }
  putDouble(k, value) { this.fields[k] = value; }
  putUnitDouble(k, unit, value) { this.fields[k] = {unit, value}; }
  putEnumerated(k, type, value) { this.fields[k] = {type, value}; }
  putObject(k, type, descriptor) { this.fields[k] = {type, value:descriptor.fields}; }
  putList(k, list) { this.fields[k] = list.rows; }
  putReference(k, ref) { this.fields[k] = ref.refs; }
}
class ActionList {
  rows = [];
  putObject(type, descriptor) { this.rows.push({type, value:descriptor.fields}); }
}
class ActionReference {
  refs = [];
  putProperty(type, property) { this.refs.push({type, property}); }
  putIdentifier(type, id) { this.refs.push({type, id}); }
  putEnumerated(type, enumType, value) { this.refs.push({type, enumType, value}); }
}

function fixture() {
  const actions = [], layers = new Map();
  const doc = {mode:'RGB', bitsPerChannel:8, componentChannels:['R','G','B']};
  const source = addLayer({name:'原图', typename:'ArtLayer', kind:'NORMAL', isBackgroundLayer:true,
    visible:true, opacity:100, fillOpacity:100, blendMode:'normal', grouped:false});
  function addLayer(props = {}) {
    const layer = {id:layers.size + 7, ...props,
      duplicate() { return addLayer({...this, id:layers.size + 7, isBackgroundLayer:false}); },
      applyGaussianBlur(radius) { actions.push({event:'blur', id:this.id, radius}); }};
    layers.set(layer.id, layer);
    return layer;
  }
  function addGroup() {
    const group = addLayer({visible:true, move() {}, layerSets:{add:addGroup},
      merge() { return addLayer({typename:'ArtLayer', kind:'NORMAL'}); }});
    return group;
  }
  source.parent = {layerSets:{add:addGroup}};
  doc.activeLayer = source;
  doc.selection = {active:false, invert() { this.active = Boolean(doc.transparent); }, deselect() { this.active = false; },
    store(channel) { channel.stored = true; }, load(channel) { this.active = channel.stored; }};
  doc.channels = {add() { return {remove() { this.removed = true; }}; }};
  const readback = {getInteger:() => 153, getUnitDoubleValue:() => 5.5,
    getBoolean:k => k === 'userMaskLinked'};
  const env = {ActionDescriptor:Descriptor, ActionList, ActionReference, DialogModes:{NO:0},
    LayerKind:{SMARTOBJECT:'SMARTOBJECT'}, BitsPerChannelType:{EIGHT:8,SIXTEEN:16}, DocumentMode:{RGB:'RGB'},
    BlendMode:{NORMAL:'normal',LINEARLIGHT:'linearLight'}, ElementPlacement:{PLACEBEFORE:1,INSIDE:2},
    pswbId:v => v, pswbChar:v => v, pswbHasMask:id => id === source.id,
    pswbSelection:() => doc.selection.active ? [0,0,20,20] : null,
    pswbSelectLayer:id => { doc.activeLayer = layers.get(id); },
    pswbError:(code,msg) => { throw Object.assign(new Error(msg), {code}); },
    pswbAgentMake:(_, type, details) => {
      actions.push({event:'make', type, fields:details.fields});
      doc.activeLayer = addLayer();
      return doc.activeLayer;
    },
    executeActionGet:() => readback,
    executeAction(event, descriptor) {
      actions.push({event, id:doc.activeLayer.id, fields:descriptor?.fields});
      if (event === 'newPlacedLayer') doc.activeLayer.kind = 'SMARTOBJECT';
      if (event === 'setd' && descriptor.fields.null?.[0]?.property === 'fsel') doc.selection.active = true;
    }};
  const host = vm.createContext(env);
  vm.runInContext(program, host);
  const run = (suffix, args) => {
    const name = 'photoshop_' + suffix;
    validateValue(retouchTools.find(t => t.name === name).inputSchema, args);
    const result = host.pswbRetouchStep(doc, name, args);
    assert.equal(result.name, name);
    return result;
  };
  return {run, actions, layers, source, doc};
}

test('retouch MCP catalog exposes four fixed tools and prohibits overriding the source protection', () => {
  assert.equal(retouchTools.length, 4);
  for (const tool of retouchTools) {
    assert(!Object.hasOwn(tool.inputSchema.properties,'document_id'));
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const {run, source, actions} = fixture();
  assert.throws(() => run('apply_smart_filter',{layer_id:source.id,filter:'highPass',duplicate_source:false}), {status:400});
  assert.throws(() => run('apply_smart_filter',{layer_id:source.id,filter:'motionBlur'}), {code:'photoshop_agent_filter'});
  assert.equal(actions.length, 0);
});

test('custom curves reject duplicate/misordered points before writing, then create a native adjustment', () => {
  const {run, source, actions} = fixture();
  const curve = {channel:'red', points:[[0,8],[128,150],[255,250]]};
  for (const channels of [[curve,curve], [{...curve,points:[[4,8],[4,18]]}]]) {
    assert.throws(() => run('create_curves_adjustment',{name:'红通道',channels}), {code:'photoshop_curves'});
  }
  assert.equal(actions.length, 0);
  const result = run('create_curves_adjustment',{name:'红通道',channels:[curve]});
  assert.notEqual(result.layerId, source.id);
  assert.equal(actions[0].type, 'adjustmentLayer');
  const channel = actions[1].fields['T   '].value.Adjs[0].value;
  assert.equal(channel.Chnl[0].value,'Rd  ');
  assert.deepEqual(channel['Crv '].map(k => [k.value.Hrzn,k.value.Vrtc]), curve.points);
});

test('pixel mask properties can be disabled, unlinked or set to zero and report Photoshop readback', () => {
  const {run, source, actions} = fixture();
  assert.throws(() => run('set_mask_properties',{layer_id:123,enabled:false}), {code:'photoshop_missing_mask'});
  const result = run('set_mask_properties',{layer_id:source.id, density_percent:0, feather_px:0, enabled:false, linked:false});
  assert.equal(actions[0].fields.null[0].id, source.id);
  assert.deepEqual(actions[0].fields['T   '].value, {userMaskDensity:{unit:'#Prc',value:0},
    userMaskFeather:{unit:'#Pxl',value:0}, userMaskEnabled:false, userMaskLinked:false});
  assert.equal(result.density_percent,60);
  assert.equal(result.feather_px,5.5);
  assert.equal(result.linked,true);
});

test('all four native filters run against an editable Smart Object copy, including zero USM amount', () => {
  const recipes = [
    ['gaussianBlur','GsnB',{radius_px:5}], ['highPass','HghP',{radius_px:3}],
    ['unsharpMask','UnsM',{radius_px:2,amount_percent:0,threshold:5}], ['motionBlur','MtnB',{angle_deg:200,distance_px:8}]
  ];
  for (const [filter,event,parameters] of recipes) {
    const {run, source, actions, layers} = fixture();
    const result = run('apply_smart_filter',{layer_id:source.id, filter, ...parameters});
    assert.notEqual(result.layerId, source.id);
    assert.equal(layers.get(result.layerId).kind,'SMARTOBJECT');
    assert.equal(source.kind,'NORMAL');
    assert.equal(actions.at(-1).event,event);
    assert.equal(actions.at(-1).id,result.layerId);
    if (filter === 'motionBlur') assert.equal(actions.at(-1).fields.Angl,20);
    if (filter === 'unsharpMask') assert.equal(actions.at(-1).fields.Amnt.value,0);
  }
});

test('8- and 16-bit frequency stacks use the actual low-layer ID, correct math and source-preserving order', () => {
  for (const bits of [8,16]) {
    const {run, source, doc, actions, layers} = fixture();
    doc.bitsPerChannel = bits;
    doc.selection.active = true;
    const result = run('create_frequency_separation',{layer_id:source.id,radius_px:4});
    assert.equal(result.groupVisible,true);
    assert.equal(doc.selection.active,true);
    assert.notEqual(result.lowLayerId,result.highLayerId);
    assert.equal(actions.find(a => a.event === 'blur').id,result.lowLayerId);
    const apply = actions.find(a => a.event === 'AppI');
    assert.equal(apply.id,result.highLayerId);
    const formula = apply.fields.With.value;
    assert.equal(formula['T   '][1].id,result.lowLayerId);
    assert.equal(formula.Invr,bits === 16);
    assert.equal(formula.Clcl.value,bits === 16 ? 'Add ' : 'Sbtr');
    assert.equal(formula['Scl '],2);
    assert.equal(formula.Ofst,bits === 16 ? 0 : 128);
    assert.equal(layers.get(result.highLayerId).blendMode,'linearLight');
    assert.equal(source.visible,true);
    assert(!actions.some(a => a.id === source.id));
  }
});

test('translucent artwork retains its original appearance until the prepared stack is reviewed', () => {
  const {run, source, doc, actions} = fixture();
  source.isBackgroundLayer = false;
  doc.transparent = true;
  const result = run('create_frequency_separation',{layer_id:source.id,radius_px:2});
  assert.equal(result.groupVisible,false);
  assert.equal(source.visible,true);
  assert.equal(doc.selection.active,false);
  assert(actions.findIndex(a => a.event === 'setd') < actions.findIndex(a => a.event === 'blur'));
  doc.bitsPerChannel = 32;
  assert.throws(() => run('create_frequency_separation',{layer_id:source.id,radius_px:2}), {code:'photoshop_agent_frequency'});
});

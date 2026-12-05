import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { typeTools } from '../lib/embedded/type.mjs';
import { validateValue } from '../lib/embedded/schema.mjs';

const [create, edit] = typeTools;
const font = 'FixtureSans-Bold';
const headline = {text:'标题\n第二行',font,size_pt:24.5,position_px:[-12,155.5]};
const sources = await Promise.all(['../lib/ps-host.jsx','../lib/embedded/type.jsx']
  .map(file => readFile(new URL(file,import.meta.url),'utf8')));

function host() {
  const doc = {layers:[],activeLayer:null};
  const unit = (value,symbol) => ({symbol,as(requested) {assert.equal(requested,symbol); return value;}});
  const context = {UnitValue:unit, SolidColor:function () {this.rgb = {};}, app:{fonts:[{postScriptName:font}]},
    LayerKind:{TEXT:'text'}, TextType:{POINTTEXT:'point',PARAGRAPHTEXT:'paragraph'},
    Justification:{LEFT:'left',CENTER:'center',FULLYJUSTIFIED:'full'}};
  runInNewContext(sources.join('\n'),context);
  doc.artLayers = {add() {
    const layer = {id:100 + doc.layers.length, typename:'ArtLayer', name:'临时图层', textItem:{justification:'left'}};
    doc.layers.push(layer);
    doc.activeLayer = layer;
    return layer;
  }};
  context.pswbSelectLayer = id => {
    const found = doc.layers.find(layer => layer.id === id);
    if (!found) throw Error('document layer not found');
    doc.activeLayer = found;
  };
  return {doc, call:(tool,args) => {
    validateValue(tool.inputSchema,args);
    return JSON.parse(JSON.stringify(context.pswbTypeStep(doc,tool.name,args)));
  }};
}

test('advanced type catalog keeps required inputs, optional text clearing, typographic and unit bounds', () => {
  assert.deepEqual(create.inputSchema.required,['text','font','size_pt','position_px']);
  assert.deepEqual(edit.inputSchema.required,['layer_id']);
  validateValue(edit.inputSchema,{layer_id:1,text:''});
  const properties = create.inputSchema.properties;
  assert.equal(properties.color_rgb.minItems,3);
  assert.equal(properties.size_pt.maximum,1296);
  assert.deepEqual(properties.justification.enum,['LEFT','CENTER','RIGHT','LEFTJUSTIFIED','CENTERJUSTIFIED','RIGHTJUSTIFIED','FULLYJUSTIFIED']);
  for (const invalid of [{document_id:9},{color_rgb:[0,256,0]},{color_rgb:[0,0]}, {font:''},
    {leading_pt:0},{tracking:-1001},{position_px:[0,Infinity]},{box_px:[0,1]},{faux_italic:'false'}]) {
    assert.throws(() => validateValue(create.inputSchema,{...headline,...invalid}),{status:400});
  }
});

test('create native paragraph text with exact typeface, strings, RGB, explicit leading and visible geometry', () => {
  const {doc,call} = host();
  const args = {...headline,name:'编辑标题',box_px:[400.5,90],leading_pt:28,tracking:0,
    color_rgb:[23,55,179],justification:'CENTER',faux_bold:false,faux_italic:true};
  const result = call(create,args);
  assert.equal(result.id,doc.activeLayer.id);
  assert.equal(result.layerId,result.id);
  assert.equal(result.layerName,'编辑标题');
  assert.deepEqual(result.text,{contents:'标题\r第二行',font,size_pt:24.5,kind:'paragraph',
    position_px:[-12,155.5],justification:'center',box_px:[400.5,90],color_rgb:[23,55,179]});
  const item = doc.activeLayer.textItem;
  assert.equal(item.leading.as('pt'),28);
  assert.equal(item.useAutoLeading,false);
  assert.equal(item.tracking,0);
  assert.equal(item.fauxBold,false);
  assert.equal(item.fauxItalic,true);
});

test('editing addresses the layer ID, preserves unspecified attributes and only converts text when a box is supplied', () => {
  const {doc,call} = host();
  const first = call(create,{...headline,faux_bold:true});
  const second = call(create,{...headline,text:'第二层',name:'另一层'});
  assert.equal(first.text.kind,'point');
  const updated = call(edit,{layer_id:first.layerId, text:'',faux_bold:false});
  assert.equal(updated.text.contents,'');
  assert.equal(updated.text.kind,'point');
  assert.equal(updated.text.font,font);
  assert.deepEqual(updated.text.position_px,headline.position_px);
  assert.equal(doc.activeLayer.textItem.fauxBold,false);
  assert.equal(doc.layers.find(layer => layer.id === second.layerId).textItem.contents,'第二层');
  assert.equal(call(edit,{layer_id:first.layerId,box_px:[140,65]}).text.kind,'paragraph');
  assert.deepEqual(call(edit,{layer_id:first.layerId,size_pt:18}).text.box_px,[140,65]);
});

test('missing exact face fails before creation and a pixel-layer ID cannot be edited as type', () => {
  const {doc,call} = host();
  assert.throws(() => call(create,{...headline,font:'FixtureSans'}),{code:'photoshop_agent_font'});
  assert.equal(doc.layers.length,0);
  doc.layers.push({id:8,typename:'ArtLayer',kind:'pixel'});
  assert.throws(() => call(edit,{layer_id:8,text:'不要覆盖'}),{code:'photoshop_text_layer'});
  assert.equal(doc.layers[0].kind,'pixel');
});

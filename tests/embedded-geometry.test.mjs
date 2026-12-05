import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { geometryTools } from '../lib/embedded/geometry.mjs';

const scripts = await Promise.all(['ps-host.jsx', 'embedded/geometry.jsx'].map(file =>
  readFile(new URL('../lib/' + file, import.meta.url), 'utf8')));
const plain = value => JSON.parse(JSON.stringify(value));
const unit = value => ({as:() => value});

function geometryHost() {
  const calls = [];
  function Descriptor() {
    this.putUnitDouble = (key, type, value) => { this[key] = {type, value}; };
    this.putDouble = (key, value) => { this[key] = value; };
    this.putObject = (key, type, value) => { this[key] = {type, value}; };
    this.putReference = (key, value) => { this[key] = value; };
  }
  const doc = {resolution:300, activeLayer:{id:9, name:'原图'}, pathItems:[], guides:[{existing:true}],
    selection:{get bounds() { throw Error('no selection'); }, select(...args) { calls.push(['polygon', ...args]); }}};
  doc.pathItems.add = function(name, parts) {
    const path = {name, subPathItems:parts, makeSelection(...args) { calls.push(['path-selection', ...args]); }};
    this.push(path);
    return path;
  };
  doc.pathItems.getByName = name => {
    const path = doc.pathItems.find(item => item.name === name);
    if (!path) throw Error('No path');
    return path;
  };
  doc.guides.add = function(direction, position) { this.push({direction, position:position.as('px')}); return {coordinate:position}; };
  const runtime = {PathPointInfo:function(){}, SubPathInfo:function(){}, ActionDescriptor:Descriptor,
    ActionReference:function(){ this.putClass = id => { this.classId = id; }; this.putIdentifier = (kind, id) => { this.layerId = id; }; },
    PointKind:{SMOOTHPOINT:'smooth', CORNERPOINT:'corner'}, ShapeOperation:{SHAPEADD:'add'},
    Direction:{HORIZONTAL:'h', VERTICAL:'v'}, SelectionType:{REPLACE:1, EXTEND:2, DIMINISH:3, INTERSECT:4},
    DialogModes:{NO:'none'}, charIDToTypeID:id => id, stringIDToTypeID:id => id, UnitValue:unit,
    executeAction(event, desc) { calls.push([event, desc]); doc.activeLayer = {id:20, name:''}; },
    executeActionGet(ref) { return {hasKey:key => key === 'hasVectorMask', getBoolean:() => ref.layerId === 20}; }};
  runInNewContext(scripts.join('\n'), runtime);
  return {doc, calls, call:(name, args) => plain(runtime.pswbGeometryStep(doc, 'photoshop_' + name, args))};
}

test('geometry catalog preserves panel tool names, coordinate schemas and append-only guides', () => {
  const names = geometryTools.map(tool => tool.name);
  assert.equal(new Set(names).size, 5);
  const schema = suffix => geometryTools.find(tool => tool.name === 'photoshop_' + suffix).inputSchema;
  for (const tool of geometryTools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert(!('document_id' in tool.inputSchema.properties));
  }
  assert.deepEqual(schema('create_vector_shape').properties.shape.enum, ['rectangle', 'roundedRectangle', 'ellipse']);
  assert.equal(schema('create_vector_shape').properties.color_rgb.items.maximum, 255);
  assert.equal(schema('create_bezier_path').properties.subpaths.items.properties.points.items.properties.anchor.minItems, 2);
  assert.deepEqual(schema('select_polygon').properties.mode.enum, ['REPLACE','EXTEND','DIMINISH','INTERSECT']);
  assert.deepEqual(Object.keys(schema('set_document_guides').properties), ['guides']);
});

test('pixel path handles survive non-72ppi documents, multiple subpaths and duplicate-name retries', () => {
  const {doc, call, calls} = geometryHost();
  const args = {name:'钢笔轮廓', subpaths:[
    {closed:false, points:[{anchor:[100,50], left:[80,25], right:[120,75], smooth:true}, {anchor:[200,100]}]},
    {points:[{anchor:[0,0]}, {anchor:[300,300]}]}
  ]};
  assert.deepEqual(call('create_bezier_path', args), {name:'photoshop_create_bezier_path', pathName:args.name,
    subpaths:2, points:4, layerId:9, layerName:'原图'});
  const parts = doc.pathItems[0].subPathItems;
  assert.equal(parts[0].closed, false);
  assert.equal(parts[1].closed, true);
  const knots = plain(parts[0].entireSubPath);
  assert.deepEqual(knots[0].anchor, [24, 12]);
  assert.deepEqual(knots[0].leftDirection, [19.2, 6]);
  assert(Math.abs(knots[0].rightDirection[0] - 28.8) < 1e-12);
  assert.equal(knots[0].rightDirection[1], 18);
  assert.equal(knots[0].kind, 'smooth');
  assert.deepEqual(knots[1].leftDirection, knots[1].anchor);
  assert.equal(knots[1].kind, 'corner');
  assert.throws(() => call('create_bezier_path', args), /名称/);
  assert.equal(doc.pathItems.length, 1);
  call('path_to_selection', {name:args.name, mode:'INTERSECT', feather_px:5.5, anti_alias:false});
  assert.deepEqual(calls.at(-1), ['path-selection', 5.5, false, 4]);
});

test('vector shape emits an editable solidColorLayer using the requested bounds and true zero radius', () => {
  for (const [shape, kind, radius] of [['rectangle','Rctn'],['ellipse','Elps'],['roundedRectangle','Rctn',0],
    ['roundedRectangle','Rctn',8]]) {
    const {call, calls} = geometryHost();
    const result = call('create_vector_shape', {name:'色块', shape, bounds_px:[-2,3,30,20], color_rgb:[20,98.5,255], radius_px:radius});
    assert.equal(result.layerName, '色块');
    assert.equal(result.layerId, 20);
    assert.equal(result.has_vector_mask, true);
    const details = calls[0][1].using;
    assert.equal(details.type, 'contentLayer');
    assert.equal(details.value.Type.type, 'solidColorLayer');
    assert.equal(details.value.Type.value['Clr '].value['Grn '], 98.5);
    const geometry = details.value['Shp '];
    assert.equal(geometry.type, kind);
    assert.equal(geometry.value.Left.value, -2);
    assert.equal(geometry.value.Btom.value, 20);
    assert.equal(geometry.value['Rds ']?.value, radius);
  }
  const {call, calls} = geometryHost();
  assert.throws(() => call('create_vector_shape', {name:'无效', shape:'ellipse', bounds_px:[50,0,20,50], color_rgb:[1,2,3]}), /右边/);
  assert.deepEqual(calls, []);
});

test('polygon modes and feather reach Photoshop, and guide additions preserve earlier guides', () => {
  const {call, doc, calls} = geometryHost();
  const points = [[0,10],[10,0],[20,10]];
  const empty = call('select_polygon', {points, mode:'DIMINISH', feather_px:3.5, anti_alias:false});
  assert.equal(empty.selection, null);
  assert.deepEqual(calls.at(-1), ['polygon', points, 3, 3.5, false]);
  call('select_polygon', {points});
  assert.deepEqual(calls.at(-1), ['polygon', points, 1, 0, true]);
  const guides = call('set_document_guides', {guides:[{direction:'VERTICAL', position_px:82.5}, {direction:'HORIZONTAL', position_px:61}]});
  assert.equal(guides.added, 2);
  assert.equal(guides.guideCount, 3);
  assert.deepEqual(guides.guides, [{direction:'VERTICAL', position_px:82.5}, {direction:'HORIZONTAL', position_px:61}]);
  assert.deepEqual(doc.guides.slice(), [{existing:true},{direction:'v', position:82.5},{direction:'h', position:61}]);
  assert.equal(call('set_document_guides', {guides:[]}).added, 0);
});

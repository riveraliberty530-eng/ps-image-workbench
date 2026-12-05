import test from 'node:test';
import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { once } from 'node:events';
import { readFile, readdir, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { agentTools, validateAgentStep } from '../lib/ps-agent-tools.mjs';
import { validateQuickAction, quickActions } from '../lib/ps-quick-actions.mjs';
import { preflightDocument } from '../lib/document-preflight.mjs';
import { createWorkbench } from '../server.mjs';
import { createAgentSession } from '../lib/panel-agent-session.mjs';

const jsx = await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8');
const agentJs = (await Promise.all(['panel-ime.js', 'panel-agent.js'].map(
  name => readFile(new URL('../ui/' + name, import.meta.url), 'utf8')
))).join('\n');
const panelHtml = await readFile(new URL('../ui/panel.html', import.meta.url), 'utf8');

function createMockHost(overrides = {}) {
  const executed = [];
  class Descriptor {
    constructor() { this._data = {}; }
    putBoolean(k, v) { this._data[k] = v; }
    putInteger(k, v) { this._data[k] = v; }
    putDouble(k, v) { this._data[k] = v; }
    putString(k, v) { this._data[k] = v; }
    putUnitDouble(k, u, v) { this._data[k] = { unit: u, value: v }; }
    putEnumerated(k, t, v) { this._data[k] = { type: t, value: v }; }
    putObject(k, t, v) { this._data[k] = { type: t, desc: v }; }
    putReference(k, v) { this._data[k] = v; }
    putList(k, v) { this._data[k] = v; }
    hasKey(k) { return Object.hasOwn(this._data, k); }
    getBoolean(k) { return Boolean(this._data[k]); }
  }
  class Reference {
    putClass(c) { this._class = c; }
    putIdentifier(t, id) { this._type = t; this._id = id; }
    putProperty(p, v) { this._prop = p; this._val = v; }
    putEnumerated(a, b, c) { this._enum = [a, b, c]; }
  }
  class List {
    constructor() { this.items = []; }
    putObject(t, d) { this.items.push({ t, d }); }
    putInteger(v) { this.items.push(v); }
  }
  class SolidColor {
    constructor() { this.rgb = { red: 0, green: 0, blue: 0 }; }
  }
  class UnitValue {
    constructor(v, u) { this.value = v; this.unit = u; }
    as() { return this.value; }
  }
  const BlendMode = {
    NORMAL: 'BM_NORMAL', DISSOLVE: 'BM_DISSOLVE', DARKEN: 'BM_DARKEN', MULTIPLY: 'BM_MULTIPLY',
    COLORBURN: 'BM_COLORBURN', LINEARBURN: 'BM_LINEARBURN', LIGHTEN: 'BM_LIGHTEN', SCREEN: 'BM_SCREEN',
    COLORDODGE: 'BM_COLORDODGE', LINEARDODGE: 'BM_LINEARDODGE', OVERLAY: 'BM_OVERLAY', SOFTLIGHT: 'BM_SOFTLIGHT',
    HARDLIGHT: 'BM_HARDLIGHT', VIVIDLIGHT: 'BM_VIVIDLIGHT', LINEARLIGHT: 'BM_LINEARLIGHT', PINLIGHT: 'BM_PINLIGHT',
    DIFFERENCE: 'BM_DIFFERENCE', EXCLUSION: 'BM_EXCLUSION', HUE: 'BM_HUE', SATURATION: 'BM_SATURATION',
    COLORBLEND: 'BM_COLORBLEND', LUMINOSITY: 'BM_LUMINOSITY'
  };
  const context = {
    app: { version: '27.2.0', preferences: {}, documents: [], displayDialogs: 'all', fonts: [], bringToFront() {} },
    Units: { PIXELS: 'px' },
    TypeUnits: { POINTS: 'pt' },
    DialogModes: { NO: 'no' },
    DocumentMode: { RGB: 'RGB' },
    ChangeMode: { RGB: 'RGB' },
    BitsPerChannelType: { EIGHT: 8, SIXTEEN: 16 },
    LayerKind: {
      NORMAL: 'pixel', SMARTOBJECT: 'smart', TEXT: 'text',
      SOLIDFILL: 'shape', GRADIENTFILL: 'gradient', PATTERNFILL: 'pattern'
    },
    TextType: { POINTTEXT: 'point', PARAGRAPHTEXT: 'paragraph' },
    Justification: { LEFT: 'left', CENTER: 'center', RIGHT: 'right' },
    Direction: { HORIZONTAL: 'horizontal', VERTICAL: 'vertical' },
    BlendMode,
    AnchorPosition: {
      TOPLEFT: 'tl', TOPCENTER: 'tc', TOPRIGHT: 'tr',
      MIDDLELEFT: 'ml', MIDDLECENTER: 'mc', MIDDLERIGHT: 'mr',
      BOTTOMLEFT: 'bl', BOTTOMCENTER: 'bc', BOTTOMRIGHT: 'br'
    },
    ResampleMethod: { BICUBIC: 'bicubic', NEARESTNEIGHBOR: 'nn' },
    TrimType: { TRANSPARENT: 'transparent' },
    ElementPlacement: { PLACEBEFORE: 'before', PLACEAFTER: 'after', INSIDE: 'inside' },
    ActionDescriptor: Descriptor,
    ActionReference: Reference,
    ActionList: List,
    SolidColor,
    UnitValue,
    File: function (p) { this.fsName = p; },
    Folder: { selectDialog: () => null },
    stringIDToTypeID: n => n,
    charIDToTypeID: n => n,
    executeAction(id, desc) { executed.push({ id, desc }); return new Descriptor(); },
    executeActionGet: () => new Descriptor(),
    $ : { global: {} },
    ...overrides
  };
  runInNewContext(jsx, context);
  context._executed = executed;
  return context;
}

test('pro agent tools validate schemas cleanly and reject invalid combinations', () => {
  const names = new Set(agentTools.map(t => t.name));
  for (const requiredName of [
    'list_fonts', 'create_shape', 'create_gradient_fill', 'apply_layer_style',
    'reorder_layer', 'delete_layer', 'adjust_color_balance', 'adjust_levels',
    'adjust_vibrance', 'modify_selection', 'resize_canvas', 'export_document'
  ]) {
    assert.ok(names.has(requiredName), 'Missing tool ' + requiredName);
  }

  assert.equal(validateAgentStep({
    name: 'create_shape',
    arguments: {
      name: '购买按钮', shape: 'pill', x: 100, y: 800, width: 280, height: 64,
      color: '#ff6600', fillOpacity: 92, strokeColor: '#FFFFFF', strokeWidth: 2
    }
  }).arguments.shape, 'pill');

  assert.equal(validateAgentStep({
    name: 'apply_layer_style',
    arguments: {
      layerId: 5,
      dropShadow: { color: '#000000', opacity: 40, distance: 12, size: 24 },
      outerGlow: { color: '#FFCC00', size: 18 }
    }
  }).arguments.dropShadow.distance, 12);

  assert.equal(validateAgentStep({
    name: 'set_layer',
    arguments: { blendMode: 'color', fillOpacity: 75, clipped: true, locked: false }
  }).arguments.blendMode, 'color');

  for (const invalid of [
    { name: 'create_text', arguments: { text: '段落', x: 10, y: 10, boxWidth: 200 } },
    { name: 'create_gradient_fill', arguments: { name: 'g', style: 'linear', startColor: '#000000', endColor: '#ffffff', x: 10, y: 20 } },
    { name: 'apply_layer_style', arguments: { layerId: 1 } },
    { name: 'apply_layer_style', arguments: { clear: true, dropShadow: { opacity: 30 } } },
    { name: 'apply_layer_style', arguments: { dropShadow: { opacity: 30, unknownProp: 1 } } },
    { name: 'align_layer', arguments: { reference: 'layer', horizontal: 'center' } },
    { name: 'align_layer', arguments: { reference: 'canvas', horizontal: 'center', referenceLayerId: 9 } },
    { name: 'reorder_layer', arguments: { placement: 'inside' } },
    { name: 'reorder_layer', arguments: { layerId: 5, placement: 'before', targetLayerId: 5 } },
    { name: 'adjust_levels', arguments: { blackPoint: 180, whitePoint: 120 } },
    { name: 'modify_selection', arguments: { operation: 'feather' } },
    { name: 'modify_selection', arguments: { operation: 'invert', pixels: 4 } },
    { name: 'modify_selection', arguments: { operation: 'smooth', pixels: 2.5 } },
    { name: 'resize_canvas', arguments: { operation: 'canvasSize', width: 800 } },
    { name: 'resize_canvas', arguments: { operation: 'trimTransparent', anchor: 'middleCenter' } }
  ]) {
    assert.throws(() => validateAgentStep(invalid), { status: 400 }, invalid.name);
  }
});

test('ps-host.jsx executes new pro tools,BlendMode.COLORBLEND, reference layer align and reads bounds safely', () => {
  const px = n => ({ as: () => n });
  const ctx = createMockHost();
  ctx.pswbPx = n => n;
  ctx.app.fonts = [
    { postScriptName: 'SourceHanSansCN-Bold', family: '思源黑体', name: 'SourceHanSansCN Bold', style: 'Bold' },
    { postScriptName: 'ArialMT', family: 'Arial', name: 'Arial', style: 'Regular' }
  ];

  const fontsOut = ctx.pswbListFonts({ query: 'SourceHan', limit: 10 });
  assert.equal(fontsOut.totalInstalled, 2);
  assert.equal(fontsOut.count, 1);
  assert.equal(fontsOut.fonts[0].postScriptName, 'SourceHanSansCN-Bold');

  const boundsA = [10, 20, 110, 80];
  const boundsB = [300, 100, 500, 300];
  let resized = null, rotated = null, flipped = [];
  const rgb = [{ name: 'Red', kind: 'component' }, { name: 'Green', kind: 'component' }, { name: 'Blue', kind: 'component' }];
  const layerA = {
    id: 10, name: '主图层', typename: 'ArtLayer', kind: 'pixel', visible: true, opacity: 100,
    fillOpacity: 85, blendMode: 'BM_COLORBLEND', grouped: false, allLocked: false, linkedLayers: [],
    get bounds() { return boundsA.map(px); },
    translate(dx, dy) { boundsA[0] += dx; boundsA[2] += dx; boundsA[1] += dy; boundsA[3] += dy; },
    resize(sx, sy) {
      if (sx === -100 || sy === -100) flipped.push([sx, sy]);
      else resized = [sx, sy];
    },
    rotate(ang) { rotated = ang; },
    move() {},
    remove() {}
  };
  const layerB = {
    id: 20, name: '底座', typename: 'ArtLayer', kind: 'shape', visible: true, opacity: 100,
    fillOpacity: 100, blendMode: 'BM_NORMAL', grouped: false, allLocked: false, linkedLayers: [],
    get bounds() { return boundsB.map(px); }
  };
  const doc = {
    id: 1, name: '海报.psd', typename: 'Document', width: px(1000), height: px(1000), resolution: 72,
    mode: 'RGB', activeLayer: layerA, activeChannels: rgb, componentChannels: rgb,
    layers: [layerA, layerB],
    artLayers: { add() { return layerA; } },
    layerSets: { add() { return { id: 99, name: '组', typename: 'LayerSet', layers: [layerA], move() {}, remove() {} }; } },
    guides: [],
    selection: {
      get bounds() { throw Error('no sel'); },
      deselect() {}
    }
  };
  layerA.parent = layerB.parent = doc;
  ctx.pswbSelectLayer = id => {
    doc.activeLayer = id === 20 ? layerB : layerA;
  };

  // BlendMode.COLORBLEND serialization & mutation
  const info = ctx.pswbAgentLayerInfo(layerA, null);
  assert.equal(info.blendMode, 'color');
  assert.equal(info.fillOpacity, 85);
  assert.deepEqual(Array.from(info.bounds), [10, 20, 110, 80]);

  const setOut = ctx.pswbAgentStep(doc, validateAgentStep({
    name: 'set_layer',
    arguments: { layerId: 10, blendMode: 'color', fillOpacity: 60 }
  }), {});
  assert.equal(layerA.blendMode, 'BM_COLORBLEND');
  assert.equal(layerA.fillOpacity, 60);
  assert.deepEqual(Array.from(setOut.bounds), [10, 20, 110, 80]);

  // Reference layer align: align layerA center/center to layerB [300,100,500,300] (center = 400, 200)
  const alignOut = ctx.pswbAgentStep(doc, validateAgentStep({
    name: 'align_layer',
    arguments: { layerId: 10, reference: 'layer', referenceLayerId: 20, horizontal: 'center', vertical: 'center' }
  }), {});
  assert.deepEqual(Array.from(alignOut.bounds), [350, 170, 450, 230]);
  assert.equal(alignOut.referenceLayerId, 20);

  // Transform non-uniform + flip
  ctx.pswbAgentStep(doc, validateAgentStep({
    name: 'transform_layer',
    arguments: { layerId: 10, scaleX: 120, scaleY: 80, flipHorizontal: true, angle: 15 }
  }), {});
  assert.deepEqual(resized, [120, 80]);
  assert.deepEqual(flipped, [[-100, 100]]);
  assert.equal(rotated, 15);

  // Shape, Gradient & Layer Style
  const shapeOut = ctx.pswbAgentStep(doc, validateAgentStep({
    name: 'create_shape',
    arguments: { name: '圆角标签', shape: 'roundedRectangle', x: 50, y: 50, width: 200, height: 60, radius: 16, color: '#1473E6' }
  }), {});
  assert.equal(shapeOut.name, 'create_shape');
  assert.ok(ctx._executed.some(e => e.id === 'make'));

  const gradOut = ctx.pswbAgentStep(doc, validateAgentStep({
    name: 'create_gradient_fill',
    arguments: { name: '底边渐变', style: 'linear', angle: 90, startColor: '#000000', endColor: '#000000', startOpacity: 70, endOpacity: 0 }
  }), {});
  assert.equal(gradOut.name, 'create_gradient_fill');

  const styleOut = ctx.pswbAgentStep(doc, validateAgentStep({
    name: 'apply_layer_style',
    arguments: { layerId: 10, dropShadow: { opacity: 45, size: 16 }, stroke: { width: 3, color: '#FFFFFF' } }
  }), {});
  assert.equal(styleOut.name, 'apply_layer_style');

  // Adjustments (color balance / levels / vibrance)
  const madeAdj = [];
  ctx.pswbAgentMake = (_d, kind) => {
    const l = { id: 50 + madeAdj.length, name: kind, typename: 'ArtLayer', kind: 'adjustment', grouped: false };
    madeAdj.push(l);
    doc.activeLayer = l;
    return l;
  };
  for (const adjStep of [
    { name: 'adjust_color_balance', arguments: { layerId: 10, tone: 'shadows', cyanRed: -15, yellowBlue: 20 } },
    { name: 'adjust_levels', arguments: { layerId: 10, blackPoint: 12, gamma: 1.15, whitePoint: 242 } },
    { name: 'adjust_vibrance', arguments: { layerId: 10, vibrance: 18, saturation: 4 } }
  ]) {
    const out = ctx.pswbAgentStep(doc, validateAgentStep(adjStep), {});
    assert.equal(out.name, adjStep.name);
  }
  assert.equal(madeAdj.length, 3);

  // Modify selection & Resize canvas
  let selBox = [10, 10, 110, 110], expanded = 0, feathered = 0;
  doc.selection = {
    get bounds() { return selBox ? selBox.map(px) : (() => { throw Error('none'); })(); },
    invert() { selBox = [0, 0, 1000, 1000]; },
    expand(v) { expanded = v; },
    feather(v) { feathered = v; },
    contract() {}, smooth() {}, border() {}, deselect() { selBox = null; }
  };
  ctx.pswbAgentStep(doc, validateAgentStep({ name: 'modify_selection', arguments: { operation: 'expand', pixels: 8 } }), {});
  ctx.pswbAgentStep(doc, validateAgentStep({ name: 'modify_selection', arguments: { operation: 'feather', pixels: 3 } }), {});
  assert.equal(expanded, 8);
  assert.equal(feathered, 3);

  let wVal = 1000, hVal = 1000;
  doc.width = { as: () => wVal };
  doc.height = { as: () => hVal };
  doc.resizeCanvas = (nw, nh) => { wVal = nw; hVal = nh; };
  const resizeOut = ctx.pswbAgentStep(doc, validateAgentStep({
    name: 'resize_canvas',
    arguments: { operation: 'canvasSize', width: 1200, height: 1500, anchor: 'middleCenter' }
  }), {});
  assert.equal(resizeOut.width, 1200);
  assert.equal(resizeOut.height, 1500);

  // Reorder & Delete / Ungroup
  const moves = [];
  layerA.move = (_target, placement) => moves.push(placement);
  ctx.pswbAgentStep(doc, validateAgentStep({ name: 'reorder_layer', arguments: { layerId: 10, placement: 'back' } }), {});
  assert.equal(moves[0], 'after');

  let removedGroup = false;
  const grpChild = { id: 31, name: '子图', typename: 'ArtLayer', move: (_t, pl) => moves.push(['child', pl]) };
  const grp = { id: 30, name: '编组', typename: 'LayerSet', layers: [grpChild], remove() { removedGroup = true; } };
  doc.layers.push(grp);
  ctx.pswbSelectLayer = id => {
    doc.activeLayer = id === 30 ? grp : id === 31 ? grpChild : id === 20 ? layerB : layerA;
  };
  const ungroupOut = ctx.pswbAgentStep(doc, validateAgentStep({ name: 'delete_layer', arguments: { layerId: 30, ungroupOnly: true } }), {});
  assert.equal(removedGroup, true);
  assert.equal(ungroupOut.ungroupedCount, 1);
});

test('quick actions validate options, execute pswbQuickAction in host VM and serve HTTP routes', async (t) => {
  assert.equal(quickActions.length, 8);
  assert.throws(() => validateQuickAction({ action: 'unknown' }), { status: 400 });
  assert.throws(() => validateQuickAction({ action: 'frequency_split', radius: 200 }), { status: 400 });
  assert.equal(validateQuickAction({ action: 'gradient_scrim', position: 'top' }).options.position, 'top');

  // Test pswbQuickAction layout_guides & undo_last
  const px = n => ({ as: () => n });
  const ctx = createMockHost();
  ctx.pswbPx = n => n;
  const addedGuides = [];
  const hist1 = { id: 1 }, hist2 = { id: 2 };
  const activeLayer = { id: 5, name: '商品', typename: 'ArtLayer', kind: 'pixel', grouped: false, isBackgroundLayer: false };
  const doc = {
    id: 1, name: '主图.psd', width: px(1000), height: px(1000), activeLayer,
    layers: [activeLayer],
    historyStates: [hist1, hist2],
    activeHistoryState: hist2,
    suspendHistory(_name, code) { runInNewContext(code, { $: ctx.$ }); },
    guides: {
      add(dir, pos) { addedGuides.push([dir, pos]); },
      get length() { return addedGuides.length; }
    },
    selection: { get bounds() { throw Error('no sel'); } }
  };
  ctx.pswbHistory = () => ({ id: doc.activeHistoryState.id, index: doc.activeHistoryState.id });
  const guidesRes = ctx.pswbQuickAction(doc, { quickAction: 'layout_guides' });
  assert.equal(guidesRes.guideCount, 8);
  assert.equal(addedGuides.length, 8);

  const undoRes = ctx.pswbQuickAction(doc, { quickAction: 'undo_last' });
  assert.equal(undoRes.historyId, 1);
  assert.equal(doc.activeHistoryState, hist1);

  ctx.app.documents = [doc];
  ctx.app.activeDocument = doc;
  const identity = {documentId:doc.id,activeLayerId:activeLayer.id,historyId:hist1.id};
  for (const {id} of quickActions.filter(item => item.id !== 'quick_export_png')) {
    for (const changed of [{documentId:99},{activeLayerId:99},{historyId:99}]) {
      const native = JSON.parse(ctx.pswbRun({expectedMajor:27,action:'quickAction',quickAction:id,target:{...identity,...changed}}));
      assert.equal(native.code,'photoshop_target_changed',id);
    }
    assert.equal(JSON.parse(ctx.pswbRun({expectedMajor:27,action:'quickAction',quickAction:id})).code,'photoshop_missing_host',id);
  }
  assert.equal(addedGuides.length,8);
  assert.equal(doc.activeHistoryState,hist1);

  // End-to-end HTTP route test on server.mjs
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const dir = await mkdtemp(join(work, 'quick-action-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const quickCalls = [];
  const mockPhotoshop = {
    async photoshopStatus() { return { connected: true, version: '27.2.0', document: { id: 9, name: '主图.psd', layerId: 5, historyId: 42, pid: 100, processStart: 'test-start', width: 800, height: 800 } }; },
    async runPhotoshopQuickAction(args) { quickCalls.push(args); return { action: args.quickAction, message: '已执行测试快捷动作' }; },
    async exportPhotoshopDocument(args) {
      quickCalls.push(args);
      await writeFile(args.outputPath, String(quickCalls.length));
      return { documentId: args.target.documentId, width: 800, height: 800, outputPath: args.outputPath };
    }
  };
  const server = createWorkbench({ dataDirectory: dir, photoshop: mockPhotoshop, panel: { key: Buffer.alloc(32) } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  const base = 'http://127.0.0.1:' + server.address().port;

  let cookie = '';
  async function call(path, method = 'GET', body) {
    const res = await fetch(base + path, {
      method,
      headers: { ...panelHeaders, 'content-type': 'application/json', origin: base, cookie, 'x-pswb-host': '27' },
      body: body && JSON.stringify(body)
    });
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return { status: res.status, data: await res.json() };
  }
  await call('/api/account/register', 'POST', { username: 'quickuser', password: 'strong-password-9' });
  const listRes = await call('/api/photoshop/quick-action', 'GET');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.actions.length, 8);

  const runRes = await call('/api/photoshop/quick-action', 'POST', { action: 'dodge_burn', major: 27 });
  assert.equal(runRes.status, 200);
  assert.equal(runRes.data.action, 'dodge_burn');
  assert.equal(quickCalls[0].quickAction, 'dodge_burn');
  const expectedTarget = {documentId:9,layerId:5,historyId:42,pid:100,processStart:'test-start'};
  const nativeTarget = {major:27,pid:100,processStart:'test-start',documentId:9,activeLayerId:5,historyId:42};
  assert.deepEqual(quickCalls[0].target, nativeTarget);
  for (const {id} of quickActions) {
    const before = quickCalls.length;
    const res = await call('/api/photoshop/quick-action', 'POST', {
      action:id, major:27, expectedTarget:{...expectedTarget,historyId:41}
    });
    assert.equal(res.status,409,id);
    assert.equal(quickCalls.length,before,id);
  }
  for (const key of ['documentId','layerId','pid','processStart']) {
    const before = quickCalls.length;
    const changed = {...expectedTarget, [key]:key === 'processStart' ? 'other-process' : 999};
    assert.equal((await call('/api/photoshop/quick-action', 'POST', {action:'undo_last',major:27,expectedTarget:changed})).status,409);
    assert.equal(quickCalls.length,before);
  }
  assert.equal((await call('/api/photoshop/quick-action','POST',{action:'undo_last',major:27,expectedTarget})).status,200);

  const folder = join(dir, 'exports');
  assert.equal((await call('/api/account/panel', 'PUT', { folder })).status, 200);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const exportOne = () => call('/api/photoshop/quick-action', 'POST', { action: 'quick_export_png', major: 27, expectedTarget });
  const exports = await Promise.all([exportOne(), exportOne()]);
  for (const item of exports) {
    assert.equal(item.status, 200);
    assert.ok(item.data.savedPath.endsWith('.png'));
  }
  const contents = await Promise.all(exports.map(item => readFile(item.data.savedPath, 'utf8')));
  assert.equal(new Set(contents).size, 2);
  for (const call of quickCalls.slice(1)) {
    assert.deepEqual(call.target, nativeTarget);
  }
  const filesBeforeSwitch = (await readdir(folder)).sort();
  mockPhotoshop.exportPhotoshopDocument = async ({outputPath}) => {
    await writeFile(outputPath, 'partial');
    throw Object.assign(new Error('当前 Photoshop 文档已变更'), { code:'photoshop_target_changed' });
  };
  assert.equal((await exportOne()).status, 409);
  assert.deepEqual((await readdir(folder)).sort(), filesBeforeSwitch);
});

test('two Agent exports preserve separate files and reject a mismatched Photoshop receipt', async t => {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, { recursive: true });
  const dir = await mkdtemp(join(work, 'agent-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const initial = { name:'A.psd', major:27, pid:21, processStart:'fixture', documentId:17, activeLayerId:2, historyId:6 };
  let count = 0, reportedId = initial.documentId;
  const session = createAgentSession({
    initial, major:27, useExternal:false, exportFolder:async () => dir, signal:new AbortController().signal,
    photoshop:{ async exportPhotoshopDocument(args) {
      assert.equal(args.target.documentId, initial.documentId);
      await writeFile(args.outputPath, String(++count));
      return {documentId:reportedId, width:100, height:80, outputPath:args.outputPath};
    }}
  });
  t.after(() => session.close());
  const exportJpg = async () => (await session.callTool({name:'export_document',
    arguments:{format:'jpeg',filename:'交付'}})).structuredContent.outputPath;
  const paths = await Promise.all([exportJpg(), exportJpg()]);
  assert.equal(new Set(paths).size, 2);
  assert.ok(paths.every(path => path.endsWith('.jpg')));
  assert.deepEqual((await Promise.all(paths.map(path => readFile(path,'utf8')))).sort(), ['1','2']);
  reportedId++;
  await assert.rejects(exportJpg, {status:409});
  assert.equal((await readdir(dir)).length, 2);
});

test('preflight detects unintentional visible text-overlap without false positives', async () => {
  const doc = { major: 27, pid: 1, processStart: 's', documentId: 3, historyId: 1, activeLayerId: 1, name: '海报', width: 1000, height: 1000, resolution: 72 };
  const layers = [
    { id: 1, name: '主标题', kind: 'text', text: '春季新品', visible: true, opacity: 100, bounds: [100, 100, 500, 180] },
    { id: 2, name: '副标题', kind: 'text', text: '全场五折', visible: true, opacity: 100, bounds: [120, 115, 480, 175] },
    { id: 3, name: '底部说明', kind: 'text', text: '限时三天', visible: true, opacity: 100, bounds: [100, 400, 500, 450] },
    { id: 4, name: '隐藏草稿字', kind: 'text', text: '旧文案', visible: false, opacity: 100, bounds: [100, 100, 500, 180] }
  ];
  const res = await preflightDocument({ inspectAgentDocument: async () => ({ ...doc, layers, layerOffset: 0, nextLayerOffset: null }) }, 27);
  const overlaps = res.findings.filter(f => f.code === 'text-overlap');
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].layerId, 2);
  assert.match(overlaps[0].message, /主标题/);
});

test('panel-agent.js handles #agent-ref-ps capture and #agent-ref-allow shortcut under VM Element DOM', async () => {
  class Element {
    constructor(tag) { this.tag = tag; this.dataset = {}; this.children = []; this.value = ''; this.checked = false; this.text = ''; }
    set textContent(v) { this.children = []; this.text = v; }
    get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
    appendChild(c) { this.children.push(c); }
    setAttribute(n, v) { this[n] = v; }
    addEventListener(t, cb) { this['on' + t] = cb; }
    querySelectorAll(tag) {
      return this.children.flatMap(child => (child.tag === tag ? [child] : []).concat(child.querySelectorAll(tag)));
    }
    focus() {}
  }
  const store = () => ({ getItem(k) { return this[k] || null; }, setItem(k, v) { this[k] = v; }, removeItem(k) { delete this[k]; } });
  const inputs = new Map(Array.from(panelHtml.matchAll(/id="(agent[-\w]*)"/g), ([, id]) => [id, new Element('div')]));
  const el = id => { assert.ok(inputs.has(id), 'Missing ' + id); return inputs.get(id); };
  const create = runInNewContext(agentJs + '\ncreatePanelAgent', {
    document: { createElement: tag => new Element(tag) },
    localStorage: store(), sessionStorage: store(), navigator: {},
    setTimeout: () => 1, clearTimeout: () => {}
  });
  const state = { user: 'pro', slot: '1', slotName: '主力', major: 27, ready: true, imageReady: false, model: 'qa' };
  const controller = create({
    el,
    api: async () => ({ bundledAvailable: true }),
    newRequestId: () => '11111111-1111-4111-8111-111111111111',
    context: () => state,
    openSettings() {},
    capturePsReference: async () => ({ name: 'ps-selection.png', mime: 'image/png', data: 'AAAA' })
  });
  controller.show(true);
  assert.equal(el('agent-ref-ps').hidden, false);
  el('agent-data-consent').checked = true;
  el('agent-data-consent').onchange();
  await el('agent-ref-ps').onclick();
  assert.equal(el('agent-ref-name').textContent, 'ps-selection.png');
  el('agent-prompt').value = '优化画面质感';
  // Before allowing vision review when imageReady=false, send is blocked and shortcut button is shown
  controller.update();
  assert.equal(el('agent-ref-allow').hidden, false);
  assert.equal(el('agent-send').disabled, true);
  el('agent-ref-allow').onclick();
  assert.equal(el('agent-preview').checked, true);
  assert.equal(el('agent-ref-allow').hidden, true);
  assert.equal(el('agent-send').disabled, false);
});

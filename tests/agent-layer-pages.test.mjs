import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { inspectAgentDocument } from '../lib/photoshop.mjs';
import { validateAgentInspection } from '../lib/ps-agent-tools.mjs';

const source = await readFile(new URL('../lib/ps-host.jsx', import.meta.url), 'utf8');
const px = value => ({as: () => value});

function fixture() {
  const context = {};
  runInNewContext(source, context);
  context.pswbHistory = () => ({id:5});
  context.pswbSelection = () => null;
  context.pswbAgentLayerInfo = (layer, parentId) => ({id:layer.id, parentId, name:layer.name});
  const doc = {id:1, name:'海报', typename:'Document', width:px(800), height:px(600), resolution:72};
  const group = {id:900, name:'产品', typename:'LayerSet', parent:doc};
  const child = (id, parent) => ({id, name:'素材' + id, typename:'ArtLayer', parent});
  group.layers = Array.from({length:165}, (_, i) => child(i + 10, group));
  doc.activeLayer = child(1000, doc);
  doc.layers = [group, doc.activeLayer];
  return {doc, inspect: args => JSON.parse(JSON.stringify(context.pswbAgentInspect(doc, args)))};
}

test('layer pages cross group boundaries, keep the active layer and terminate without overlaps', () => {
  const {inspect} = fixture();
  const page = inspect({offset:0, limit:2});
  assert.deepEqual(page.layers.map(({id, parentId}) => [id, parentId]), [[900,null],[10,900]]);
  assert.equal(page.activeLayer.id,1000);
  const ids = page.layers.map(row => row.id);
  let cursor = page.nextLayerOffset;
  while (cursor !== null) {
    const next = inspect({offset:cursor, limit:15});
    assert.equal(next.layerOffset,cursor);
    assert.equal(next.layersTruncated,next.nextLayerOffset !== null);
    ids.push(...next.layers.map(row => row.id));
    cursor = next.nextLayerOffset;
  }
  assert.deepEqual(ids,[900,...Array.from({length:165}, (_, i) => i + 10),1000]);
  const last = inspect({offset:166, limit:1});
  assert.equal(last.nextLayerOffset,null);
  assert.deepEqual(last.activeLayer,last.layers[0]);
  const pastEnd = inspect({offset:167,limit:2});
  assert.equal(pastEnd.nextLayerOffset,null);
  assert.deepEqual(pastEnd.layers,[]);
});

test('the legacy inventory still includes a deep active layer and gives a cursor after its first 160 rows', () => {
  const {inspect} = fixture();
  const state = inspect({});
  assert.equal(state.layers.length,161);
  assert.equal(state.layers.at(-1).id,1000);
  assert.equal(state.nextLayerOffset,160);
  assert.equal(inspect({offset:160}).layers[0].id,169);
});

test('search traverses unmatching groups and paginates matches with the actual group names', () => {
  const {doc, inspect} = fixture();
  doc.layers[0].layers[155].name = 'LOGO / 主色';
  doc.layers[0].layers[163].name = 'Logo / 底色';
  const first = inspect({nameContains:'logo', limit:1});
  assert.equal(first.nameContains,'logo');
  assert.deepEqual(first.layers,[{id:165, parentId:900, name:'LOGO / 主色', groupPath:['产品']}]);
  const last = inspect({nameContains:'logo', offset:first.nextLayerOffset, limit:1});
  assert.deepEqual(last.layers.map(row => row.id),[173]);
  assert.equal(last.nextLayerOffset,null);
  assert.equal(last.activeLayer.id,1000);
  const missing = inspect({nameContains:'不存在'});
  assert.deepEqual(missing.layers,[]);
  assert.equal(missing.nextLayerOffset,null);
  const nested = {id:2000, name:'吊牌', typename:'LayerSet', parent:doc.layers[0]};
  nested.layers = [{id:2001, name:'LOGO / 主色', typename:'ArtLayer', parent:nested}];
  nested.parent.layers.push(nested);
  assert.deepEqual(inspect({nameContains:'LOGO / 主色'}).layers.map(row => [row.id,row.groupPath]),
    [[165,['产品']],[2001,['产品','吊牌']]]);
});

test('rejects invalid inspection options before connecting to Photoshop', async () => {
  for (const options of [{offset:-1},{offset:2.5},{limit:0},{limit:161},{nameContains:''},{includePreview:'false'},{page:2}]) {
    assert.throws(() => validateAgentInspection(options));
    await assert.rejects(inspectAgentDocument({major:21,...options}));
  }
  assert.deepEqual(validateAgentInspection({offset:0,limit:1}),{offset:0,limit:1});
});

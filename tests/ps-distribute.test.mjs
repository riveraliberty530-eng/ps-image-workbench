import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { validateAgentStep } from '../lib/ps-agent-tools.mjs';

const source = await readFile(new URL('../lib/ps-host.jsx',import.meta.url),'utf8');
const step = (axis='horizontal', gapPx) => ({name:'distribute_layers',arguments:{
  layerIds:[4,2,5,3],axis,...(gapPx === undefined ? {} : {gapPx})
}});
const px = n => ({as:()=>n});

function fixture() {
  const rgb = [{name:'RGB',kind:'component'}], originalMask = [0,17,67,185,255], selected = [8,5];
  const context = {app:{version:'21.2',preferences:{}},Units:{PIXELS:'px'},TypeUnits:{POINTS:'pt'},
    DialogModes:{NO:'no'},$:{global:{}}};
  runInNewContext(source,context);
  let mask = originalMask, channels = [], history = 101, calls = 0;
  const doc = {id:70,name:'Poster',typename:'Document',width:px(128),height:px(90),componentChannels:rgb,
    activeChannels:rgb,selection:{
      get bounds(){if (!mask) throw Error('empty'); return [10,10,40,40].map(px);},
      store(c){c.mask = mask;},deselect(){mask = null;},load(c){mask = c.mask;}
    },channels:{add(){const c = {remove(){channels = channels.filter(x=>x!==c);}};channels.push(c);return c;}},
    get activeHistoryState(){return {history,mask,channels:[...channels],ids:[...selected],
      bounds:doc.layers.map(layer=>[...layer.edges])};},
    set activeHistoryState(snapshot){({history,mask,channels} = snapshot);
      selected.splice(0,selected.length,...snapshot.ids);doc.activeLayer=doc.layers.find(l=>l.id===selected.at(-1));
      doc.layers.forEach((layer,i)=>layer.edges=[...snapshot.bounds[i]]);},
    suspendHistory(){calls++;context.$.global.__pswbOperation();history++;}
  };
  function make(id,edges) {
    return {id,name:'art '+id,typename:'ArtLayer',parent:doc,edges,linkedLayers:[],
      get bounds(){return this.edges.map(px);},
      translate(dx,dy){assert.deepEqual(selected,[id]);assert.equal(mask,null);
        this.edges = this.edges.map((v,i)=>v+(i%2?dy:dx));if (this.fail) throw Error('injected failure');}
    };
  }
  doc.layers = [make(2,[1,2,11,9]),make(4,[22,18,39,28]),make(3,[40,34,52,49]),
    make(5,[91,70,101,80]),make(8,[7,10,15,25])];
  doc.activeLayer=doc.layers[3];context.app.activeDocument=doc;context.app.documents=[doc];
  context.pswbDistributionSelection=()=>[...selected];
  context.pswbSelectLayer=(id,add)=>{if (!add) selected.length=0;selected.push(id);doc.activeLayer=doc.layers.find(l=>l.id===id);};
  context.pswbPx=n=>n;
  context.pswbHistory=()=>({id:history});
  context.pswbDistributionGroupData=()=>null;
  function run(command=step()) {
    const pin = {documentId:70,historyId:history,activeLayerId:doc.activeLayer.id};
    return JSON.parse(context.pswbRun({expectedMajor:21,action:'agentApply',steps:[command],target:pin}));
  }
  return {doc,run,context,selected,originalMask,get mask(){return mask;},get alpha(){return channels.length;},get calls(){return calls;}};
}

test('validates explicit distribution IDs, edge spacing and axis', () => {
  assert.deepEqual(validateAgentStep(step('vertical',0)),step('vertical',0));
  for (const args of [{layerIds:[1,2]}, {layerIds:[1,1,2]}, {layerIds:Array.from({length:41},(_,i)=>i)},
    {layerIds:[1,2,'3']}, {axis:'diagonal'}, {gapPx:-1}, {gapPx:1.5}, {gapPx:30001}]) {
    assert.throws(()=>validateAgentStep({name:'distribute_layers',arguments:{...step().arguments,...args}}));
  }
});

test('distributes unequal widths by edge gap, pins endpoints and restores feather mask, multiselection and stacking', () => {
  const f = fixture(), before = f.doc.layers.map(l=>[...l.edges]);
  const result = f.run(), out = result.value.steps[0];
  assert.deepEqual(out.layerIds,[2,4,3,5]);
  assert.deepEqual(out.actualGaps,[17,17,17]);assert.equal(out.movedCount,2);
  assert.deepEqual(out.layers.map(l=>l.after),[[1,2,11,9],[28,18,45,28],[62,34,74,49],[91,70,101,80]]);
  assert.deepEqual(f.doc.layers[4].edges,before[4]);assert.deepEqual(f.doc.layers.map(l=>l.id),[2,4,3,5,8]);
  assert.equal(f.mask,f.originalMask);assert.equal(f.alpha,0);assert.deepEqual(f.selected,[8,5]);
  assert.equal(f.calls,1);assert.equal(result.value.activeLayerId,5);
  const again = f.run();
  assert.equal(again.value.steps[0].movedCount,0);assert.equal(f.mask,f.originalMask);
});

test('balances a fractional gap and applies exact vertical and zero-pixel spacing', () => {
  const f = fixture();
  f.doc.layers[3].edges=[90,70,100,80];
  const auto = f.run().value.steps[0];
  assert.equal(auto.gapPx,50/3);assert.deepEqual(auto.actualGaps,[17,16,17]);
  assert.deepEqual(f.run(step('vertical',4)).value.steps[0].actualGaps,[4,4,4]);
  const zero = f.run(step('vertical',0)).value.steps[0];
  assert.deepEqual(zero.actualGaps,[0,0,0]);assert.equal(zero.layers.at(-1).after[1],34);
  assert.deepEqual(zero.layers.map(l=>l.after[0]),auto.layers.map(l=>l.after[0]));
});

test('uses layer ID as a stable tie-breaker and permits a fixed spacing that extends beyond the former end', () => {
  const f=fixture();
  f.doc.layers[0].edges=[1,2,11,9]; f.doc.layers[1].edges=[1,18,18,28];
  const result=f.run(step('horizontal',20)).value.steps[0];
  assert.deepEqual(result.layerIds,[2,4,3,5]); assert.equal(result.layers.at(-1).after[2],110);
  assert.deepEqual(result.actualGaps,[20,20,20]);
});

test('uses the artboard rectangle for its children and refuses movement of an entire artboard', () => {
  const f=fixture(), board={id:77,typename:'LayerSet',linkedLayers:[],layers:f.doc.layers.slice(0,4),parent:f.doc};
  for (const layer of board.layers) layer.parent=board;
  f.doc.layers=[board,f.doc.layers[4]];
  f.context.pswbDistributionGroupData=group=>group===board?[0,0,103,80]:null;
  const plan=args=>f.context.pswbDistributionPlan(f.doc,args);
  assert.equal(plan(step().arguments).parent.id,77);
  assert.throws(()=>plan(step('horizontal',21).arguments),{code:'photoshop_distribute_space'});
  assert.throws(()=>plan({axis:'horizontal',layerIds:[77,8,5]}),{code:'photoshop_distribute_scope'});
  board.allLocked=true;
  assert.throws(()=>plan(step().arguments),{code:'photoshop_align_locked'});
});

test('rejects unsafe IDs, lock/link state, clipping, cross-parent selection, channel targeting and insufficient space', () => {
  for (const [mutation,code] of [
    [(f,s)=>s.arguments.layerIds=[2,4,4],'photoshop_distribute_args'],
    [(f,s)=>s.arguments.layerIds=[2,4,98],'photoshop_distribute_scope'],
    [f=>f.doc.layers[0].isBackgroundLayer=true,'photoshop_align_locked'],
    [f=>f.doc.layers[0].positionLocked=true,'photoshop_align_locked'],
    [f=>f.doc.layers[0].linkedLayers=[f.doc.layers[4]],'photoshop_align_linked'],
    [f=>f.doc.layers[0].grouped=true,'photoshop_distribute_scope'],
    [f=>{const g=f.doc.layers[4];g.typename='LayerSet';g.layers=[f.doc.layers.splice(2,1)[0]];g.layers[0].parent=g;},'photoshop_distribute_scope'],
    [f=>{const g=f.doc.layers[0];g.typename='LayerSet';g.layers=[{typename:'ArtLayer',allLocked:true}];},'photoshop_align_locked'],
    [f=>f.doc.activeChannels=[{name:'Mask',kind:'mask'}],'photoshop_channel_target'],
    [f=>f.doc.layers[0].edges[2]=100,'photoshop_distribute_space'],
    [(f,s)=>s.arguments.gapPx=40,'photoshop_distribute_space']
  ]) {
    const f=fixture(), command=step();mutation(f,command);
    const before=f.doc.layers.map(l=>[...l.edges]), result=f.run(command);
    assert.equal(result.code,code);assert.equal(result.rolledBack,true);
    assert.deepEqual(f.doc.layers.map(l=>l.edges),before);assert.equal(f.alpha,0);assert.equal(f.mask,f.originalMask);
  }
});

test('rolls back all previous moves and the alpha channel on native failure or a bad geometry readback', () => {
  for (const badReadback of [false,true]) {
    const f=fixture(), layer=f.doc.layers[2], before=f.doc.layers.map(l=>[...l.edges]);
    if (badReadback) layer.translate=()=>{layer.edges[1]++;};
    else layer.fail=true;
    const result=f.run();
    assert.equal(result.code,badReadback?'photoshop_distribute_verify':'photoshop_native_error');
    assert.equal(result.rolledBack,true);assert.deepEqual(f.doc.layers.map(l=>l.edges),before);
    assert.deepEqual(f.selected,[8,5]);assert.equal(f.mask,f.originalMask);assert.equal(f.alpha,0);
    assert.equal(f.calls,1);
  }
});

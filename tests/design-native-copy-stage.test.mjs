import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import {runDesignAgent} from '../lib/design-agent.mjs';
import {refineDesignPrompt} from '../lib/design-brief.mjs';
import {designFor, userIntent} from '../lib/design-routing.mjs';

const title = '日常随行';
const mixedRequest = '把当前画布上的苔绿色帆布托特包首稿做成一张极简商品主图，保留原片图层。' +
  '在同一张画布调用图像模型，以当前照片为唯一参考重新拍出一层无字商品摄影：保住同款托特的双提手、大贴袋、麦色走线和帆布质感，' +
  '用柔和棚拍光，让商品稍靠右，左上给标题留干净空间。把这张新摄影回贴为独立图层，' +
  '再用 Photoshop 的独立可编辑文字图层排上主标题「日常随行」。标题要清晰，别挡住包或提手。整张只用这四个字，不加标志、价格或宣传数字。';
const cleanPhoto = '以当前照片为参考，保持苔绿色帆布包双提手和大贴袋的比例，清晰呈现麦色走线。' +
  '商品稍靠右，左上留出均匀的浅色背景，暖灰台面承接柔和的接触阴影。只交付无字摄影底图。';
const config = {model:'stage-fixture'};
const base = {config, request:mixedRequest, tool:'edit_canvas_image', draft:'保持双提手，商品靠右，左上留白。'};

test('canvas photography withholds the future headline from each organizer input while retaining product art direction', async () => {
  let inspected = false;
  const result = await refineDesignPrompt({...base, nativeCopy:[title],
    draft:'柔和棚拍光、帆布织纹；随后以独立文字层添加「日常随行」。',
    brief:{deliverable:'商品摄影及可编辑海报',layout:'包身靠右，后期排标题「日常随行」。'},
    history:[{role:'user',content:'浅色背景，主标题「日常随行」。'},
      {role:'assistant',content:'采用柔光，在 Photoshop 中另排日常随行。'}],
    ask(_config, message) {
      const input = JSON.parse(message.prompt);
      for (const field of ['request','draft','brief','history']) {
        assert(!JSON.stringify(input[field] ?? null).includes(title), field + ' exposed the future text');
      }
      assert(!message.prompt.includes(title), 'The headline must also stay out of extra organizer fields.');
      assert(!message.system.includes(title), 'The headline must not be relocated into system instructions.');
      assert.match(message.prompt,/帆布|托特/);
      assert.match(message.prompt,/走线|双提手/);
      inspected = true;
      return cleanPhoto;
    }});
  assert(inspected);
  assert.equal(result,cleanPhoto);
});

for (const [kind, contamination] of [
  ['headline', '左上角排入「日常随行」。'],
  ['later Photoshop edit', '随后在 Photoshop 中新建独立可编辑文字图层，把主标题排在左上方。']
]) {
  test('the organizer rewrites a photography prompt containing a ' + kind + ' exactly once', async () => {
    let requests = 0;
    const output = await refineDesignPrompt({...base, nativeCopy:kind === 'headline' ? [title] : [],
      ask() {return ++requests === 1 ? cleanPhoto + contamination : cleanPhoto;}});
    assert.equal(requests,2);
    assert.equal(output,cleanPhoto);
  });
}

test('photography may preserve lettering printed on the actual bag without accepting new poster copy', async () => {
  const request = '按源图保留包身现有的 FIELD 18 印花和颜色，调整背景光，另用 Photoshop 文字层添加标题『日常随行』。';
  const expected = '保留源图帆布包胸前的 FIELD 18 印花与原色。调整背景光，包身靠右，左侧留白，不添加新的文字。';
  let count = 0;
  const result = await refineDesignPrompt({...base, request, draft:'保留源图包身 FIELD 18 印花。', nativeCopy:[title],
    ask(_config,message) {count++;assert.match(message.prompt,/FIELD 18/);return expected;}});
  assert.equal(result,expected);
  assert.equal(count,1);
});

test('flat artwork retains required copy and the explicit verbatim path still bypasses the organizer', async () => {
  const flat = '浅灰棚拍商品海报，主标题准确印上「日常随行」，一并渲染在最终图像中。';
  const output = await refineDesignPrompt({...base, request:flat, requiredCopy:[title],
    ask(_config,message) {assert.deepEqual(JSON.parse(message.prompt).requiredCopy,[title]);return flat;}});
  assert.equal(output,flat);
  const exact = await refineDesignPrompt({...base, request:'原样生图：' + flat,
    ask() {assert.fail('verbatim flat artwork must not make a text request');}});
  assert.equal(exact,flat);
});

test('short native labels do not remove photographic details or units from the source brief', async () => {
  const photo = 'An A-line canvas bag under DAYLIGHT with 8 mm stitches. Leave a clear strip above the product.';
  const request = photo + ' Native titles 「A」「8」「DAY」 will be added on separate layers.';
  const result = await refineDesignPrompt({...base, request, nativeCopy:['A','8','DAY'],
    ask(_config, message) {
      const {request} = JSON.parse(message.prompt);
      assert(request.includes(photo));
      assert.doesNotMatch(request, /「A」|「8」|「DAY」/);
      return photo;
    }});
  assert.equal(result, photo);
});

test('a conflicting verbatim title is returned for clarification before dispatch while clean verbatim photography stays exact', async () => {
  const ask = () => assert.fail('Verbatim image descriptions must not be rewritten');
  await assert.rejects(refineDesignPrompt({...base, nativeCopy:[title], request:'原样生图：左上印上「日常随行」。', ask}), /尚未提交/);
  assert.equal(await refineDesignPrompt({...base, nativeCopy:[title], request:'原样生图：' + cleanPhoto, ask}), cleanPhoto);
});

for (const [caseName, request] of [
  ['actual canvas commission',mixedRequest],
  ['explicit second stage','先做无字照片，再用 Photoshop 文字层加标题『日常随行』。']
]) {
  test('native headline delivery is enforced when the planner omits editableText for the ' + caseName, () => {
    const intent = userIntent(request);
    const action = {type:'tool',name:'edit_canvas_image',design:{route:'canvas',direction:'以当前照片为源重新棚拍。'}};
    const plan = designFor(action,intent);
    assert.equal(plan.editableText,true);
    assert.deepEqual(plan.textLayers,[title]);
  });
}

test('a completely text-free photo with no text layers never acquires a native headline obligation', () => {
  const intent = userIntent('以当前照片为参考，重拍一张苔绿色帆布包主图。整图无字，没有文字层，不需要标题。');
  const plan = designFor({type:'tool',name:'edit_canvas_image',
    design:{route:'canvas',direction:'整图只呈现商品、布料纹理与柔光。'}},intent);
  assert.equal(plan.editableText,false);
  assert.deepEqual(plan.textLayers,[]);
});

test('two contaminated organizer attempts stop the real Agent before image dispatch or Photoshop writes', async t => {
  let refinements = 0;
  const http = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const frame = JSON.parse(body.messages.at(-1).content);
    let answer;
    if (frame.stage === 'edit_canvas_image') {
      refinements++;
      answer = cleanPhoto + '随后在 Photoshop 中新建文字层排入「日常随行」。';
    } else {
      answer = JSON.stringify({type:'tool',name:'edit_canvas_image',arguments:{prompt:'苔绿色帆布包，左上留白。'},
        design:{route:'canvas',direction:'重拍无字商品摄影，另排标题。'}});
    }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{message:{content:answer}}]}));
  });
  await new Promise(resolve => http.listen(0,'127.0.0.1',resolve));
  t.after(async () => {http.closeAllConnections();await new Promise(resolve => http.close(resolve));});
  const calls = [];
  const client = {
    async listTools() {
      return {tools:['inspect_document','edit_canvas_image','create_text'].map(name=>({
        name, inputSchema:{type:'object',properties:{}}
      }))};
    },
    async callTool({name}) {
      calls.push(name);
      if (name !== 'inspect_document') return {isError:true,content:[{type:'text',text:'Unexpected image dispatch'}]};
      return {content:[{type:'text',text:JSON.stringify({documentId:7,activeLayerId:3,name:'托特包',
        width:1024,height:1024,layers:[{id:3,kind:'normal',name:'原片'}]})}]};
    }
  };
  const run = await runDesignAgent({config:{...config,key:'fixture',baseUrl:'http://127.0.0.1:' + http.address().port},
    prompt:mixedRequest,client});
  assert.equal(run.status,'stopped',run.message);
  assert.deepEqual(calls,['inspect_document']);
  assert.equal(refinements,2);
  assert(run.steps.some(step=>step.tool==='refine_image_prompt' && step.status==='failed'));
});

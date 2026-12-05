import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { requestMapped, validateMapped } from './mapped-provider.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64');
const gen = 'images/generations';
const edit = 'images/edits';
const chat = 'chat/completions';
const config = (baseUrl, mappings) => ({ model:'vendor/model', key:'fixture-key', baseUrl, mappings });
const sync = {path:'images/{model}',body:{caption:'{{prompt}}'},result:{base64:'gallery.0.bytes'}};

async function mock(t, handle) {
  const calls = [];
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const call = {url:req.url,method:req.method,headers:req.headers,input};
    calls.push(call);
    const [status, output] = handle(call,calls.length);
    res.writeHead(status, {'content-type':Buffer.isBuffer(output) ? 'image/png' : 'application/json'});
    res.end(Buffer.isBuffer(output) ? output : JSON.stringify(output));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{ server.close(resolve); server.closeAllConnections(); }));
  return {origin:'http://127.0.0.1:'+server.address().port,calls};
}

test('maps custom header, model path, nested image fields, references and selection', async t=>{
  const {origin,calls} = await mock(t,()=>[200,{gallery:[{bytes:png.toString('base64')}]}]);
  const src = {bytes:png,mime:'image/png'};
  const body = {settings:{model:'{{model}}',width:'{{width}}',height:'{{height}}',transparent:'{{transparent}}'},
    caption:'{{prompt}}',sources:'{{referenceDataUrls}}',mask:'{{maskBase64}}'};
  const cfg = {...config(origin+'/api', {[edit]:{...sync,body}}),
    auth:{header:'X-API-Key',prefix:''}, headers:{'X-Job-Type':'custom'}};
  const result = await requestMapped(cfg,'image',{prompt:'测试内容',size:'320x240',transparent:false,references:[src,src],mask:png},{route:edit});
  assert.deepEqual(result,{bytes:png,mime:'image/png'});
  assert.equal(calls[0].url,'/api/images/vendor%2Fmodel');
  assert.equal(calls[0].headers['x-api-key'],'fixture-key');
  assert.equal(calls[0].headers['x-job-type'],'custom');
  assert.equal(calls[0].headers.authorization,undefined);
  assert.deepEqual(calls[0].input,{settings:{model:'vendor/model',width:320,height:240,transparent:false},caption:'测试内容',
    sources:Array(2).fill('data:image/png;base64,'+png.toString('base64')),mask:png.toString('base64')});
});

test('polls one submitted job to completion, sends no credentials on result download', async t=>{
  const {origin,calls} = await mock(t,(call,n)=>{
    if (call.method === 'POST') return [202,{queued:{job:123}}];
    if (call.url === '/result.png') return [200,png];
    return [200,n===2?{status:'running'}:{status:'succeeded',files:['/result.png']}];
  });
  const operation = {path:'start',body:{caption:'{{prompt}}'},result:{url:'files.0'},
    poll:{id:'queued.job',path:'job?id={id}',status:'status',done:['succeeded'],failed:['failed'],intervalMs:100}};
  const events = [];
  const transport = {headers:()=>({'Idempotency-Key':'mock-op'}),dispatch:()=>events.push('submit'),
    response:status=>events.push(status),receipt:data=>{if(data.task_id) events.push(data.task_id);}};
  const result = await requestMapped({...config(origin,{[gen]:operation}),transport},'image',{prompt:'示例'},{route:gen});
  assert.deepEqual(result.bytes,png);
  assert.deepEqual(calls.map(c=>c.method+' '+c.url),['POST /start','GET /job?id=123','GET /job?id=123','GET /result.png']);
  assert.deepEqual(events,['submit',202,'123']);
  assert.equal(calls[1].headers.authorization,'Bearer fixture-key');
  assert.equal(calls[1].headers['idempotency-key'],undefined);
  assert.equal(calls.at(-1).headers.authorization,undefined);
});

test('only explicit billing refusal on submission permits failover', async t=>{
  const {origin,calls}=await mock(t,call=>{
    if(call.input?.caption==='quota' || call.method==='GET') return [402,{error:{code:'insufficient_quota',message:'fixture-key'}}];
    if(call.input?.caption==='limit') return [429,{error:{code:'rate_limit_exceeded'}}];
    return [201,{job:'a'}];
  });
  const polling={...sync,poll:{id:'job',path:'job/{id}',status:'status',done:['done'],failed:['failed'],intervalMs:100}};
  const cfg=config(origin,{[gen]:polling});
  for(const [prompt,quota,uncertain] of [['quota',true,false],['limit',false,false],['poll quota',false,true]]) {
    await assert.rejects(requestMapped(cfg,'image',{prompt},{route:gen}),err=>{
      assert.equal(Boolean(err.billingRefused),quota);
      assert.equal(Boolean(err.uncertain),uncertain);
      assert(!err.message.includes('fixture-key'));
      return true;
    });
  }
  assert.equal(calls.filter(c=>c.method==='POST').length,3);
});

test('poll timeout never resubmits, and task IDs cannot select another origin', async t=>{
  const {origin,calls}=await mock(t,(call)=>[200,call.method==='POST'?{id:'//example.invalid/abc'}:{state:'running'}]);
  const operation={...sync,poll:{id:'id',path:'tasks/{id}',status:'state',done:['ok'],failed:['bad'],intervalMs:100}};
  await assert.rejects(requestMapped(config(origin,{[gen]:operation}),'image',{prompt:'demo'},{route:gen,timeoutMs:450}),{uncertain:true});
  assert.equal(calls.filter(c=>c.method==='POST').length,1);
  assert(calls.some(c=>c.url==='/tasks/%2F%2Fexample.invalid%2Fabc'));
  assert.throws(()=>validateMapped(config(origin,{[gen]:{...operation,path:'//example.invalid/post'}}),'image'));
  assert.throws(()=>validateMapped(config(origin,{[gen]:{...operation,poll:{...operation.poll,path:'https://example.invalid/{id}'}}}),'image'));
});

test('text response and raw image can both use custom request contracts', async t=>{
  const {origin,calls}=await mock(t,call=>call.url==='/text'?[200,{reply:[{text:'完成'}]}]:[200,png]);
  const cfg=config(origin,{[chat]:{path:'/text',body:{request:'{{prompt}}',instructions:'{{system}}',attachment:'{{referenceDataUrl}}'},result:{text:'reply.0.text'}}});
  cfg.auth=false;
  assert.equal(await requestMapped(cfg,'vision',{prompt:'描述图像',system:'简洁',reference:{bytes:png,mime:'image/png'}},{route:chat}),'完成');
  assert.equal(calls[0].headers.authorization,undefined);
  assert.equal(calls[0].input.attachment,'data:image/png;base64,'+png.toString('base64'));
  const image=await requestMapped(config(origin,{[gen]:{...sync,result:{binary:true}}}),'image',{prompt:'example'},{route:gen});
  assert.deepEqual(image.bytes,png);
});

test('missing mask and multi-reference bindings fail before the submit', async t=>{
  const {origin,calls}=await mock(t,()=>[200,{}]);
  const operation={...sync,body:{text:'{{prompt}}',src:'{{referenceBase64}}'}};
  const cfg=config(origin,{[edit]:operation});
  const file={bytes:png,mime:'image/png'};
  await assert.rejects(requestMapped(cfg,'image',{prompt:'x',references:[file],mask:png},{route:edit}),/蒙版/);
  await assert.rejects(requestMapped(cfg,'image',{prompt:'x',references:[file,file]},{route:edit}),/参考图/);
  assert.equal(calls.length,0);
});

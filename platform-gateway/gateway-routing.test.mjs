import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { normalizeChannels } from './channels.mjs';
import { createGateway } from './gateway.mjs';
import { createUser, login, openStore } from './database.mjs';

const gen = 'images/generations', edit = 'images/edits', chat = 'chat/completions';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQH/fNBkWQAAAABJRU5ErkJggg==', 'base64');
const operation = () => randomUUID() + '.1';

test('channel validation exposes only aliases and their configured operations', () => {
  const base = { baseUrl:'https://provider.example/api/v1', model:'physical-model', key:'fixture' };
  const first = { name:'First', image:{ ...base, alias:'studio', operations:[gen] } };
  const second = { name:'Second', image:[
    { ...base, alias:'studio', operations:[edit] }, { ...base, alias:'large' }
  ] };
  const router = normalizeChannels({ channels:[first, second] });
  assert.deepEqual(router.catalog, [
    { id:'studio', type:'image', endpoints:['/'+gen, '/'+edit] },
    { id:'large', type:'image', endpoints:['/'+gen, '/'+edit] }
  ]);
  assert.deepEqual(router.resolve('studio',edit).map(x => x.name), ['Second']);
  assert.throws(() => normalizeChannels({ channels:[first, {...first}] }), /唯一/);
  assert.throws(() => normalizeChannels({ channels:[{ name:'a', image:{ ...base, operations:[chat] } }] }), /operations/);
  assert.throws(() => normalizeChannels({ channels:[{ name:'a', image:{ ...base, protocol:'adapter', adapter:'missing' } }] }), /适配器/);
  const legacy = normalizeChannels({ primary:{image:base}, alternate:{image:{...base, model:'fallback-physical'}} });
  assert.deepEqual(legacy.resolve(base.model,gen).map(x => x.config.model), ['physical-model','fallback-physical']);
});

test('HTTP routes named models, retains receipts across catalog changes and scopes upstream idempotency to accounts', async t => {
  const scratch = fileURLToPath(new URL('../work/gateway-acceptance/',import.meta.url));
  await mkdir(scratch,{recursive:true});
  const directory = await mkdtemp(join(scratch,'routing-'));
  const calls = [];
  const cache = new Map();
  const upstream = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const key = req.headers['idempotency-key'];
    calls.push({ path:req.url, model:body.model ?? body.engine, key, op:req.headers['x-client-request-id'] });
    if (req.url.startsWith('/one/') && body.prompt === 'quota') {
      res.writeHead(402,{'content-type':'application/json'}); return res.end('{"error":{"code":"insufficient_quota"}}');
    }
    if (body.prompt === 'rate') {
      res.writeHead(429,{'content-type':'application/json'}); return res.end('{"error":{"code":"rate_limit_exceeded"}}');
    }
    if (req.url === '/custom/render') {
      res.setHeader('content-type','application/json');
      return res.end(JSON.stringify({pictures:[{content:png.toString('base64')}]}));
    }
    if (req.url.endsWith(chat)) {
      if (!cache.has(key)) cache.set(key, body.messages.at(-1).content);
      return res.end(JSON.stringify({choices:[{message:{content:cache.get(key)}}]}));
    }
    res.setHeader('content-type','image/png');
    res.end(png);
  });
  async function listen(server) {
    await new Promise(ok => server.listen(0,'127.0.0.1',ok));
    return 'http://127.0.0.1:' + server.address().port;
  }
  async function close(server) {
    if (!server?.listening) return;
    server.closeAllConnections();
    await new Promise(ok => server.close(ok));
  }
  let gateway;
  t.after(async () => { await close(gateway); await close(upstream); await rm(directory,{recursive:true,force:true}); });
  const api = await listen(upstream);
  const role = (prefix, model, alias) => ({baseUrl:api+'/'+prefix+'/v1', key:'fixture', model, alias});
  const channels = [
    { name:'first', image:{...role('one','render-v4','art'), operations:[gen]}, vision:role('one','text-physical','writer') },
    { name:'second', image:role('two','paint-v8','art') },
    { name:'third', image:{ protocol:'http-json', model:'vendor-v9', alias:'custom', baseUrl:api+'/custom', auth:false,
      mappings:{
        [gen]:{path:'render',body:{engine:'{{model}}',description:'{{prompt}}'},result:{base64:'pictures.0.content'}},
        [edit]:{path:'paint',body:{engine:'{{model}}',description:'{{prompt}}',photo:'{{referenceBase64}}'},result:{binary:true}}
      } } },
    { name:'fourth', image:{ protocol:'adapter', model:'physical-sdk', alias:'sdk', adapter:'local-sdk', operations:[gen] } }
  ];
  let sdkCalls = 0;
  const adapters = new Map([['local-sdk',async (cfg, role, params, options) => {
    assert.equal(options.route,gen);
    assert.equal(role,'image');
    sdkCalls++;
    cfg.transport.dispatch();
    cfg.transport.response(200,new Headers({'x-request-id':'sdk-42'}));
    return {bytes:params.prompt === 'invalid' ? Buffer.from('broken') : png, mime:'text/html'};
  }]]);
  const db = openStore(directory), password = randomBytes(18).toString('hex');
  await createUser(db,'wd.one',password); await createUser(db,'wd.two',password);
  const user = await login(db,{username:'wd.one',password});
  const other = await login(db,{username:'wd.two',password}); db.close();
  gateway=createGateway({directory,providers:{channels},adapters});
  let base=await listen(gateway);
  function post(route, fields, id=operation(), account=user) {
    const form = fields instanceof FormData;
    return fetch(base+'/v1/'+route,{method:'POST',headers:{
      authorization:'Bearer '+account.token,'idempotency-key':id,...(!form && {'content-type':'application/json'})
    },body:form ? fields : JSON.stringify(fields)});
  }
  const quotaJob = operation();
  const genBody={model:'art',prompt:'quota'};
  assert.equal((await post(gen,genBody,quotaJob)).status,200);
  assert.deepEqual(calls.map(x=>[x.path,x.model]), [['/one/v1/'+gen,'render-v4'],['/two/v1/'+gen,'paint-v8']]);
  assert.equal((await post(gen,{model:'art',prompt:'rate'})).status,502);
  assert.equal(calls.length,3);
  assert.equal((await post(gen,{model:'writer',prompt:'role mismatch'})).status,400);
  const form=new FormData();
  form.set('model','custom'); form.set('prompt','mask'); form.set('image',new Blob([png]),'source.png'); form.set('mask',new Blob([png]),'mask.png');
  assert.equal((await post(edit,form)).status,422);
  assert.equal(calls.length,3);
  const mapped=await post(gen,{model:'custom',prompt:'structured'});
  assert.deepEqual(Buffer.from(await mapped.arrayBuffer()),png);
  assert.equal(calls.at(-1).path,'/custom/render');
  assert.equal(calls.at(-1).model,'vendor-v9');
  const shared=operation();
  for (const [acct,content] of [[user,'one'],[other,'two']]) {
    const reply=await post(chat,{model:'writer',messages:[{role:'user',content}]},shared,acct);
    const body=await reply.json();
    assert.equal(body.model,'writer'); assert.equal(body.choices[0].message.content,content);
  }
  const sdk=await post(gen,{model:'sdk',prompt:'good'});
  assert.equal(sdk.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await sdk.arrayBuffer()),png);
  assert.equal((await post(gen,{model:'sdk',prompt:'invalid'})).status,502);
  assert.equal(sdkCalls,2);
  await close(gateway);
  gateway=createGateway({directory,providers:{channels:[channels[2]]}});
  base=await listen(gateway);
  assert.equal((await post(gen,genBody,quotaJob)).status,200);
  assert.equal((await post(gen,{...genBody,prompt:'different'},quotaJob)).status,409);
  assert.equal((await post(gen,genBody)).status,400);
  const audit=openStore(directory);
  assert.deepEqual(audit.prepare('SELECT upstream,model,outcome FROM attempts WHERE op=? ORDER BY id').all(quotaJob).map(row=>[row.upstream,row.model,row.outcome]),
    [['first','render-v4','quota'],['second','paint-v8','completed']]);
  audit.close();
});

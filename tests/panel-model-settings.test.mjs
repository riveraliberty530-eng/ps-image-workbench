import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createWorkbench } from '../server.mjs';

async function start(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('panel discovers before saving and reuses only the same account, preset, role and normalized base', async t => {
  const hits = [];
  const upstream = await start(createServer((req, res) => {
    hits.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({data: [{id: 'gpt-image-2.6'}, {id: 'gpt-6.1-sol'}]}));
  }), t);
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, {recursive:true});
  const directory = await mkdtemp(join(work, 'panel-catalog-'));
  const protector = async (direction, value) => direction === 'protect' ?
    Buffer.from(value).toString('base64') : Buffer.from(value, 'base64').toString('utf8');
  const base = await start(createWorkbench({dataDirectory:directory, protector, panel:{key:Buffer.alloc(32)}}), t);
  let cookie = '';
  async function call(path, method, body, slot='1', status=200) {
    const r = await fetch(base + path, { method, headers:{
      ...panelHeaders, 'content-type':'application/json', origin:base, cookie, 'x-pswb-preset':slot
    }, body:body && JSON.stringify(body) });
    assert.equal(r.status, status);
    if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    return r.json();
  }
  const models = (draft, slot, status) => call('/api/models', 'POST', draft, slot, status);
  const key = 'fixture-image-token';
  await models({role:'image', baseUrl:upstream, key}, '1', 401);
  await call('/api/account/register','POST',{username:'first-user',password:'first-test-password'});
  const fresh = await call('/api/state','GET');
  assert.equal(fresh.image.baseUrl, '');
  assert.equal(fresh.vision.baseUrl, 'https://api.x.ai/v1');
  const draft = {role:'image',baseUrl:upstream+'/tenant/v1/images/edits',key};
  const list = await models(draft);
  assert.equal(list.baseUrl, upstream+'/tenant/v1');
  assert(list.models.some(m => m.id === 'gpt-image-2.6' && m.kind === 'image'));
  assert(!JSON.stringify(list).includes(key));
  assert.equal((await call('/api/state','GET')).image.hasKey, false);

  const same = upstream+'/tenant';
  for (const invalid of ['paste two-tokens', 'fixture复制']) {
    await call('/api/settings', 'PUT', { image: { baseUrl: same, model: 'fixture', key: invalid } }, '1', 400);
    await models({ role: 'image', baseUrl: same, key: invalid }, '1', 400);
  }
  assert.equal((await call('/api/state','GET')).image.hasKey, false);
  await call('/api/settings','PUT',{
    image:{baseUrl:same,model:'gpt-image-2.6',key},vision:{baseUrl:same,model:'gpt-6.1-sol',key:'fixture-text-token'}
  });
  // Exercise migration with a real 0.3.0-style on-disk URL.
  const profile = join(directory,'profiles',(await readdir(join(directory,'profiles')))[0],'settings.json');
  const previous = JSON.parse(await readFile(profile,'utf8'));
  previous.image.baseUrl = same;
  await writeFile(profile,JSON.stringify(previous),'utf8');
  assert.equal((await call('/api/state','GET')).image.baseUrl, same+'/v1');
  await models({role:'image',baseUrl:same+'/v1/models/'});
  await models({role:'vision',baseUrl:same+'/v1/chat/completions'});
  const updated = await call('/api/settings','PUT',{image:{baseUrl:same+'/v1/images/generations',model:'custom-id'}});
  assert.equal(updated.image.hasKey, true);
  assert.equal(updated.image.baseUrl,same+'/v1');
  await models({role:'image',baseUrl:upstream+'/other-tenant'},'1',400);
  await models({role:'vision',baseUrl:same},'2',400);
  await models({role:'other',baseUrl:same},'1',400);
  await models({role:'image',baseUrl:upstream+'/second-tenant',key:'fixture-draft-token'},'2');
  assert.equal((await call('/api/state','GET',undefined,'2')).image.hasKey, false);
  await call('/api/account/logout','POST',{});
  await call('/api/account/register','POST',{username:'second-user',password:'second-test-password'});
  await models({role:'image',baseUrl:same},'1',400);
  assert.deepEqual(hits,[
    ['GET','/tenant/v1/models','Bearer '+key],
    ['GET','/tenant/v1/models','Bearer '+key],
    ['GET','/tenant/v1/models','Bearer fixture-text-token'],
    ['GET','/second-tenant/v1/models','Bearer fixture-draft-token']
  ]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID,randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createGateway } from './gateway.mjs';
import { createUser,openStore } from './database.mjs';
import { pngChunk } from '../lib/images.mjs';
import { generateImage,askVision } from '../lib/providers.mjs';
import { createPlatformPanel } from '../lib/platform-panel.mjs';
import { localAccounts } from '../lib/accounts.mjs';

test('authenticated panel, both channels, image mask, retry, ambiguous timeout and recovery',async()=>{
  const parent=fileURLToPath(new URL('../work/gateway-acceptance/',import.meta.url));
  await mkdir(parent,{recursive:true});
  const dir=await mkdtemp(join(parent,'offline-'));
  const header=Buffer.from('00000001000000010806000000','hex');
  const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',header),pngChunk('IDAT',deflateSync(Buffer.from([0,150,30,10,0]))),pngChunk('IEND',Buffer.alloc(0))]);
  const calls=[];
  const fake=createServer(async(req,res)=>{
    const role=req.url.endsWith('completions')?'vision':'image';
    const key=req.headers.authorization;
    assert.ok(['Bearer '+role,'Bearer alt-'+role].includes(key));
    const op=req.headers['x-client-request-id'];
    const chunks=[]; for await(const c of req) chunks.push(c);
    const bytes=Buffer.concat(chunks);
    const multipart=req.headers['content-type'].startsWith('multipart');
    const fields=multipart?Object.fromEntries(await new Response(bytes,{headers:{'content-type':req.headers['content-type']}}).formData()):JSON.parse(bytes);
    calls.push({op,key,route:req.url,mask:fields.mask?.size});
    res.setHeader('x-request-id','fake-receipt');
    // Leave this request open until the gateway aborts it at its own deadline.
    if(fields.prompt==='timeout') return;
    if(fields.prompt==='no funds' && key==='Bearer image') {
      res.writeHead(402,{'content-type':'application/json'});return res.end(JSON.stringify({error:{code:'insufficient_quota'}}));
    }
    if(role==='image') {res.writeHead(200,{'content-type':'image/png'});return res.end(png);}
    assert.equal(fields.messages.at(-1).content[1].type,'image_url');
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'vision test'}}]}));
  });
  const listen=async s=>{await new Promise(ok=>s.listen(0,'127.0.0.1',ok));return 'http://127.0.0.1:'+s.address().port;};
  const close=async s=>{if(s?.listening){s.closeAllConnections();await new Promise(ok=>s.close(ok));}};
  const upstream=await listen(fake);
  let gateway;
  try {
    const config=suffix=>Object.fromEntries(['image','vision'].map(role=>[role,{key:suffix+role,baseUrl:upstream+'/v1',model:role==='image'?'gpt-image-test':'gpt-text-test'}]));
    const opts={directory:dir,providers:{primary:config(''),alternate:config('alt-')},imageTimeoutMs:2500};
    const db=openStore(dir),pw=randomBytes(24).toString('hex');
    await createUser(db,'wd.qa',pw);await createUser(db,'wd.two',pw);db.close();
    gateway=createGateway(opts);let base=await listen(gateway);
    const panel=createPlatformPanel(base,localAccounts(join(dir,'local')));
    const regular=await panel.accounts.register({username:'standalone',password:pw});
    assert.equal((await panel.accounts.verify(regular.token)).username,'standalone');
    assert.equal(panel.isPlatform(regular,'1'),false);
    assert.equal((await fetch(base+'/v1/images/edits',{method:'POST'})).status,401);
    assert.equal((await fetch(base+'/v1/accounts/register',{method:'POST'})).status,403);
    const acct=await panel.accounts.login({username:'wd.qa',password:pw});
    const other=await panel.accounts.login({username:'wd.two',password:pw});
    assert.equal((await panel.accounts.verify(acct.token)).username,'wd.qa');
    const job=randomUUID(); const profile=await panel.profile(acct.token,job);
    const conf=panel.credentials(profile.image);
    const input={prompt:'edit',references:[{name:'source',bytes:png}],mask:png};
    assert.deepEqual((await generateImage(conf,input)).bytes,png);
    const fixed=(id)=>({...conf,transport:{headers:()=>({'Idempotency-Key':id})}});
    const id=job+'.1';
    assert.deepEqual((await generateImage(fixed(id),input)).bytes,png);
    assert.equal(calls.filter(x=>x.op===id).length,1);assert.equal(calls[0].mask,png.length);
    await assert.rejects(generateImage(fixed(id),{...input,prompt:'different'}),/409/);
    assert.equal(await askVision(panel.credentials(profile.vision),{prompt:'read',reference:input.references[0]}),'vision test');
    assert.deepEqual((await generateImage(conf,{prompt:'generation'})).bytes,png);
    assert.deepEqual((await generateImage(conf,{prompt:'no funds'})).bytes,png);
    const uncertain=randomUUID()+'.1';
    await assert.rejects(generateImage(fixed(uncertain),{prompt:'timeout'}),/502/);
    await assert.rejects(generateImage(fixed(uncertain),{prompt:'timeout'}),/502/);
    assert.equal(calls.filter(c=>c.op===uncertain).length,1);
    const recover=(url,token)=>fetch(url+'/v1/operations/'+id+'/result',{headers:{authorization:'Bearer '+token}});
    assert.equal((await recover(base,other.token)).status,404);
    await close(gateway);gateway=createGateway(opts);base=await listen(gateway);
    assert.deepEqual(Buffer.from(await (await recover(base,acct.token)).arrayBuffer()),png);
    const audit=openStore(dir);
    assert.equal(audit.prepare('SELECT count(*) n FROM attempts WHERE op=?').get(id).n,1);
    assert.equal(audit.prepare('SELECT trace FROM attempts WHERE op=?').get(id).trace,'x-request-id=fake-receipt');
    assert.equal(audit.prepare("SELECT count(*) n FROM attempts WHERE upstream='alternate'").get().n,1);
    audit.close();
  } finally { await close(gateway);await close(fake);await rm(dir,{recursive:true,force:true}); }
});

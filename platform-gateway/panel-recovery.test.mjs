import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {generateImage} from '../lib/providers.mjs';
import {createPlatformPanel} from '../lib/platform-panel.mjs';

test('split retrieves an already-paid image after a dropped response using only GET and the original operation', async t=>{
  const token='pswd_'+'A'.repeat(38), op='fixture-operation';
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQH/fNBkWQAAAABJRU5ErkJggg==','base64');
  const calls=[];
  const server=createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+token);
    calls.push([req.method,req.url]);
    if (req.url==='/v1/models') return res.end(JSON.stringify({data:[{id:'im',type:'image'},{id:'txt',type:'text'}]}));
    if (req.method==='POST') {
      assert.equal(req.headers['idempotency-key'],op+'.1');
      for await (const _ of req) { /* consume the single submission */ }
      req.socket.destroy();return;
    }
    if (req.url.endsWith('/status')) return res.end(JSON.stringify({state:'ready'}));
    res.setHeader('content-type','image/png');res.end(image);
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  t.after(()=>{server.closeAllConnections();return new Promise(ok=>server.close(ok));});
  const panel=createPlatformPanel('http://127.0.0.1:'+server.address().port, {});
  const profile=await panel.profile(token,op), config=panel.credentials(profile.image);
  const result=await config.transport.withImageOperation(transport=>generateImage({...config,transport},{prompt:'edit'}));
  assert.deepEqual(result.bytes,image);
  assert.deepEqual(calls,[['GET','/v1/models'],['POST','/v1/images/generations'],
    ['GET','/v1/operations/'+op+'.1/status'],['GET','/v1/operations/'+op+'.1/result']]);
});

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createHttpsServer} from 'node:https';
import {createServer as createTcpServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import {askVision, generateImage} from '../lib/providers.mjs';

// Throwaway loopback certificate. It is created when the test starts and is
// not stored in the repository.
function loopbackCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'pswb-loopback-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
      '-subj', '/CN=loopback-only provider test',
      '-addext', 'subjectAltName=IP:127.0.0.1'
    ], {stdio: 'pipe'});
    return {key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8')};
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}
const {key, cert} = loopbackCertificate();

const task = {prompt:'只回复“完成”。'};
const possibleSubmission = /供应商可能已收到请求.*核对/;

async function localhost(t, {handshake, received} = {}) {
  const sockets = new Set(), posts = [];
  let connections = 0;
  const https = createHttpsServer({cert,key}, async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    posts.push({method:req.method,path:req.url,body:JSON.parse(Buffer.concat(chunks))});
    if (received) return received(req,res);
    res.writeHead(200,{'content-type':'application/json',connection:'close'});
    res.end(JSON.stringify({choices:[{message:{content:'完成'}}]}));
  });
  const tcp = createTcpServer(socket => {
    sockets.add(socket);
    socket.once('close',()=>sockets.delete(socket));
    const attempt = ++connections;
    if (handshake && handshake(socket,attempt)) return;
    https.emit('connection',socket);
  });
  tcp.listen(0,'127.0.0.1');
  await once(tcp,'listening');
  const port = tcp.address().port;
  // Trust the fixture certificate only for its own endpoint. Keep real TLS
  // peer/host validation and the normal fetch implementation.
  const connect = tls.connect;
  t.mock.method(tls,'connect',function(options,...rest) {
    if (Number(options.port) === port && options.host === '127.0.0.1') options = {...options,ca:cert};
    return connect.call(tls,options,...rest);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve=>tcp.close(resolve));
  });
  return {config:{baseUrl:'https://127.0.0.1:' + port,model:'fixture',key:'fixture'},posts,connections:()=>connections};
}

function resetDuringHandshake(socket) {
  socket.once('data',()=>socket.destroy());
  return true;
}

test('one failed TLS negotiation can reconnect without submitting the normal text POST twice', async t => {
  const server = await localhost(t,{handshake:(socket,n) => n === 1 && resetDuringHandshake(socket)});
  const marks = [];
  const transport = {headers:()=>({}),dispatch:()=>marks.push('dispatch'),response:status=>marks.push(status)};
  assert.equal(await askVision({...server.config,transport},task),'完成');
  assert.equal(server.connections(),2);
  assert.equal(server.posts.length,1);
  assert.equal(server.posts[0].method,'POST');
  assert.equal(server.posts[0].path,'/v1/chat/completions');
  assert.equal(server.posts[0].body.messages[0].content,task.prompt);
  assert.deepEqual(marks,['dispatch',200]);
});

test('a repeated handshake reset stops after the single permitted reconnection', async t => {
  const server = await localhost(t,{handshake:resetDuringHandshake});
  await assert.rejects(askVision(server.config,task));
  assert.equal(server.connections(),2);
  assert.equal(server.posts.length,0);
});

test('a server disconnect after receipt never replays the request, including after an initial failed handshake', async t => {
  const server = await localhost(t,{handshake:(socket,n) => n === 1 && resetDuringHandshake(socket),
    received:req=>req.socket.destroy()});
  await assert.rejects(askVision(server.config,task),possibleSubmission);
  assert.equal(server.connections(),2);
  assert.equal(server.posts.length,1);
});

test('a reset after the ordinary first POST arrives is not retried', async t => {
  const server = await localhost(t,{received:req=>req.socket.destroy()});
  await assert.rejects(askVision(server.config,task),possibleSubmission);
  assert.equal(server.connections(),1);
  assert.equal(server.posts.length,1);
});

test('polling a different local origin during the first TLS handshake does not mask proof for the text POST', async t => {
  let receiveHello;
  const hello = new Promise(resolve=>{ receiveHello=resolve; });
  const server = await localhost(t,{handshake(socket,n) {
    if (n !== 1) return false;
    socket.once('data',()=>receiveHello(socket));
    return true;
  }});
  const status = createHttpServer((_req,res)=>res.writeHead(200,{connection:'close'}).end('ok'));
  status.listen(0,'127.0.0.1');
  await once(status,'listening');
  t.after(async () => {status.closeAllConnections();await new Promise(resolve=>status.close(resolve));});
  const design = askVision(server.config,task);
  const pending = await hello;
  const probe = await fetch('http://127.0.0.1:' + status.address().port + '/status');
  assert.equal(await probe.text(),'ok');
  pending.destroy();
  assert.equal(await design,'完成');
  assert.equal(server.connections(),2);
  assert.equal(server.posts.length,1);
});

test('a normal HTTP refusal is delivered once without reconnection', async t => {
  const server = await localhost(t,{received:(_req,res)=>res.writeHead(503,{connection:'close'}).end('{}')});
  await assert.rejects(askVision(server.config,task));
  assert.equal(server.connections(),1);
  assert.equal(server.posts.length,1);
});

test('two simultaneous texts with separate request bodies cannot reuse each other’s connection errors', async t => {
  const handshakes = [];
  const server = await localhost(t,{handshake(socket) {
    socket.once('data',()=>{
      handshakes.push(socket);
      if (handshakes.length >= 2) for (const pending of handshakes) pending.destroy();
    });
    return true;
  }});
  const results = await Promise.allSettled(['第一个任务','第二个任务'].map(prompt=>askVision(server.config,{prompt})));
  assert(results.every(result=>result.status === 'rejected'));
  assert.equal(server.connections(),2);
  assert.equal(server.posts.length,0);
});

test('aborting a text request during TLS negotiation makes one connection attempt', async t => {
  const cancel = new AbortController();
  const server = await localhost(t,{handshake(socket) {
    socket.once('data',()=>{cancel.abort();socket.destroy();});
    return true;
  }});
  await assert.rejects(askVision(server.config,task,{signal:cancel.signal}));
  assert.equal(server.connections(),1);
  assert.equal(server.posts.length,0);
});

test('image generation does not reconnect even on a pre-TLS reset', async t => {
  const server = await localhost(t,{handshake:resetDuringHandshake});
  await assert.rejects(generateImage(server.config,task),possibleSubmission);
  assert.equal(server.connections(),1);
  assert.equal(server.posts.length,0);
});

test('ambiguous diagnostics never authorize a second POST', async t => {
  let calls = 0;
  const reset = () => Object.assign(new Error('fixture reset'),{code:'ECONNRESET'});
  const emit = (name,data) => channel('undici:' + name).publish(data);
  const origin = 'https://127.0.0.1:34567';
  for (const scenario of ['no evidence','different cause','different request','shared error','same-origin GET','two connector errors','sendHeaders','bodySent']) {
    await t.test(scenario,async t => {
      const before = calls;
      t.mock.method(globalThis,'fetch',async url=>{
        calls++;
        const request={method:'POST',origin,path:url.pathname},cause=reset();
        if (scenario !== 'no evidence') {
          emit('request:create',{request});
          if (scenario === 'same-origin GET') emit('request:create',{request:{method:'GET',origin,path:'/status'}});
          if (scenario === 'sendHeaders') emit('client:sendHeaders',{request});
          if (scenario === 'bodySent') emit('request:bodySent',{request});
          emit('client:connectError',{connectParams:new URL(origin),error:cause});
          if (scenario === 'two connector errors') emit('client:connectError',{connectParams:new URL(origin),error:reset()});
          emit('request:error',{request:scenario === 'different request' ? {...request} : request,
            error:scenario === 'different cause' ? reset() : cause});
          if (scenario === 'shared error') emit('request:error',{request:{...request},error:cause});
        }
        throw new TypeError('fetch failed',{cause});
      });
      await assert.rejects(askVision({baseUrl:origin,model:'fixture',key:'fixture'},task),possibleSubmission);
      assert.equal(calls-before,1);
    });
  }
});

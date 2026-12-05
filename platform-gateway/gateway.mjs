import { createServer } from 'node:http';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { generateImage, askVision, validatedImage } from '../lib/providers.mjs';
import { requestJson, sendJson, WorkbenchError } from '../lib/service-utils.mjs';
import { login, openStore, operationPattern, session, sha } from './database.mjs';
import { parseInput } from './inputs.mjs';
import { normalizeChannels } from './channels.mjs';
import { requestMapped, mappedInputIssue } from './mapped-provider.mjs';
import { loadAdapters } from './adapter-loader.mjs';

const paid = new Set(['images/generations', 'images/edits', 'chat/completions']);
const errors = {
  quota: [402, '供应商余额或额度不足。'],
  uncertain: [502, '上游结果未确认。请核对任务记录，勿重复提交。'],
  failed: [502, '上游未完成任务。请核对任务记录。'],
  expired: [410, '结果已超过服务器保存期。请使用工作台本机的结果。'],
  running: [409, '相同任务正在处理，请稍后读取结果。']
};
function fail(code) { const [status,message] = errors[code] || errors.failed; throw new WorkbenchError(status, message); }

export function createGateway({ directory, providers, adapters = new Map(), imageTimeoutMs = 505000, textTimeoutMs = 135000 }) {
  const routing = normalizeChannels(providers, { adapters });
  const db = openStore(directory);
  const get = (user, op) => db.prepare('SELECT * FROM jobs WHERE username=? AND op=?').get(user, op);
  const filename = (user, op) => join(directory, 'results', sha(user + '\0' + op));
  const pending = new Set();
  const attempts = new Map();
  let active = false;
  let logins = 0;
  // Dispatch is recorded synchronously before fetch. A restart never resends an unfinished job.
  db.prepare("UPDATE jobs SET state='uncertain',http=502,code='uncertain' WHERE state='running'").run();

  async function prune() {
    const stale = db.prepare("SELECT username,op FROM jobs WHERE state='ready' AND created<?").all(Date.now()-86400000);
    for (const r of stale) {
      await rm(filename(r.username,r.op), { force: true });
      db.prepare("UPDATE jobs SET state='expired',size=0,http=410,code='expired' WHERE username=? AND op=?").run(r.username,r.op);
    }
  }
  async function result(res, job) {
    res.setHeader('X-PSWB-Operation', job.op);
    if (job.state !== 'ready') fail(job.code || job.state);
    const file = filename(job.username,job.op);
    if (!existsSync(file)) fail('expired');
    res.writeHead(200, { 'content-type': job.mime, 'content-length': job.size, 'cache-control':'private, no-store',
      'x-content-type-options':'nosniff' });
    await pipeline(createReadStream(file),res);
  }
  async function dispatch(user, op, route, role, input, channels) {
    for (const [index,{name,config:configured}] of channels.entries()) {
      let attemptId, status, dispatched = false;
      function recordAttempt() {
        if (!attemptId) attemptId = db.prepare('INSERT INTO attempts(username,op,upstream,model,route,started,outcome,source_bytes,mask_bytes) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(user,op,name,configured.model,route,Date.now(),'sent',input.sourceBytes,input.maskBytes).lastInsertRowid;
      }
      const transport = {
        headers: () => ({ 'Idempotency-Key': sha(user + '\0' + op), 'X-Client-Request-Id': op }),
        dispatch() {
          dispatched = true;
          recordAttempt();
        },
        response(http,headers) {
          status = http;
          const found = ['x-oneapi-request-id','x-new-api-request-id','x-request-id','x-api-request-id','request-id','traceparent','cf-ray'].map(k=>[k,headers.get(k)])
            .find(([,v])=>v && !v.startsWith('sk-') && v!==configured.key && /^[a-z0-9_:./-]{1,160}$/i.test(v));
          db.prepare('UPDATE attempts SET http=?,trace=? WHERE id=?').run(http,found ? found.join('=') : null,attemptId);
        },
        receipt(payload, eventId) {
          const id = [payload?.request_id,payload?.response_id,payload?.task_id,payload?.id,payload?.response?.id,payload?.data?.[0]?.id,eventId]
            .find(v=>typeof v==='string' && !v.startsWith('sk-') && v!==configured.key && /^[a-z0-9_.:-]{3,144}$/i.test(v));
          if(id) db.prepare('UPDATE attempts SET trace=COALESCE(trace,?) WHERE id=?').run('response-id='+id,attemptId);
        }
      };
      try {
        const upstream = { ...configured, transport };
        const options = {timeoutMs:role === 'image' ? imageTimeoutMs : textTimeoutMs, route};
        let reply;
        if (configured.protocol === 'adapter') {
          recordAttempt();
          reply = await adapters.get(configured.adapter)(upstream,role,input.params,options);
        } else if (configured.protocol === 'http-json') {
          reply = await requestMapped(upstream,role,input.params,options);
        } else {
          reply = role === 'image' ? await generateImage(upstream,input.params,options) :
            await askVision(upstream,input.params,options);
        }
        let output;
        if (role === 'image') {
          const bytes = reply?.bytes;
          output = validatedImage(bytes instanceof Uint8Array && !Buffer.isBuffer(bytes) ?
            Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength) : bytes, '生成图像');
        } else {
          if (typeof reply !== 'string' || !reply.trim() || Buffer.byteLength(reply) > 1024 * 1024) throw Error('上游文本响应无效。');
          const payload = { id: op, model: input.model, choices:[{index:0,message:{role:'assistant',content:reply}}] };
          output = { bytes: Buffer.from(JSON.stringify(payload)), mime:'application/json' };
        }
        db.prepare("UPDATE attempts SET outcome='completed' WHERE id=?").run(attemptId);
        return output;
      } catch (err) {
        const quota = dispatched && !err?.uncertain && err?.billingRefused === true && [400,402,403,429].includes(status);
        let state = 'failed';
        if (quota) state = 'quota';
        else if (err?.uncertain || (!err?.upstreamFailed && (!status || status >= 500 || status === 408 || (status >= 200 && status < 300)))) state = 'uncertain';
        if (attemptId) db.prepare('UPDATE attempts SET outcome=? WHERE id=?').run(state,attemptId);
        if (quota && index+1 < channels.length) continue;
        const error = new Error(state); error.gatewayCode=state; throw error;
      }
    }
    throw new Error('missing channel');
  }
  const srv = createServer(async(req,res)=>{
    try {
      const path = req.url, method = req.method;
      if (method==='GET' && path==='/health') return sendJson(res,200,{service:'pswb-gateway',status:'ok'});
      if (method==='POST' && path==='/v1/accounts/register') throw new WorkbenchError(403,'平台账号由管理员开通。');
      if (method==='POST' && path==='/v1/accounts/login') {
        const address=req.headers['x-real-ip'] || req.socket.remoteAddress;
        const now=Date.now();
        for(const [key,item] of attempts) if(item.until<=now) attempts.delete(key);
        const item=attempts.get(address) || {count:0,until:now+900000};
        if(logins>=2 || item.count>=16 || attempts.size>=2048) throw new WorkbenchError(429,'登录尝试过于频繁。');
        attempts.set(address,item); item.count++; logins++;
        try { const signed=await login(db,await requestJson(req,4096)); item.count--; return sendJson(res,200,signed); }
        finally { logins--; }
      }
      const {user,digest}=session(db,req.headers.authorization);
      const owner=user.username;
      if(method==='POST' && path==='/v1/accounts/session') return sendJson(res,200,user);
      if(method==='POST' && path==='/v1/accounts/logout') {
        db.prepare('DELETE FROM sessions WHERE digest=?').run(digest); return sendJson(res,200,{ok:true});
      }
      if(method==='GET' && path==='/v1/models') return sendJson(res,200,{object:'list',data:routing.catalog});
      const recovery=/^\/v1\/operations\/([^/]+)\/(result|status)$/.exec(path);
      if(method==='GET' && recovery && operationPattern.test(recovery[1])) {
        const saved=get(owner,recovery[1]);
        if(!saved) throw new WorkbenchError(404,'任务不存在。');
        if(recovery[2]==='result') return await result(res,saved);
        return sendJson(res,200,{id:saved.op,state:saved.state,route:saved.route,http:saved.http,bytes:saved.size});
      }
      const route=path?.startsWith('/v1/') && path.slice(4);
      if(method!=='POST' || !paid.has(route)) throw new WorkbenchError(404,'接口不存在。');
      const op=req.headers['idempotency-key'];
      if(!operationPattern.test(op||'')) throw new WorkbenchError(400,'需要工作台任务编号。');
      res.setHeader('X-PSWB-Operation',op);
      const role=route==='chat/completions'?'vision':'image';
      const lock=owner+'\0'+op;
      if(pending.has(lock)) fail('running');
      if(active) throw new WorkbenchError(429,'网关正在处理其他请求，请稍后提交。');
      active=true; pending.add(lock);
      async function execute() {
        const existing=get(owner,op);
        const input=await parseInput(req,route,Boolean(existing && !existing.fingerprint.startsWith('v2:')));
        if(existing) {
          if(existing.fingerprint!==input.fingerprint) throw new WorkbenchError(409,'任务编号对应另一项内容。');
          return existing;
        }
        const routes = routing.resolve(input.model,route);
        if (!routes.length) throw new WorkbenchError(400,'该平台模型尚未开放此操作。');
        const channels = routes.filter(({config}) => config.protocol !== 'http-json' || !mappedInputIssue(config,route,input.params));
        if (!channels.length) throw new WorkbenchError(422,mappedInputIssue(routes[0].config,route,input.params));
        await prune();
        const cached=db.prepare("SELECT COALESCE(SUM(size),0) AS n FROM jobs WHERE state='ready'").get().n;
        if(cached>232*1024*1024) throw new WorkbenchError(503,'暂存空间已满，请稍后再试。');
        const since=Date.now()-86400000;
        const count=db.prepare("SELECT count(*) n FROM jobs WHERE username=? AND created>? AND (route='chat/completions')=?").get(owner,since,role==='vision'?1:0).n;
        if(count>=(role==='vision'?36:12)) throw new WorkbenchError(429,'该账号已达滚动 24 小时试用上限。');
        db.prepare("INSERT INTO jobs(username,op,fingerprint,route,state,created) VALUES(?,?,?,?,'running',?)")
          .run(owner,op,input.fingerprint,route,Date.now());
        try {
          const out=await dispatch(owner,op,route,role,input,channels);
          const file=filename(owner,op);
          await writeFile(file+'.part',out.bytes,{mode:0o600});
          await rename(file+'.part',file);
          db.prepare("UPDATE jobs SET state='ready',http=200,mime=?,size=? WHERE username=? AND op=?").run(out.mime,out.bytes.length,owner,op);
        } catch(error) {
          const code=error.gatewayCode || 'uncertain';
          db.prepare('UPDATE jobs SET state=?,http=?,code=? WHERE username=? AND op=?').run(code,errors[code][0],code,owner,op);
        }
        return get(owner,op);
      }
      let completed;
      try { completed=await execute(); }
      finally { active=false; pending.delete(lock); }
      return await result(res,completed);
    } catch(err) {
      if(res.headersSent || res.destroyed) return;
      const known=err instanceof WorkbenchError;
      const status=known?err.status:500;
      sendJson(res,status,{error:{code:status===402?'insufficient_quota':'gateway_'+status,message:known?err.message:'网关执行失败。'}});
    }
  });
  srv.requestTimeout=150000; srv.headersTimeout=20000; srv.keepAliveTimeout=5000;
  const timer=setInterval(()=>{ if(!active) prune().catch(()=>{}); },30*60000);
  timer.unref();
  srv.on('close',()=>{clearInterval(timer); db.close();});
  return srv;
}

if(process.argv[1] && realpathSync(resolve(process.argv[1]))===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const providers=JSON.parse(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'providers.json'),'utf8'));
  const adapters = await loadAdapters(providers);
  const srv=createGateway({directory:process.env.STATE_DIRECTORY,providers,adapters});
  srv.listen(18462,'127.0.0.1');
  process.once('SIGTERM',()=>srv.close());
}

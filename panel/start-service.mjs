import { spawn } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import metadata from './runtime/package.json' with { type: 'json' };
import { issuePanelProof } from './runtime/lib/panel-session-proof.mjs';

const ticket = process.argv[2];
if (!/^[a-f0-9]{32}$/.test(ticket || '') || !process.env.LOCALAPPDATA) process.exit(2);
const root = dirname(fileURLToPath(import.meta.url));
const appDirectory = resolve(process.env.LOCALAPPDATA, 'PSWB-ImagePanel');
const dataDirectory = join(appDirectory, 'data');
const receiptDirectory = join(appDirectory, 'launch');
const fingerprint = createHash('sha256').update(dataDirectory).digest('hex').slice(0, 18);
const preferred = Number(process.env.PSWB_LAUNCH_PORT || 43731);
if (!Number.isInteger(preferred) || preferred < 1024 || preferred > 65535) process.exit(2);
const ports = [...new Set([preferred, ...[0,4,8].map(offset => 44000 +
  parseInt(fingerprint.slice(offset, offset + 4), 16) % 18000)])];

function ping(port) {
  return new Promise((accept, reject) => {
    const request = get({
      hostname: '127.0.0.1', port, path: '/health?nonce=' + ticket,
      agent: false, signal: AbortSignal.timeout(1300)
    }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        const error = Error('unexpected status');
        error.status = response.statusCode;
        reject(error);
        return;
      }
      const chunks = [];
      let length = 0;
      response.on('error', reject);
      response.on('data', (chunk) => {
        length += chunk.length;
        if (length > 4096) response.destroy(Error('health response too large'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try { accept(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
  });
}

async function verifiedListener(port) {
  let reply;
  try {
    reply = await ping(port);
  } catch (error) {
    return {port, available:error.code === 'ECONNREFUSED'};
  }
  if (reply?.product !== 'pswb-imagepanel' || reply.fingerprint !== fingerprint ||
      !/^[a-f0-9]{64}$/.test(reply.proof || '')) return {port};
  const key = await readFile(join(dataDirectory, 'panel-instance.key')).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!key || key.length !== 32 ||
      !timingSafeEqual(createHmac('sha256', key).update(ticket).digest(), Buffer.from(reply.proof,'hex'))) return {port};
  if (reply.version !== metadata.panelVersion) throw Error('当前 Windows 用户仍在运行旧版服务，请先完成任务并重启工作台。');
  return {port,key};
}

async function start() {
  // Two Photoshop versions may open at exactly the same time. Serialize port
  // selection for this profile; Windows releases a named pipe if its owner exits.
  const pipeName = '\\\\.\\pipe\\pswb-panel-start-' + fingerprint;
  const deadline = Date.now() + 17000;
  let lock;
  for (;;) {
    lock = createServer(socket => socket.destroy());
    try {
      await new Promise((done,fail) => {
        lock.once('error',fail);
        lock.once('listening', done);
        lock.listen(pipeName);
      });
      break;
    } catch (error) {
      lock.removeAllListeners('listening');
      if (!['EADDRINUSE','EACCES'].includes(error.code) || Date.now() >= deadline) {
        throw Error('等待同一用户的工作台启动超时，请重新连接。');
      }
      await delay(100);
    }
  }
  try {
    const candidates = await Promise.all(ports.map(verifiedListener));
    const existing = candidates.find(candidate => candidate.key);
    if (existing) return existing;
    const runtime = join(root, 'runtime');
    for (const {port,available} of candidates) {
      if (!available) continue;
      const child = spawn(process.execPath, [join(runtime, 'panel-server.mjs')], {
        cwd: runtime, detached: true, windowsHide: true, stdio: 'ignore',
        env: {...process.env, PSWB_PORT:String(port), PSWB_DATA_DIR:dataDirectory,
          PSWB_PS_WORK_DIR:join(appDirectory,'bridge')}
      });
      let failed = false;
      child.on('error', () => { failed = true; });
      child.unref();
      do {
        await delay(120);
        const candidate = await verifiedListener(port);
        if (candidate.key) return candidate;
        if (failed || child.exitCode !== null) break;
      } while (Date.now() < deadline);
      if (Date.now() >= deadline) break;
    }
    throw Error('本机工作台未就绪。请检查插件安装、账号服务配置和数据目录权限。');
  } finally {
    await new Promise(done => lock.close(done));
  }
}

await mkdir(receiptDirectory, { recursive: true });
let receipt;
try {
  const {key,port} = await start();
  const proof = issuePanelProof(key, ticket);
  key.fill(0);
  receipt = { ticket, ok:true, port, proof };
} catch (error) {
  receipt = { ticket, ok: false, error: error.message };
}
const filename = join(receiptDirectory, ticket + '.json');
await writeFile(filename + '.tmp', JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
await rename(filename + '.tmp', filename);

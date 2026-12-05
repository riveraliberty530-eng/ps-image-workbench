import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export class WorkbenchError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

const pendingWrites = new Map();

export async function readJson(path, whenMissing) {
  const writer = pendingWrites.get(path);
  if (writer) await writer.catch(() => {});
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return whenMissing;
    throw error;
  }
}

async function replaceJson(path, json) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, json, { mode: 0o600, flag: 'wx' });
    // A Windows reader or scanner can briefly hold the previous file during replacement.
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, path); break; }
      catch (error) {
        if (process.platform !== 'win32' || attempt >= 4 || !['EPERM','EBUSY','EACCES'].includes(error.code)) throw error;
        await delay(20 * 2 ** attempt);
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writeJson(path, value) {
  // Capture this transition before another request can mutate the same job object.
  const json = JSON.stringify(value, null, 2) + '\n';
  const previous = pendingWrites.get(path) || Promise.resolve();
  const current = previous.catch(() => {}).then(() => replaceJson(path, json));
  pendingWrites.set(path, current);
  try { await current; }
  finally { if (pendingWrites.get(path) === current) pendingWrites.delete(path); }
}

export function sendJson(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(data));
}

export async function requestJson(request, limit = 96 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new WorkbenchError(415, '请使用 JSON 请求。');
  }
  const declared = Number(request.headers['content-length'] || 0);
  if (declared > limit) throw new WorkbenchError(413, '请求超过大小限制，请减少图片数量或压缩图片。');
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new WorkbenchError(413, '请求超过大小限制，请减少图片数量或压缩图片。');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected object');
    return body;
  } catch {
    throw new WorkbenchError(400, '请求内容格式不正确。');
  }
}

export function reportError(response, error) {
  const known = error instanceof WorkbenchError;
  sendJson(response, known ? error.status : 500, {
    error: known ? error.message : '工作台执行失败，请检查本机或服务器配置。',
    ...(known && error.code ? { code: error.code } : {})
  });
}

export function apiBase(value, label) {
  let url;
  try { url = new URL(String(value).trim()); } catch {
    throw new WorkbenchError(400, label + '地址格式不正确。');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new WorkbenchError(400, label + '地址必须使用 HTTPS，本机测试可使用 HTTP。');
  }
  return url.href.replace(/\/+$/, '');
}

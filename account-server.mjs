import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { localAccounts } from './lib/accounts.mjs';
import { requestJson, reportError, sendJson, WorkbenchError } from './lib/service-utils.mjs';

const membershipRoutes = new Map([
  ['register', 'register'],
  ['login', 'login'],
  ['session', 'session'],
  ['logout', 'logout'],
  ['redeem', 'redeem'],
  ['quota', 'quota'],
  ['model/permit', 'permit'],
  ['model/settle', 'settle']
]);

function clientAddress(request, trustProxy) {
  const peer = request.socket.remoteAddress || '';
  const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  if (trustProxy && loopback) {
    const header = request.headers['x-real-ip'];
    if (typeof header === 'string' && isIP(header)) return header;
  }
  return peer || 'local';
}

export function createAccountServer({ dataDirectory, accounts = localAccounts(dataDirectory || 'data/accounts-server') } = {}) {
  const membership = accounts.mode === 'membership';
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/health') {
        return sendJson(response, 200, { service: membership ? 'pswb-membership' : 'ps-image-workbench-accounts' });
      }
      const name = url.pathname.startsWith('/v1/accounts/') ? url.pathname.slice('/v1/accounts/'.length) : '';
      const action = membership ? membershipRoutes.get(name) : ({ register: 'register', login: 'login', session: 'verify', logout: 'logout' })[name];
      if (request.method !== 'POST' || !action) throw new WorkbenchError(404, '接口不存在。');
      const body = await requestJson(request, 4096);
      const address = clientAddress(request, accounts.trustProxy === true);
      if (action === 'register' || action === 'login') {
        return sendJson(response, 200, await accounts[action](body, address));
      }
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
      if (action === 'logout') {
        await accounts.logout(token);
        return sendJson(response, 200, { ok: true });
      }
      if (!token) throw new WorkbenchError(401, '会话已过期。', 'SESSION_EXPIRED');
      if (!membership) {
        const info = await accounts.verify(token);
        if (!info) throw new WorkbenchError(401, '会话已过期。');
        return sendJson(response, 200, info);
      }
      return sendJson(response, 200, await accounts[action](token, body));
    } catch (error) {
      reportError(response, error);
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const membershipMode = process.env.PSWB_MEMBERSHIP === '1';
  const dataDirectory = resolve(process.env.PSWB_ACCOUNTS_DATA || (membershipMode ? 'data/membership' : 'data/accounts-server'));
  const accounts = membershipMode ? await membershipAccounts(dataDirectory) : localAccounts(dataDirectory);
  const server = createAccountServer({ accounts });
  const port = Number(process.env.PSWB_ACCOUNTS_PORT || (membershipMode ? 18463 : 8765));
  server.requestTimeout = 15000;
  server.listen(port, '127.0.0.1', () => console.log((membershipMode ? '会员服务' : '账号服务') + '已启动，监听本机端口 ' + port + '。'));
}

async function membershipAccounts(dataDirectory) {
  const hmacFile = process.env.PSWB_MEMBERSHIP_HMAC_FILE;
  if (!hmacFile) throw new Error('缺少 PSWB_MEMBERSHIP_HMAC_FILE。');
  const { openMembership } = await import('./lib/membership.mjs');
  return openMembership({ dataDirectory, hmacKey: readFileSync(hmacFile), configPath: process.env.PSWB_MEMBERSHIP_CONFIG || '' });
}

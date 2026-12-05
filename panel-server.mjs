import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, link, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createWorkbench } from './server.mjs';
import { createAccountServer } from './account-server.mjs';
import { localAccounts } from './lib/accounts.mjs';
import { deviceHash } from './lib/device-code.mjs';
import { membershipAccounts } from './lib/membership-client.mjs';
import { panelPlatform } from './lib/panel-channel.mjs';
import { apiBase, readJson } from './lib/service-utils.mjs';

const home = join(process.env.LOCALAPPDATA, 'PSWB-ImagePanel');
const directory = resolve(process.env.PSWB_DATA_DIR || join(home, 'data'));
process.env.PSWB_PS_WORK_DIR ||= join(home, 'bridge');
await mkdir(directory, { recursive: true });
const preset = await readJson(join(home, 'distribution.json'), null);
const setting = process.env.PSWB_ACCOUNT_URL || preset?.accountUrl;
const sandbox = !setting;
function requestsMembership(value) {
  try {
    const path = new URL(value).pathname.replace(/\/+$/, '');
    return path === '/pswb-members' || path.endsWith('/pswb-members');
  } catch { return false; }
}
const membership = !sandbox && requestsMembership(setting);
if (preset?.membership === true && sandbox) throw new Error('distribution.json 已启用会员，但缺少账号服务地址。');
const accountUrl = sandbox ? 'http://127.0.0.1:43732' : apiBase(setting, membership ? '会员服务' : '团队账号服务');
const platform = membership ? null : panelPlatform(preset, accountUrl);
if (preset && !setting && !platform) throw new Error('distribution.json 缺少账号服务地址。');

async function getKey() {
  const name = join(directory, 'panel-instance.key');
  try { return await readFile(name); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = name + '.' + randomUUID();
  try {
    await writeFile(temp, randomBytes(32), { mode: 0o600, flag: 'wx' });
    try { await link(temp, name); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { await unlink(temp).catch(() => {}); }
  return readFile(name);
}

function listen(server, port) {
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', fail); done(); });
  });
}

const key = await getKey();
if (key.length !== 32) throw new Error('面板安装身份文件损坏。');
const serviceLabel = sandbox ? '本机账号' : (membership ? '会员 · ' : '团队账号 · ') + new URL(accountUrl).host;
// Preserve the existing account database and profile namespace when another Windows
// user already owns either legacy loopback port. Local sign-in never calls their service.
const local = sandbox ? localAccounts(join(directory, 'test-account-service')) : undefined;
const handler = createWorkbench({ dataDirectory: directory, accountUrl,
  accounts: platform?.accounts ?? (membership ? membershipAccounts(accountUrl, deviceHash) : local),
  panel: { key, serviceLabel: platform ? '工作台账号 · WD 平台已配置' : serviceLabel, platform, membership } }).listeners('request')[0];
let ready = false;
const workbench = createServer((req, res) => {
  if (ready) return handler(req, res);
  res.writeHead(503).end();
});
await listen(workbench, Number(process.env.PSWB_PORT || 43731));
try {
  if (local && workbench.address().port === 43731) {
    const accounts = createAccountServer({accounts:local});
    try { await listen(accounts, 43732); }
    catch (error) { if (!['EADDRINUSE','EACCES'].includes(error.code)) throw error; }
  }
  ready = true;
} catch (error) {
  await new Promise(done => workbench.close(done));
  throw error;
}

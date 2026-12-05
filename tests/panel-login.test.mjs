import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createWorkbench } from '../server.mjs';
import { createPanelLogin } from '../lib/panel-account.mjs';
import { WorkbenchError } from '../lib/service-utils.mjs';

async function directoryFor(t) {
  const directory = await mkdtemp(fileURLToPath(new URL('../work/login-', import.meta.url)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const testProtector = (action, value) => action === 'protect' ?
  Buffer.from(value).toString('base64') : Buffer.from(value, 'base64').toString('utf8');

test('remembered panel credentials work after restart, explicit logout stops auto-login, and forgetting erases the secret', async t => {
  const dataDirectory = await directoryFor(t);
  async function start() {
    const server = createWorkbench({
      dataDirectory, panel: { key: Buffer.alloc(32) },
      protector: process.platform === 'win32' ? undefined : testProtector
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return async (path, body, cookie) => {
      const res = await fetch(origin + '/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { ...panelHeaders, origin, 'content-type': 'application/json', cookie: cookie || '' },
        body: body ? JSON.stringify(body) : undefined
      });
      return { status: res.status, cookie: res.headers.get('set-cookie'), json: await res.json() };
    };
  }
  const username = 'sample-remember', password = '区分空格 的测试密码🙂';
  const first = await start();
  const created = await first('account/register', { username, password, remember: true, autoLogin: true });
  assert.equal(created.status, 200);
  assert.match(created.cookie, /HttpOnly.*Max-Age=[1-9]/);
  const prefs = join(dataDirectory, 'panel-login');
  const stored = await readFile(join(prefs, (await readdir(prefs))[0]), 'utf8');
  assert.ok(JSON.parse(stored).secret);
  assert.ok(!stored.includes(password));

  const reopened = await start();
  const before = (await reopened('state')).json.account;
  assert.deepEqual(before.savedLogin, { username, remembered: true, autoLogin: true });
  assert.equal(before.signedIn, false);
  const automatic = await reopened('account/login', { username, automatic: true });
  assert.equal(automatic.json.account.username, username);
  const token = automatic.cookie.split(';')[0];
  assert.equal((await reopened('state', undefined, token)).json.account.signedIn, true);
  await reopened('account/logout', {}, token);
  assert.equal((await first('state', undefined, token)).json.account.signedIn, false);
  assert.deepEqual((await first('state')).json.account.savedLogin, { username, remembered: true, autoLogin: false });
  assert.equal((await first('account/login', { username, automatic: true })).status, 409);
  const manual = await first('account/login', { username, useSaved: true, remember: true });
  assert.equal(manual.status, 200);
  assert.doesNotMatch(manual.cookie, /Max-Age/);
  await first('account/logout', {}, manual.cookie.split(';')[0]);
  assert.equal((await first('account/login', { username: 'other-user', useSaved: true })).status, 409);
  assert.equal((await first('account/forget-login', { username })).json.remembered, false);
  assert.equal((await first('account/login', { username, useSaved: true })).status, 409);
  assert.equal(JSON.parse(await readFile(join(prefs, (await readdir(prefs))[0]), 'utf8')), null);
});

test('temporary outages preserve a remembered login, a rejected saved password stops future attempts, and account services are isolated', async t => {
  const directory = await directoryFor(t);
  const username = 'team-user', password = 'test-password';
  let error;
  const accounts = { async login(input) {
    assert.deepEqual(input, { username, password });
    if (error) throw error;
    return { username };
  } };
  const primary = createPanelLogin(directory, 'https://team-a.example', accounts, testProtector);
  const other = createPanelLogin(directory, 'https://team-b.example', accounts, testProtector);
  await primary.signIn('login', { username, password, autoLogin: true });
  assert.equal((await other.options()).remembered, false);
  error = new WorkbenchError(502, 'offline');
  await assert.rejects(primary.signIn('login', { username, automatic: true }), { status: 502 });
  assert.equal((await primary.options()).autoLogin, true);
  error = new WorkbenchError(401, 'password has changed');
  await assert.rejects(primary.signIn('login', { username, automatic: true }), { status: 401 });
  assert.deepEqual(await primary.options(), { username, autoLogin: false, remembered: false });
});

test('an unreadable saved password or damaged local preference permits a new password login', async t => {
  const directory = await directoryFor(t);
  const accounts = { login: async ({ username }) => ({ username }) };
  const credentials = { username: 'recover-user', password: 'test-password', remember: true, autoLogin: true };
  const store = createPanelLogin(directory, 'local', accounts, testProtector);
  await store.signIn('login', credentials);
  const broken = createPanelLogin(directory, 'local', accounts, () => { throw Error('unavailable'); });
  await assert.rejects(broken.signIn('login', { username: credentials.username, automatic: true }), { status: 409 });
  assert.equal((await broken.options()).remembered, false);
  const signed = await broken.signIn('login', credentials);
  assert.equal(signed.signed.username, credentials.username);
  assert.equal(signed.persistent, false);
  assert.ok(signed.loginNotice);
  const folder = join(directory, 'panel-login');
  await writeFile(join(folder, (await readdir(folder))[0]), '{');
  assert.equal((await store.options()).remembered, false);
  await store.signIn('login', credentials);
  assert.equal((await store.options()).autoLogin, true);
});

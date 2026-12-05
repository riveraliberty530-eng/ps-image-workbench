import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localAccounts } from '../lib/accounts.mjs';

test('successful logins do not consume the wrong-password allowance', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pswb-login-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const accounts = localAccounts(directory);
  const credentials = { username: 'paneltester', password: 'local-fixture-password' };
  await accounts.register(credentials);
  for (let i = 0; i < 13; i++) {
    const session = await accounts.login(credentials);
    assert.equal(session.username, credentials.username);
    await accounts.logout(session.token);
  }
  for (let i = 0; i < 12; i++) {
    await assert.rejects(accounts.login({ ...credentials, password: 'wrong' }), { status: 401 });
  }
  await assert.rejects(accounts.login(credentials), { status: 429 });
});

test('account restart preserves valid sessions, explicit logout and the original expiry', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pswb-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const credentials = { username: 'fieldtester', password: 'local-qa-session' };
  const first = localAccounts(directory);
  const asRegistered = await first.register(credentials);
  const [a, b] = await Promise.all([first.login(credentials), first.login(credentials)]);
  const reopened = localAccounts(directory);
  assert.deepEqual(await reopened.verify(a.token), { username: a.username, expiresAt: a.expiresAt });
  await Promise.all([reopened.logout(a.token), reopened.logout(asRegistered.token)]);
  assert.equal(await first.verify(a.token), null);
  assert.equal((await first.verify(b.token)).username, credentials.username);
  const file = join(directory, 'sessions.json');
  const stored = await readFile(file, 'utf8');
  assert.ok(!stored.includes(b.token));
  const entries = JSON.parse(stored);
  Object.values(entries)[0].expiresAt = Date.now() - 1;
  await writeFile(file, JSON.stringify(entries));
  assert.equal(await localAccounts(directory).verify(b.token), null);
});

test('two account instances sharing a directory preserve concurrent registrations and revocations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pswb-shared-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const a = localAccounts(directory);
  const b = localAccounts(directory + '/.');
  const first = { username: 'image-editor', password: 'local-concurrency-fixture' };
  const second = { ...first, username: 'other-editor' };
  const initial = await Promise.all([a.register(first), b.register(second)]);
  const signed = await Promise.all([a.login(second), b.login(first)]);
  await Promise.all([a.logout(initial[0].token), b.logout(initial[1].token)]);
  for (const account of initial) assert.equal(await a.verify(account.token), null);
  for (const account of signed) assert.equal((await b.verify(account.token)).username, account.username);

  const same = { ...first, username: 'shared-editor' };
  const duplicate = await Promise.allSettled([a.register(same), b.register(same)]);
  assert.equal(duplicate.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(duplicate.filter(result => result.status === 'rejected').map(result => result.reason.status), [409]);
});

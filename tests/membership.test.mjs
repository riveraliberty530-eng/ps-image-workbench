import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAccountServer } from '../account-server.mjs';
import { deviceHash } from '../lib/device-code.mjs';
import { openMembership } from '../lib/membership.mjs';
import { generateImage } from '../lib/providers.mjs';
import { WorkbenchError } from '../lib/service-utils.mjs';

const deviceA = 'a'.repeat(64);
const deviceB = 'b'.repeat(64);
const password = 'membership-pass';

function operation(index) {
  return '00000000-0000-4000-8000-' + String(index).padStart(12, '0');
}

async function open(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pswb-member-'));
  const membership = openMembership({ dataDirectory: directory, hmacKey: randomBytes(32), ...options });
  t.after(async () => {
    membership.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, membership };
}

async function person(membership, username, device, address) {
  return membership.register({
    username, password, confirmPassword: password, email: username + '@example.com', deviceHash: device
  }, address);
}

test('device hash uses the machine guid without returning it', async () => {
  const guid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const hash = await deviceHash(async () => guid);
  assert.equal(hash, createHash('sha256').update('pswb-membership-v1\0' + guid).digest('hex'));
  assert.equal(await deviceHash(async () => null), null);
  assert.equal(hash.includes(guid), false);
});

test('registration requires a contact method and matching passwords', async (t) => {
  const { membership } = await open(t);
  const body = { username: 'member', password, confirmPassword: password, deviceHash: deviceA };
  await assert.rejects(membership.register(body, 'contact'), { code: 'INVALID_INPUT' });
  await assert.rejects(membership.register({ ...body, email: 'member@example.com', confirmPassword: 'other-password' }, 'confirm'), { code: 'INVALID_INPUT' });
  const phoneOnly = await membership.register({ ...body, phone: '+86 138-0013-8000' }, 'phone');
  assert.equal(phoneOnly.plan, 'normal');
  assert.equal(phoneOnly.canUseCustomApi, false);
  assert.equal(phoneOnly.email, undefined);
  assert.equal(JSON.stringify(phoneOnly).includes(password), false);
});

test('a card binds one account to one device and degrades everywhere else', async (t) => {
  const { directory, membership } = await open(t);
  const first = await person(membership, 'owner', deviceA, 'bind');
  const [card] = await membership.issueCards({ days: 30, count: 1 });
  const stored = await readFile(join(directory, 'membership.sqlite'));
  assert.equal(stored.includes(card.code), false);
  assert.equal(stored.includes(password), false);
  const redeemed = await membership.redeem(first.token, { cardCode: card.code, deviceHash: deviceA });
  assert.equal(redeemed.effectivePlan, 'pro');
  assert.equal(redeemed.canUseCustomApi, true);
  const again = await membership.redeem(first.token, { cardCode: card.code, deviceHash: deviceA });
  assert.equal(again.proExpiresAt, redeemed.proExpiresAt);
  const missingDevice = await membership.session(first.token, {});
  assert.equal(missingDevice.effectivePlan, 'normal');
  assert.equal(missingDevice.deviceStatus, 'unavailable');
  const elsewhere = await membership.login({ username: 'owner', password, deviceHash: deviceB }, 'bind-login');
  assert.equal(elsewhere.effectivePlan, 'normal');
  assert.equal(elsewhere.deviceStatus, 'other-device');
  const other = await person(membership, 'other', deviceB, 'other');
  await assert.rejects(membership.redeem(other.token, { cardCode: card.code, deviceHash: deviceB }), { code: 'ACCOUNT_ALREADY_BOUND' });
  await membership.unbindAccount('owner');
  const rebound = await membership.redeem(first.token, { cardCode: card.code, deviceHash: deviceB });
  assert.equal(rebound.proExpiresAt, redeemed.proExpiresAt);
  assert.equal(rebound.effectivePlan, 'pro');
  await membership.revokeCard(card.cardId);
  const after = await membership.session(first.token, { deviceHash: deviceB });
  assert.equal(after.effectivePlan, 'normal');
});

test('normal users consume five calls at the locked address and pro does not', async (t) => {
  let clock = Date.parse('2026-11-26T15:59:00.000Z');
  const locked = 'https://locked.example/v1';
  const { membership } = await open(t, { now: () => clock, config: { lockedBaseUrl: locked } });
  const normal = await person(membership, 'daily', deviceA, 'daily');
  const call = (index, baseUrl = locked) => membership.permit(normal.token, {
    operationId: operation(index), action: 'image', endpoint: 'image', deviceHash: deviceA, baseUrl
  });
  await assert.rejects(call(0, 'https://other.example/v1'), { code: 'MEMBERSHIP_CHANGED' });
  assert.equal((await membership.quota(normal.token, { deviceHash: deviceA })).remaining, 5);
  for (let index = 0; index < 5; index += 1) {
    const permit = await call(index);
    assert.equal(permit.credential, undefined);
    assert.equal(permit.canUseCustomApi, false);
  }
  await assert.rejects(call(5), { code: 'DAILY_LIMIT' });
  await assert.rejects(membership.permit(normal.token, {
    operationId: operation(0), action: 'vision', endpoint: 'vision', deviceHash: deviceA, baseUrl: locked
  }), { code: 'OPERATION_CONFLICT' });
  clock = Date.parse('2026-11-26T16:00:00.000Z');
  const nextDay = await membership.quota(normal.token, { deviceHash: deviceA });
  assert.equal(nextDay.date, '2026-11-27');
  assert.equal(nextDay.remaining, 5);
  const [card] = await membership.issueCards({ days: 7 });
  await membership.redeem(normal.token, { cardCode: card.code, deviceHash: deviceA });
  for (let index = 0; index < 6; index += 1) {
    const permit = await membership.permit(normal.token, {
      operationId: operation(20 + index), action: 'image', endpoint: 'image', deviceHash: deviceA, baseUrl: 'https://custom.example/v1'
    });
    assert.equal(permit.canUseCustomApi, true);
    assert.equal(permit.credential, undefined);
  }
});

test('a repeated operation id still checks the locked address and Shanghai day', async (t) => {
  let clock = Date.parse('2026-11-26T15:00:00.000Z');
  const locked = 'https://locked.example/v1';
  const { membership } = await open(t, { now: () => clock, config: { lockedBaseUrl: locked } });
  const normal = await person(membership, 'repeat', deviceA, 'repeat');
  await membership.permit(normal.token, {
    operationId: operation(8), action: 'image', endpoint: 'image', deviceHash: deviceA, baseUrl: locked
  });
  await assert.rejects(membership.permit(normal.token, {
    operationId: operation(8), action: 'image', endpoint: 'image', deviceHash: deviceA, baseUrl: 'https://other.example/v1'
  }), { code: 'MEMBERSHIP_CHANGED' });
  assert.equal((await membership.quota(normal.token, { deviceHash: deviceA })).remaining, 4);
  clock = Date.parse('2026-11-26T16:00:00.000Z');
  await assert.rejects(membership.permit(normal.token, {
    operationId: operation(8), action: 'image', endpoint: 'image', deviceHash: deviceA, baseUrl: locked
  }), { code: 'OPERATION_CONFLICT' });
  assert.equal((await membership.quota(normal.token, { deviceHash: deviceA })).remaining, 5);
});

test('a permanent card stays on one device and another login is a normal member', async (t) => {
  let clock = Date.parse('2026-11-26T15:00:00.000Z');
  const { membership } = await open(t, { now: () => clock });
  const first = await person(membership, 'forever', deviceA, 'forever');
  const [card] = await membership.issueCards({ days: 0, count: 1 });
  const redeemed = await membership.redeem(first.token, { cardCode: card.code, deviceHash: deviceA });
  assert.equal(redeemed.effectivePlan, 'pro');
  assert.equal(redeemed.proExpiresAt, null);
  const elsewhere = await membership.login({ username: 'forever', password, deviceHash: deviceB }, 'forever-other');
  assert.equal(elsewhere.effectivePlan, 'normal');
  assert.equal(elsewhere.deviceStatus, 'other-device');
  clock = Date.parse('2040-01-01T00:00:00.000Z');
  const later = await membership.login({ username: 'forever', password, deviceHash: deviceA }, 'forever-later');
  assert.equal(later.effectivePlan, 'pro');
  assert.equal(later.proExpiresAt, null);
});

test('verify without the current device does not keep Pro from the login device', async (t) => {
  const { membership } = await open(t);
  const first = await person(membership, 'verifydevice', deviceA, 'verifydevice');
  const [card] = await membership.issueCards({ days: 3 });
  await membership.redeem(first.token, { cardCode: card.code, deviceHash: deviceA });
  const checked = await membership.verify(first.token);
  assert.equal(checked.effectivePlan, 'normal');
  assert.equal((await membership.session(first.token, { deviceHash: deviceA })).effectivePlan, 'pro');
});

test('a missing locked address does not consume quota', async (t) => {
  const { membership } = await open(t);
  const normal = await person(membership, 'waiting', deviceA, 'waiting');
  await assert.rejects(membership.permit(normal.token, {
    operationId: operation(1), action: 'image', endpoint: 'image', deviceHash: deviceA, baseUrl: 'https://locked.example/v1'
  }), { code: 'LOCKED_API_UNSET' });
  assert.equal((await membership.quota(normal.token, { deviceHash: deviceA })).remaining, 5);
});

test('membership http health and registration validation', async (t) => {
  const { membership } = await open(t);
  const server = createAccountServer({ accounts: membership });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const health = await fetch('http://127.0.0.1:' + port + '/health');
  assert.equal((await health.json()).service, 'pswb-membership');
  const response = await fetch('http://127.0.0.1:' + port + '/v1/accounts/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'member', password, confirmPassword: password, deviceHash: deviceA })
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'INVALID_INPUT');
});

test('local validation happens before a membership reservation, and a locked user keeps their own key', async () => {
  let reserved = false;
  const config = {
    baseUrl: 'https://locked.example/v1',
    model: 'demo',
    key: 'sk-user-owned',
    membership: { async authorize() { reserved = true; } }
  };
  await assert.rejects(generateImage(config, { prompt: '   ' }));
  assert.equal(reserved, false);
  await assert.rejects(generateImage({
    ...config,
    baseUrl: 'https://custom.example/v1',
    membership: { async authorize() { return { canUseCustomApi: false, lockedBaseUrl: 'https://locked.example/v1' }; } }
  }, { prompt: '一张海报' }), { code: 'MEMBERSHIP_CHANGED' });
  await assert.rejects(generateImage({
    ...config,
    membership: {
      async authorize() { throw new WorkbenchError(429, '今日 5 次已用完，明天 0 点后恢复。', 'DAILY_LIMIT'); }
    }
  }, { prompt: '一张海报' }), { code: 'DAILY_LIMIT' });
});

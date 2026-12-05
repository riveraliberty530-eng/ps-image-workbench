import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { normalizeModelBase } from './model-catalog.mjs';
import { WorkbenchError } from './service-utils.mjs';

const scrypt = promisify(scryptCallback);
const sessionDuration = 24 * 60 * 60 * 1000;
const attemptPeriod = 15 * 60 * 1000;
const maxSessions = 4000;
const dailyLimit = 5;
const shanghaiOffset = 8 * 60 * 60 * 1000;
const attempts = new Map();

function shanghaiDay(now) {
  return new Date(now + shanghaiOffset).toISOString().slice(0, 10);
}

function nextShanghaiMidnight(now) {
  const [year, month, date] = shanghaiDay(now).split('-').map(Number);
  return Date.UTC(year, month - 1, date) - shanghaiOffset + 24 * 60 * 60 * 1000;
}

function tokenHash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function limit(key, maximum) {
  const now = Date.now();
  for (const [name, attempt] of attempts) if (now >= attempt.expiresAt) attempts.delete(name);
  const attempt = attempts.get(key) ?? { count: 0, expiresAt: now + attemptPeriod };
  if (attempt.count >= maximum || attempts.size >= 2000) {
    throw new WorkbenchError(429, '尝试次数过多，请稍后重试。', 'RATE_LIMIT');
  }
  attempt.count += 1;
  attempts.set(key, attempt);
  return () => {
    if (attempts.get(key) !== attempt) return;
    if (--attempt.count === 0) attempts.delete(key);
  };
}

function identity(body, registering) {
  const username = typeof body?.username === 'string' ? body.username.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username)) {
    throw new WorkbenchError(400, '用户名需为 3–32 位英文、数字、点、下划线或连字符，并以英文或数字开头。', 'INVALID_INPUT');
  }
  if (!registering && !password) throw new WorkbenchError(400, '请输入密码。', 'INVALID_INPUT');
  if (password.length > 128 || (registering && password.length < 10)) {
    throw new WorkbenchError(400, '密码需为 10–128 个字符。', 'INVALID_INPUT');
  }
  if (registering && body?.confirmPassword !== password) {
    throw new WorkbenchError(400, '两次输入的密码不一致。', 'INVALID_INPUT');
  }
  return { username, password };
}

function contact(body) {
  const emailRaw = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const phoneRaw = typeof body?.phone === 'string' ? body.phone.trim().replace(/[\s-]/g, '') : '';
  const email = emailRaw || null;
  let phone = phoneRaw || null;
  if (email && (email.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email))) {
    throw new WorkbenchError(400, '请填写有效的邮箱。', 'INVALID_INPUT');
  }
  if (phone) {
    const normalized = phone.replace(/^\+86/, '');
    if (!/^1[3-9]\d{9}$/.test(normalized)) throw new WorkbenchError(400, '请填写有效的手机号。', 'INVALID_INPUT');
    phone = normalized;
  }
  if (!email && !phone) throw new WorkbenchError(400, '请至少填写邮箱或手机号。', 'INVALID_INPUT');
  return { email, phone };
}

function normalizeDevice(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new WorkbenchError(400, '设备码无效。', 'DEVICE_INVALID');
  }
  return value;
}

function httpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.href;
  } catch { return ''; }
}

function canonicalBase(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try { return normalizeModelBase(value); } catch { return ''; }
}

function readMembershipConfig(configPath) {
  let parsed = {};
  if (configPath) {
    try { parsed = JSON.parse(readFileSync(configPath, 'utf8')); } catch { parsed = {}; }
  }
  return { purchaseUrl: httpsUrl(parsed?.purchaseUrl), lockedBaseUrl: canonicalBase(parsed?.lockedBaseUrl) };
}

function operationId(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new WorkbenchError(400, '调用编号无效。', 'INVALID_INPUT');
  }
  return value.toLowerCase();
}

function endpointOf(body) {
  const endpoint = body?.endpoint === 'vision' || body?.action === 'vision' ? 'vision' : body?.endpoint === 'image' || body?.action === 'image' ? 'image' : '';
  if (!endpoint || body.action !== endpoint) throw new WorkbenchError(400, '请标明本次是生图还是文本调用。', 'INVALID_INPUT');
  return endpoint;
}

export function openMembership({ dataDirectory, hmacKey, configPath = '', config = null, now = Date.now }) {
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, 'membership.sqlite');
  const db = new DatabaseSync(databasePath);
  try { chmodSync(databasePath, 0o600); } catch { /* Windows 不使用 POSIX 权限。 */ }
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      username TEXT PRIMARY KEY,
      salt TEXT NOT NULL,
      verifier TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      device_hash TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cards (
      code_hmac TEXT PRIMARY KEY,
      card_id TEXT NOT NULL UNIQUE,
      duration_days INTEGER NOT NULL,
      redeem_deadline INTEGER NOT NULL,
      status TEXT NOT NULL,
      redeemed_by TEXT,
      device_hash TEXT,
      redeemed_at INTEGER,
      pro_expires_at INTEGER,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS quota_events (
      username TEXT NOT NULL,
      day TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (username, operation_id)
    );
    CREATE INDEX IF NOT EXISTS cards_user ON cards(redeemed_by);
    CREATE INDEX IF NOT EXISTS cards_device ON cards(device_hash);
  `);
  const key = Buffer.isBuffer(hmacKey) ? hmacKey : Buffer.from(hmacKey);
  if (key.length < 32) throw new Error('会员卡密密钥至少需要 32 字节。');
  let chain = Promise.resolve();
  const exclusive = (work) => {
    const run = chain.then(work, work);
    chain = run.then(() => {}, () => {});
    return run;
  };
  const transaction = (work) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 事务可能尚未开始。 */ }
      throw error;
    }
  };

  function codeMac(code) {
    return createHmac('sha256', key).update(code).digest('hex');
  }

  function activeCard(username, moment) {
    return db.prepare(`SELECT * FROM cards WHERE redeemed_by = ? AND status = 'active' AND (pro_expires_at IS NULL OR pro_expires_at > ?) ORDER BY pro_expires_at IS NULL DESC, pro_expires_at DESC LIMIT 1`).get(username, moment) ?? null;
  }

  function quotaView(username, moment, unlimited) {
    const day = shanghaiDay(moment);
    const row = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END), 0) AS used,
      COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending
      FROM quota_events WHERE username = ? AND day = ?`).get(username, day);
    const used = Number(row.used) || 0;
    const pending = Number(row.pending) || 0;
    return {
      date: day,
      timezone: 'Asia/Shanghai',
      limit: unlimited ? null : dailyLimit,
      used,
      pending,
      remaining: unlimited ? null : Math.max(0, dailyLimit - used - pending),
      resetAt: nextShanghaiMidnight(moment)
    };
  }

  function currentConfig() {
    if (config && typeof config === 'object') {
      return { purchaseUrl: httpsUrl(config.purchaseUrl), lockedBaseUrl: canonicalBase(config.lockedBaseUrl) };
    }
    return readMembershipConfig(configPath);
  }

  function buildState(username, device, moment, expiresAt) {
    const card = activeCard(username, moment);
    let deviceStatus = 'unbound';
    let effectivePlan = 'normal';
    if (!device) deviceStatus = 'unavailable';
    else if (card?.device_hash === device) {
      deviceStatus = 'matched';
      effectivePlan = 'pro';
    } else if (card?.device_hash) deviceStatus = 'other-device';
    return {
      username,
      expiresAt,
      plan: card ? 'pro' : 'normal',
      effectivePlan,
      proExpiresAt: card ? card.pro_expires_at : null,
      deviceStatus,
      canUseCustomApi: effectivePlan === 'pro',
      official: { image: false, vision: false },
      quota: quotaView(username, moment, effectivePlan === 'pro'),
      ...currentConfig()
    };
  }

  function sessionRow(token) {
    if (!token) return null;
    const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash(token));
    if (!row || row.expires_at <= now()) return null;
    return row;
  }

  function createSession(username, device) {
    const moment = now();
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(moment);
    const count = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
    if (count >= maxSessions) throw new WorkbenchError(503, '会话暂时已满，请稍后重试。', 'SESSION_FULL');
    const token = randomBytes(32).toString('base64url');
    const expiresAt = moment + sessionDuration;
    db.prepare('INSERT INTO sessions (token_hash, username, device_hash, expires_at) VALUES (?, ?, ?, ?)').run(tokenHash(token), username, device, expiresAt);
    return { token, ...buildState(username, device, moment, expiresAt) };
  }

  function requireSession(token, device) {
    const row = sessionRow(token);
    if (!row) throw new WorkbenchError(401, '会话已过期。', 'SESSION_EXPIRED');
    return { row, device: device ?? row.device_hash ?? null, moment: now() };
  }

  return {
    mode: 'membership',
    trustProxy: true,
    close() { db.close(); },
    async register(body, address = 'local') {
      const { username, password } = identity(body, true);
      const { email, phone } = contact(body);
      const device = normalizeDevice(body?.deviceHash);
      limit('register:' + address, 16);
      const salt = randomBytes(24);
      const verifier = await scrypt(password, salt, 64);
      return exclusive(() => transaction(() => {
        const existing = db.prepare('SELECT username FROM users WHERE username = ?').get(username);
        if (existing) throw new WorkbenchError(409, '这个用户名已注册，请登录或换一个用户名。', 'USERNAME_TAKEN');
        db.prepare('INSERT INTO users (username, salt, verifier, email, phone, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
          username, salt.toString('hex'), verifier.toString('hex'), email, phone, now());
        return createSession(username, device);
      }));
    },
    async login(body, address = 'local') {
      const { username, password } = identity(body, false);
      const device = normalizeDevice(body?.deviceHash);
      const releaseAddress = limit('login:' + address, 45);
      const releaseUser = limit('user:' + username, 12);
      const row = await exclusive(() => db.prepare('SELECT * FROM users WHERE username = ?').get(username));
      const verifier = await scrypt(password, Buffer.from(row?.salt ?? '00'.repeat(24), 'hex'), 64);
      let failed = true;
      try {
        const signed = await exclusive(() => transaction(() => {
          const current = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
          const expected = Buffer.from(current?.verifier ?? '00'.repeat(64), 'hex');
          if (!current || verifier.length !== expected.length || !timingSafeEqual(verifier, expected)) {
            throw new WorkbenchError(401, '用户名或密码不正确。', 'INVALID_LOGIN');
          }
          return createSession(username, device);
        }));
        failed = false;
        return signed;
      } finally {
        if (!failed) { releaseAddress(); releaseUser(); }
      }
    },
    verify(token, body = {}) {
      const device = normalizeDevice(body?.deviceHash);
      return exclusive(() => {
        const row = sessionRow(token);
        return row ? buildState(row.username, device, now(), row.expires_at) : null;
      });
    },
    logout(token) {
      return exclusive(() => {
        if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
        return { ok: true };
      });
    },
    session(token, body = {}) {
      const device = normalizeDevice(body.deviceHash);
      return exclusive(() => {
        const { row, moment } = requireSession(token, device);
        return buildState(row.username, device, moment, row.expires_at);
      });
    },
    quota(token, body = {}) {
      return this.session(token, body).then((state) => state.quota);
    },
    redeem(token, body = {}) {
      const device = normalizeDevice(body.deviceHash);
      const cardCode = typeof body.cardCode === 'string' ? body.cardCode.trim().replace(/\s+/g, '') : '';
      if (!/^[A-Za-z0-9_-]{20,128}$/.test(cardCode)) throw new WorkbenchError(400, '请输入有效的卡密。', 'CARD_INVALID');
      if (!device) throw new WorkbenchError(400, '无法读取这台电脑的设备码，暂时不能兑换卡密。', 'DEVICE_UNAVAILABLE');
      const mac = codeMac(cardCode);
      return exclusive(() => transaction(() => {
        const { row, moment } = requireSession(token, device);
        const card = db.prepare('SELECT * FROM cards WHERE code_hmac = ?').get(mac);
        if (!card) throw new WorkbenchError(404, '没有这张卡密。', 'CARD_NOT_FOUND');
        if (card.status === 'revoked') throw new WorkbenchError(403, '这张卡密已失效。', 'CARD_REVOKED');
        if (card.redeemed_by && card.redeemed_by !== row.username) {
          throw new WorkbenchError(409, '这张卡密已绑定其他账号。', 'ACCOUNT_ALREADY_BOUND');
        }
        if (card.device_hash && card.device_hash !== device) {
          throw new WorkbenchError(409, '这张卡密已绑定另一台电脑。', 'DEVICE_ALREADY_BOUND');
        }
        if (card.device_hash === device && card.redeemed_by === row.username) {
          return buildState(row.username, device, moment, row.expires_at);
        }
        if (!card.redeemed_by && card.redeem_deadline <= moment) {
          throw new WorkbenchError(403, '这张卡密已超过兑换期限。', 'CARD_EXPIRED');
        }
        const accountCard = activeCard(row.username, moment);
        if (accountCard && accountCard.card_id !== card.card_id) {
          throw new WorkbenchError(409, '这个账号已绑定另一张有效卡密。', 'ACCOUNT_ALREADY_BOUND');
        }
        const deviceCard = db.prepare(`SELECT card_id FROM cards WHERE device_hash = ? AND status = 'active' AND (pro_expires_at IS NULL OR pro_expires_at > ?)`).get(device, moment);
        if (deviceCard && deviceCard.card_id !== card.card_id) {
          throw new WorkbenchError(409, '这台电脑已绑定另一张卡密。', 'DEVICE_ALREADY_BOUND');
        }
        const redeemedAt = card.redeemed_at ?? moment;
        const proExpiresAt = card.duration_days === 0 ? null : (card.pro_expires_at ?? redeemedAt + card.duration_days * 24 * 60 * 60 * 1000);
        db.prepare(`UPDATE cards SET status = 'active', redeemed_by = ?, device_hash = ?, redeemed_at = ?, pro_expires_at = ? WHERE code_hmac = ?`).run(
          row.username, device, redeemedAt, proExpiresAt, mac);
        return buildState(row.username, device, moment, row.expires_at);
      }));
    },
    permit(token, body = {}) {
      const device = normalizeDevice(body.deviceHash);
      const id = operationId(body.operationId);
      const action = endpointOf(body);
      return exclusive(() => transaction(() => {
        const { row, moment } = requireSession(token, device);
        const state = buildState(row.username, device, moment, row.expires_at);
        const existing = db.prepare('SELECT * FROM quota_events WHERE username = ? AND operation_id = ?').get(row.username, id);
        if (existing && existing.action !== action) throw new WorkbenchError(409, '这个调用编号已经用于另一次操作。', 'OPERATION_CONFLICT');
        const decision = {
          operationId: id,
          allowed: true,
          canUseCustomApi: state.canUseCustomApi,
          effectivePlan: state.effectivePlan,
          lockedBaseUrl: state.lockedBaseUrl
        };
        if (state.effectivePlan !== 'pro') {
          if (!state.lockedBaseUrl) throw new WorkbenchError(503, '管理员尚未设置接口地址。', 'LOCKED_API_UNSET');
          if (canonicalBase(body.baseUrl) !== state.lockedBaseUrl) {
            throw new WorkbenchError(409, '会员权益已变化，请刷新面板并重新确认接口。', 'MEMBERSHIP_CHANGED');
          }
          if (existing && existing.day !== state.quota.date) {
            throw new WorkbenchError(409, '这个调用编号属于另一天。', 'OPERATION_CONFLICT');
          }
        }
        if (existing) return decision;
        if (state.effectivePlan === 'pro') return decision;
        if (state.quota.remaining <= 0) throw new WorkbenchError(429, '今日 5 次已用完，明天 0 点后恢复。', 'DAILY_LIMIT');
        db.prepare('INSERT INTO quota_events (username, day, operation_id, action, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
          row.username, state.quota.date, id, action, 'used', moment);
        return decision;
      }));
    },
    settle(token, body = {}) {
      const id = operationId(body.operationId);
      const outcome = body.outcome;
      if (!['used', 'released', 'pending'].includes(outcome)) throw new WorkbenchError(400, '结算状态无效。', 'INVALID_INPUT');
      return exclusive(() => transaction(() => {
        const { row } = requireSession(token);
        const existing = db.prepare('SELECT * FROM quota_events WHERE username = ? AND operation_id = ?').get(row.username, id);
        if (!existing) return { ok: true, outcome: 'absent' };
        if (existing.status === outcome) return { ok: true, outcome };
        if (existing.status !== 'pending') throw new WorkbenchError(409, '这次调用已经结算。', 'OPERATION_CONFLICT');
        db.prepare('UPDATE quota_events SET status = ? WHERE username = ? AND operation_id = ?').run(outcome, row.username, id);
        return { ok: true, outcome };
      }));
    },
    issueCards({ days, count = 1, deadline }) {
      const permanent = days === 0 || days === 'permanent';
      const duration = permanent ? 0 : Number(days);
      const copies = Number(count);
      if (!permanent && (!Number.isInteger(duration) || duration < 1 || duration > 3650)) throw new WorkbenchError(400, '卡密天数需为 1–3650，永久卡请用 0。', 'INVALID_INPUT');
      if (!Number.isInteger(copies) || copies < 1 || copies > 500) throw new WorkbenchError(400, '一次最多生成 500 张卡密。', 'INVALID_INPUT');
      return exclusive(() => transaction(() => {
        const moment = now();
        const redeemDeadline = Number.isFinite(deadline) ? deadline : permanent ? Date.UTC(2099, 0, 1) : moment + 3 * 365 * 24 * 60 * 60 * 1000;
        const issued = [];
        const insert = db.prepare(`INSERT INTO cards (code_hmac, card_id, duration_days, redeem_deadline, status) VALUES (?, ?, ?, ?, 'unused')`);
        for (let index = 0; index < copies; index += 1) {
          const code = randomBytes(32).toString('base64url');
          const cardId = 'card_' + randomBytes(6).toString('hex');
          insert.run(codeMac(code), cardId, duration, redeemDeadline);
          issued.push({ cardId, code, days: duration });
        }
        return issued;
      }));
    },
    listCards() {
      return exclusive(() => db.prepare(`SELECT card_id, duration_days, status, redeemed_by, redeemed_at, pro_expires_at, device_hash IS NOT NULL AS bound, redeem_deadline FROM cards ORDER BY redeem_deadline`).all());
    },
    revokeCard(cardId) {
      if (typeof cardId !== 'string' || !/^card_[a-f0-9]{12}$/.test(cardId)) throw new WorkbenchError(400, '卡号无效。', 'INVALID_INPUT');
      return exclusive(() => {
        const result = db.prepare(`UPDATE cards SET status = 'revoked', revoked_at = ? WHERE card_id = ? AND status != 'revoked'`).run(now(), cardId);
        if (result.changes < 1) throw new WorkbenchError(404, '没有可吊销的卡密。', 'CARD_NOT_FOUND');
        return { ok: true };
      });
    },
    unbindAccount(username) {
      const name = typeof username === 'string' ? username.trim().toLowerCase() : '';
      return exclusive(() => {
        const result = db.prepare(`UPDATE cards SET device_hash = NULL WHERE redeemed_by = ? AND status = 'active' AND device_hash IS NOT NULL`).run(name);
        if (result.changes < 1) throw new WorkbenchError(404, '这个账号没有可解绑的设备。', 'CARD_NOT_FOUND');
        return { ok: true };
      });
    },
    forgetUser(username) {
      const name = typeof username === 'string' ? username.trim().toLowerCase() : '';
      return exclusive(() => transaction(() => {
        const card = db.prepare('SELECT card_id FROM cards WHERE redeemed_by = ?').get(name);
        if (card) throw new WorkbenchError(409, '这个账号已经兑换过卡密，不能删除。', 'ACCOUNT_ALREADY_BOUND');
        db.prepare('DELETE FROM sessions WHERE username = ?').run(name);
        db.prepare('DELETE FROM quota_events WHERE username = ?').run(name);
        const result = db.prepare('DELETE FROM users WHERE username = ?').run(name);
        if (result.changes !== 1) throw new WorkbenchError(404, '没有这个账号。', 'CARD_NOT_FOUND');
        return { ok: true };
      }));
    }
  };
}

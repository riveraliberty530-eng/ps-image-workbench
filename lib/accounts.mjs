import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { apiBase, readJson, WorkbenchError, writeJson } from './service-utils.mjs';

const scrypt = promisify(scryptCallback);
const sessionDuration = 24 * 60 * 60 * 1000;
const attemptPeriod = 15 * 60 * 1000;
const maxSessionCount = 4000;
const tokenHash = (value) => createHash('sha256').update(value).digest('hex');
const pendingAccountUpdates = new Map();

function updateAccountFile(key, change) {
  const write = (pendingAccountUpdates.get(key) ?? Promise.resolve()).then(change);
  const settled = write.catch(() => {}).finally(() => {
    if (pendingAccountUpdates.get(key) === settled) pendingAccountUpdates.delete(key);
  });
  pendingAccountUpdates.set(key, settled);
  return write;
}

function userInput(body, registering) {
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username)) {
    throw new WorkbenchError(400, '用户名需为 3–32 位英文、数字、点、下划线或连字符，并以英文或数字开头。');
  }
  if (!registering && !password) throw new WorkbenchError(400, '请输入密码。');
  if (password.length > 128 || (registering && password.length < 10)) {
    throw new WorkbenchError(400, '密码需为 10–128 个字符。');
  }
  return { username, password };
}

export function localAccounts(dataDirectory) {
  const database = join(dataDirectory, 'accounts.json');
  const sessionsPath = join(dataDirectory, 'sessions.json');
  const canonicalDirectory = resolve(dataDirectory);
  const directoryKey = process.platform === 'win32' ? canonicalDirectory.toLowerCase() : canonicalDirectory;
  const usersKey = join(directoryKey, 'accounts.json');
  const sessionsKey = join(directoryKey, 'sessions.json');
  const attempts = new Map();

  function limit(key, maximum) {
    const now = Date.now();
    for (const [name, attempt] of attempts) if (now >= attempt.expiresAt) attempts.delete(name);
    const attempt = attempts.get(key) ?? { count: 0, expiresAt: now + attemptPeriod };
    if (attempt.count >= maximum || attempts.size >= 2000) {
      throw new WorkbenchError(429, '尝试次数过多，请稍后重试。');
    }
    attempt.count++;
    attempts.set(key, attempt);
    return () => {
      if (attempts.get(key) !== attempt) return;
      if (--attempt.count === 0) attempts.delete(key);
    };
  }

  function updateSessions(change) {
    return updateAccountFile(sessionsKey, async () => {
      const sessions = await readJson(sessionsPath, {});
      const now = Date.now();
      for (const [hash, info] of Object.entries(sessions)) {
        if (info.expiresAt <= now) delete sessions[hash];
      }
      const result = change(sessions, now);
      await writeJson(sessionsPath, sessions);
      return result;
    });
  }

  function newSession(username) {
    return updateSessions((sessions, now) => {
      if (Object.keys(sessions).length >= maxSessionCount) throw new WorkbenchError(503, '会话暂时已满，请稍后重试。');
      const token = randomBytes(32).toString('base64url');
      const expiresAt = now + sessionDuration;
      sessions[tokenHash(token)] = { username, expiresAt };
      return { username, token, expiresAt };
    });
  }

  return {
    mode: 'local',
    register(body, address = 'local') {
      limit('register:' + address, 16);
      const { username, password } = userInput(body, true);
      return updateAccountFile(usersKey, async () => {
        const users = await readJson(database, []);
        if (users.some((user) => user.username === username)) {
          throw new WorkbenchError(409, '这个用户名已注册，请登录或换一个用户名。');
        }
        const salt = randomBytes(24);
        const verifier = await scrypt(password, salt, 64);
        users.push({ username, salt: salt.toString('hex'), verifier: verifier.toString('hex') });
        await writeJson(database, users);
        return newSession(username);
      });
    },
    async login(body, address = 'local') {
      const { username, password } = userInput(body, false);
      const releaseAddress = limit('login:' + address, 45);
      let releaseUser;
      let wrongPassword = false;
      try {
        releaseUser = limit('user:' + username, 12);
        const users = await readJson(database, []);
        const user = users.find((item) => item.username === username);
        const verifier = await scrypt(password, Buffer.from(user?.salt ?? '00'.repeat(24), 'hex'), 64);
        const expected = Buffer.from(user?.verifier ?? '00'.repeat(64), 'hex');
        wrongPassword = !timingSafeEqual(verifier, expected) || !user;
        if (wrongPassword) throw new WorkbenchError(401, '用户名或密码不正确。');
        return newSession(username);
      } finally {
        if (!wrongPassword) { releaseAddress(); releaseUser?.(); }
      }
    },
    async verify(token) {
      if (!token) return null;
      await pendingAccountUpdates.get(sessionsKey);
      const sessions = await readJson(sessionsPath, {});
      const info = sessions[tokenHash(token)];
      return info && info.expiresAt > Date.now() ? info : null;
    },
    async logout(token) {
      if (token) await updateSessions(sessions => { delete sessions[tokenHash(token)]; });
    }
  };
}

export function remoteAccounts(address) {
  const baseUrl = apiBase(address, '账号服务器');
  const messages = new Map([
    [400, '请检查用户名和密码格式。'],
    [401, '用户名或密码不正确，或会话已过期。'],
    [409, '这个用户名已注册，请登录或换一个用户名。'],
    [429, '尝试次数过多，请稍后重试。']
  ]);
  const invalidRemote = () => new WorkbenchError(502, '账号服务器暂时不可用，请检查部署地址。');

  async function request(action, body, token) {
    let result;
    try {
      result = await fetch(baseUrl + '/v1/accounts/' + action, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {})
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(12000)
      });
    } catch { throw invalidRemote(); }
    if (!result.ok) {
      if (messages.has(result.status)) throw new WorkbenchError(result.status, messages.get(result.status));
      throw invalidRemote();
    }
    const content = await result.json().catch(() => null);
    if (!content || (action !== 'logout' && (typeof content.username !== 'string' ||
        !Number.isFinite(content.expiresAt) || content.expiresAt <= Date.now())) ||
        ((action === 'login' || action === 'register') && !/^[A-Za-z0-9_-]{43}$/.test(content.token ?? ''))) {
      throw invalidRemote();
    }
    return content;
  }

  const cache = new Map();
  return {
    mode: 'server',
    register: (body) => request('register', body),
    login: (body) => request('login', body),
    async verify(token) {
      if (!token) return null;
      const lookup = tokenHash(token);
      const now = Date.now();
      for (const [key, entry] of cache) if (entry.until <= now) cache.delete(key);
      if (cache.has(lookup)) return cache.get(lookup).info;
      try {
        const info = await request('session', {}, token);
        cache.set(lookup, { info, until: Math.min(info.expiresAt, now + 60000) });
        return info;
      } catch (error) {
        if (error.status === 401) return null;
        throw error;
      }
    },
    async logout(token) {
      if (!token) return;
      cache.delete(tokenHash(token));
      await request('logout', {}, token);
    }
  };
}

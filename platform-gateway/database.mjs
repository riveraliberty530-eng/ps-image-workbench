import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { WorkbenchError } from '../lib/service-utils.mjs';

const scrypt = promisify(derive);
export const sha = data => createHash('sha256').update(data).digest('hex');
const validUser = /^wd\.[a-z0-9][a-z0-9._-]{1,27}$/;
export const operationPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.(?:[1-9]|[1-9]\d)$/;

export function openStore(directory) {
  mkdirSync(join(directory, 'results'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'gateway.sqlite'));
  db.exec([
    'PRAGMA busy_timeout=5000', 'PRAGMA journal_mode=WAL', 'PRAGMA synchronous=FULL',
    'CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, salt BLOB NOT NULL, verifier BLOB NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, username TEXT NOT NULL, expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS jobs (username TEXT, op TEXT, fingerprint TEXT, route TEXT, state TEXT, created INTEGER, mime TEXT, size INTEGER DEFAULT 0, http INTEGER, code TEXT, PRIMARY KEY(username,op))',
    'CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY, username TEXT, op TEXT, upstream TEXT, model TEXT, route TEXT, started INTEGER, http INTEGER, trace TEXT, outcome TEXT, source_bytes INTEGER, mask_bytes INTEGER)',
    'CREATE INDEX IF NOT EXISTS attempt_time ON attempts(username,started)'
  ].join(';'));
  return db;
}

export async function createUser(db, username, password) {
  if (!validUser.test(username) || typeof password !== 'string' || password.length < 14 || password.length > 128)
    throw new Error('Use a wd. account name and a 14–128 character password.');
  const salt = randomBytes(24);
  const verifier = await scrypt(password, salt, 64);
  db.prepare('INSERT INTO users VALUES(?,?,?)').run(username, salt, verifier);
}

export async function login(db, { username, password }) {
  if (!validUser.test(username || '') || typeof password !== 'string' || password.length > 128 || !password.length)
    throw new WorkbenchError(401, '用户名或密码不正确。');
  const user = db.prepare('SELECT salt,verifier FROM users WHERE username=?').get(username);
  const digest = await scrypt(password, user?.salt || Buffer.alloc(24), 64);
  if (!timingSafeEqual(digest, user?.verifier || Buffer.alloc(64)) || !user)
    throw new WorkbenchError(401, '用户名或密码不正确。');
  const token = 'pswd_' + randomBytes(28).toString('base64url');
  const now = Date.now(), expiresAt = now + 86400000;
  db.prepare('DELETE FROM sessions WHERE expires<=?').run(now);
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha(token), username, expiresAt);
  return { token, username, expiresAt };
}

export function session(db, header) {
  const token = /^Bearer (pswd_[A-Za-z0-9_-]{38})$/.exec(header || '')?.[1];
  const digest = token && sha(token);
  const user = digest && db.prepare('SELECT username,expires AS expiresAt FROM sessions WHERE digest=? AND expires>?').get(digest, Date.now());
  if (!user) throw new WorkbenchError(401, '请使用有效的平台账号登录。');
  return { user, digest };
}

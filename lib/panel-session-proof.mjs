import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const proofLifetimeMs = 7 * 24 * 60 * 60 * 1000;

export function issuePanelProof(key, nonce = randomBytes(16).toString('hex'), issuedAt = Date.now()) {
  const signature = createHmac('sha256', key).update('pswb-cep-v1\n' + issuedAt + '\n' + nonce).digest('hex');
  return ['v1', issuedAt, nonce, signature].join('.');
}

export function validPanelProof(value, key) {
  if (typeof value !== 'string') return false;
  const parts = /^v1\.([1-9][0-9]{12})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(value);
  if (!parts) return false;
  const [, issuedAt, nonce] = parts;
  const age = Date.now() - Number(issuedAt);
  return age >= -30000 && age <= proofLifetimeMs &&
    timingSafeEqual(Buffer.from(value), Buffer.from(issuePanelProof(key, nonce, issuedAt)));
}

// A native <img> cannot supply the launch header. Sign only its individual read
// path and current account session. This tag never authorizes another API.
export function panelImageTag(key, token, path) {
  return createHmac('sha256', key).update('pswb-image-v1\n' + token + '\n' + path).digest('base64url');
}

export function validPanelImage(key, token, path, tag) {
  return Boolean(token && typeof tag === 'string' && /^[A-Za-z0-9_-]{43}$/.test(tag) &&
    /^\/api\/jobs\/[a-f0-9-]{36}\/(?:source|output\/\d+|layer\/(?:-1|\d+))$/.test(path) &&
    timingSafeEqual(Buffer.from(tag), Buffer.from(panelImageTag(key, token, path))));
}

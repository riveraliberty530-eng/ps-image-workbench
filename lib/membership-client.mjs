import { randomUUID } from 'node:crypto';
import { apiBase, WorkbenchError } from './service-utils.mjs';
import { deviceHash as currentDevice } from './device-code.mjs';

export function membershipAccounts(address, deviceCode = currentDevice) {
  const baseUrl = apiBase(address, '会员服务器');

  async function request(action, body, token) {
    const device = await deviceCode();
    let result;
    try {
      result = await fetch(baseUrl + '/v1/accounts/' + action, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {})
        },
        body: JSON.stringify({ ...body, deviceHash: device }),
        redirect: 'error',
        signal: AbortSignal.timeout(12000)
      });
    } catch {
      throw new WorkbenchError(502, '会员服务器暂时不可用，请检查部署地址。');
    }
    const content = await result.json().catch(() => null);
    if (!result.ok) {
      const message = typeof content?.error === 'string' && content.error.trim()
        ? content.error.trim().slice(0, 300)
        : '会员服务器暂时不可用，请检查部署地址。';
      throw new WorkbenchError(result.status, message, content?.code);
    }
    if (action === 'logout') return { ok: true };
    if (action === 'quota' || action === 'model/permit' || action === 'model/settle') return content;
    if (!content || typeof content.username !== 'string' || !Number.isFinite(content.expiresAt) || content.expiresAt <= Date.now()) {
      throw new WorkbenchError(502, '会员服务器暂时不可用，请检查部署地址。');
    }
    if ((action === 'register' || action === 'login') && !/^[A-Za-z0-9_-]{43}$/.test(content.token ?? '')) {
      throw new WorkbenchError(502, '会员服务器暂时不可用，请检查部署地址。');
    }
    return content;
  }

  return {
    mode: 'membership',
    register: (body) => request('register', body),
    login: (body) => request('login', body),
    verify(token) {
      if (!token) return null;
      return request('session', {}, token).catch((error) => {
        if (error.status === 401) return null;
        throw error;
      });
    },
    logout(token) {
      if (!token) return;
      return request('logout', {}, token);
    },
    redeem: (token, body) => request('redeem', { cardCode: typeof body?.cardCode === 'string' ? body.cardCode : '' }, token),
    permit(token, { endpoint, baseUrl }) {
      return request('model/permit', { operationId: randomUUID(), action: endpoint, endpoint, baseUrl }, token);
    },
    settle: (token, { operationId, outcome }) => request('model/settle', { operationId, outcome }, token)
  };
}

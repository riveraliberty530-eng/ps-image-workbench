import { remoteAccounts } from './accounts.mjs';
import { listProviderModels } from './model-catalog.mjs';
import { apiBase, WorkbenchError } from './service-utils.mjs';
import { readBody, validatedImage } from './providers.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

async function deliverPlatformImage(url, token, submit, op) {
  let dispatched = false, status;
  const started = Date.now();
  const transport = {
    headers: () => ({'Idempotency-Key':op}),
    dispatch: () => {dispatched = true;},
    response: code => {status = code;}
  };
  try { return await submit(transport); }
  catch (original) {
    if (!dispatched || (status >= 400 && status < 500 && status !== 408)) throw original;
    const base = url + '/operations/' + encodeURIComponent(op);
    const get = path => fetch(base + path, {headers:{authorization:'Bearer ' + token},
      redirect:'error',signal:AbortSignal.timeout(20000)});
    const deadline = Math.max(started + 540000, Date.now() + 15000);
    let misses = 0, unavailable = 0;
    while (Date.now() < deadline) {
      try {
        const state = await get('/status');
        if (state.ok) {
          const receipt = await state.json();
          if (receipt.state === 'ready') {
            const result = await get('/result');
            if (result.ok) return validatedImage(await readBody(result,24*1024*1024,'平台结果'),'平台结果');
            await result.body?.cancel();
            if (result.status < 500) break;
            if (++unavailable >= 4) break;
          } else if (receipt.state !== 'running') break;
          else unavailable = 0;
        } else {
          await state.body?.cancel();
          if (state.status === 404) {if (++misses >= 3) break;}
          else if (state.status < 500 || ++unavailable >= 4) break;
        }
      } catch { if (++unavailable >= 4) break; }
      await sleep(2000);
    }
    throw original;
  }
}

export function createPlatformPanel(address, original) {
  const base = apiBase(address, '平台');
  const remote = remoteAccounts(base);
  const owned = username => /^wd\./i.test(username || '');
  const issued = token => /^pswd_[A-Za-z0-9_-]{38}$/.test(token || '');
  const credentials = new WeakMap();
  const modelBase = base + '/v1';
  let cached;
  async function catalog(token) {
    if (!issued(token)) throw new WorkbenchError(401, '请重新登录平台账号。');
    return listProviderModels({ baseUrl: modelBase, key: token });
  }
  return {
    accounts: {
      mode: original.mode,
      register(body, ...args) {
        if (owned(body.username)) throw new WorkbenchError(403, '平台账号由管理员开通，请使用已分配的账号登录。');
        return original.register(body, ...args);
      },
      login(body, ...args) { return (owned(body.username) ? remote : original).login(body, ...args); },
      verify(token) { return (issued(token) ? remote : original).verify(token); },
      logout(token) { return (issued(token) ? remote : original).logout(token); }
    },
    isPlatform: (account, slot) => owned(account?.username) && slot === '1',
    catalog,
    credentials: role => credentials.get(role),
    async profile(token, operation) {
      if (!issued(token)) throw new WorkbenchError(401, '请重新登录平台账号。');
      if (!cached || cached.until < Date.now()) {
        const { models } = await catalog(token);
        const image = models.find(m => m.kind === 'image')?.id;
        const vision = models.find(m => m.kind === 'text')?.id;
        if (!image || !vision) throw new WorkbenchError(503, '平台模型目录缺少生图或文本模型。');
        cached = { image, vision, until: Date.now() + 60000 };
      }
      let sequence = 0;
      const role = model => {
        const value = { baseUrl: modelBase, model, secret: 'platform-session' };
        // The gateway session is transient. Only the original settings store writes direct API keys.
        credentials.set(value, { baseUrl: modelBase, model, key: token,
          transport: {
            headers: () => ({ 'Idempotency-Key': operation + '.' + (++sequence) }),
            withImageOperation: submit => deliverPlatformImage(modelBase,token,submit,operation + '.' + (++sequence))
          } });
        return value;
      };
      return { profileName: '平台 WD', platform: true, image: role(cached.image), vision: role(cached.vision) };
    }
  };
}

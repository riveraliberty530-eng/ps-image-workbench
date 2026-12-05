import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localAccounts, remoteAccounts } from './lib/accounts.mjs';
import * as nativePhotoshop from './lib/photoshop.mjs';
import * as providers from './lib/providers.mjs';
import { createJobs } from './lib/jobs.mjs';
import { publicSettings, settingsStore } from './lib/settings.mjs';
import { listProviderModels, normalizeModelBase } from './lib/model-catalog.mjs';
import { createPanelAccount, createPanelLogin } from './lib/panel-account.mjs';
import { promptCsvLimit } from './lib/prompt-templates.mjs';
import { panelImageTag, validPanelImage, validPanelProof } from './lib/panel-session-proof.mjs';
import { capturePanelReference } from './lib/panel-reference.mjs';
import { supportedPhotoshop } from './lib/photoshop-versions.mjs';
import { createAgentRuns } from './lib/panel-agent-runs.mjs';
import { preflightDocument } from './lib/document-preflight.mjs';
import { referenceByteLimit } from './lib/reference-upload.mjs';
import { bundledPhotoshopMcpAvailable } from './lib/embedded/catalog.mjs';
import { quickActions, runQuickAction } from './lib/ps-quick-actions.mjs';
import metadata from './package.json' with { type: 'json' };
import { readJson, reportError, requestJson, sendJson, WorkbenchError } from './lib/service-utils.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const panelVersion = metadata.panelVersion;
const noPhotoshop = { connected: false, document: null, hasSelection: false };
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]
]);
const panelAssets = new Map([
  ['/panel', ['panel.html', 'text/html; charset=utf-8']],
  ['/panel.js', ['panel.js', 'text/javascript; charset=utf-8']],
  ['/panel-ime.js', ['panel-ime.js', 'text/javascript; charset=utf-8']],
  ['/panel-agent.js', ['panel-agent.js', 'text/javascript; charset=utf-8']],
  ['/panel.css', ['panel.css', 'text/css; charset=utf-8']]
]);
const restrictedPolicy = [
  "default-src 'self'", "img-src 'self' data: blob:", "object-src 'none'",
  "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"
].join('; ');

function cookieValue(request, cookieName) {
  const prefix = cookieName + '=';
  const entry = (request.headers.cookie ?? '').split(';').map(item => item.trim()).find(item => item.startsWith(prefix));
  const value = entry?.slice(prefix.length) || '';
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : '';
}

function setSession(response, token, expiresAt, cookieName, persistent = true) {
  const seconds = token ? Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)) : 0;
  const lifetime = !token || persistent ? '; Max-Age=' + seconds : '';
  response.setHeader('Set-Cookie', cookieName + '=' + token + '; HttpOnly; SameSite=Strict; Path=/' + lifetime);
}

const panelPresets = new Set(['1', '2']);
const cepOrigins = new Set([undefined, 'null', 'file://']);

function sameLoopback(request, path, hasLaunchProof) {
  const port = request.socket.localPort;
  if (request.headers.host !== '127.0.0.1:' + port) throw new WorkbenchError(403, '工作台仅接受本机访问。');
  const origin = 'http://127.0.0.1:' + port;
  if (request.method === 'GET' || request.method === 'HEAD' || request.headers.origin === origin) return;
  // Legacy CEP can use an opaque file origin, even for the localhost panel page.
  if (hasLaunchProof && cepOrigins.has(request.headers.origin) && path.startsWith('/api/') &&
      (request.method === 'POST' || request.method === 'PUT') && panelPresets.has(request.headers['x-pswb-preset'])) return;
  throw new WorkbenchError(403, '工作台请求必须来自本机页面。');
}

function allowPost(method) {
  if (method !== 'POST') throw new WorkbenchError(405, '请求方法不支持。');
}

function requestMajor(panelMajor, bodyMajor, required = false) {
  if (bodyMajor !== undefined && !supportedPhotoshop(bodyMajor)) {
    throw new WorkbenchError(400, '请选择 Photoshop 20.x–28.x 的桌面版本。');
  }
  if (panelMajor !== undefined && bodyMajor !== undefined && panelMajor !== bodyMajor) {
    throw new WorkbenchError(409, '请求的版本与当前 Photoshop 面板不一致。请重新读取文档。');
  }
  const major = panelMajor ?? bodyMajor;
  if (required && major === undefined) throw new WorkbenchError(400, '请从目标 Photoshop 的工作台面板执行此操作。');
  return major;
}

export function createWorkbench({
  dataDirectory,
  accountUrl = '',
  accounts = accountUrl ? remoteAccounts(accountUrl) : localAccounts(join(dataDirectory, 'local-accounts')),
  photoshop = nativePhotoshop,
  adapters = providers,
  protector,
  panel
}) {
  const authority = accountUrl || 'local';
  const cookieName = panel ? (panel.trial ? 'pswb_platform_trial' : 'pswb_panel') : 'pswb';
  const fingerprint = createHash('sha256').update(resolve(dataDirectory)).digest('hex').slice(0, 18);
  const settings = settingsStore(dataDirectory, authority, protector, { panel: Boolean(panel) });
  const platform = panel?.platform;
  const membershipMode = accounts.mode === 'membership';
  function membershipNormal(account) {
    return Boolean(account) && membershipMode && account.canUseCustomApi !== true;
  }
  function sameLockedBase(value, locked) {
    try { return Boolean(locked) && normalizeModelBase(value) === normalizeModelBase(locked); }
    catch { return false; }
  }
  function requireLockedForm(account, submitted) {
    if (!membershipNormal(account)) return;
    if (!account.lockedBaseUrl) throw new WorkbenchError(503, '管理员尚未设置接口地址。', 'LOCKED_API_UNSET');
    if (!sameLockedBase(submitted, account.lockedBaseUrl)) {
      throw new WorkbenchError(409, '接口地址已更新，请刷新面板，并用锁定地址重新填写 Key。', 'MEMBERSHIP_CHANGED');
    }
  }
  function markStaleProviders(snapshot, locked) {
    const stale = new Set();
    if (Array.isArray(snapshot.providers)) {
      snapshot.providers = snapshot.providers.map((provider) => {
        if (locked && sameLockedBase(provider.baseUrl, locked)) return provider;
        stale.add(provider.id);
        return { ...provider, needsReconfigure: true };
      });
    }
    for (const role of ['image', 'vision']) {
      const selected = snapshot.selection?.[role]?.providerId || snapshot[role]?.providerId;
      if (!selected || !stale.has(selected)) continue;
      snapshot[role] = { baseUrl: '', model: '', hasKey: false, needsReconfigure: true };
      if (snapshot.selection) snapshot.selection[role] = { providerId: '', model: '' };
    }
    const ready = (role) => Boolean(snapshot[role]?.baseUrl && snapshot[role]?.model && snapshot[role]?.hasKey);
    snapshot.access = { basic: ready('image'), advanced: ready('image') && ready('vision') };
    return snapshot;
  }
  const jobSettings = {
    async credentials(role) {
      if (role?.membership) {
        const ready = await settings.credentials(role);
        return { ...ready, membership: role.membership };
      }
      if (platform) {
        const hosted = platform.credentials(role);
        if (hosted && typeof hosted.then === 'function') return hosted.then((value) => value || settings.credentials(role));
        if (hosted) return hosted;
      }
      return settings.credentials(role);
    }
  };
  const jobs = createJobs(dataDirectory, { ...adapters, photoshop }, jobSettings);
  const panelAccounts = panel && createPanelAccount(dataDirectory, { version: panelVersion });
  const agentRuns = panel && createAgentRuns(dataDirectory, {photoshop, jobs, panelAccounts});
  const panelLogin = panel && createPanelLogin(dataDirectory, authority, accounts, protector);
  const photoshopStates = new Map();

  async function state(account, profile, major) {
    const cached = photoshopStates.get(major);
    const snapshot = {
      account: {
        signedIn: Boolean(account),
        username: account?.username ?? '',
        mode: accounts.mode,
        ...(membershipMode ? {
          membership: true,
          plan: account?.plan ?? 'normal',
          effectivePlan: account?.effectivePlan ?? 'normal',
          canUseCustomApi: account?.canUseCustomApi === true,
          deviceStatus: account?.deviceStatus ?? 'unbound',
          proExpiresAt: account?.proExpiresAt ?? null,
          quota: account?.quota ?? null,
          purchaseUrl: account?.purchaseUrl ?? '',
          lockedBaseUrl: account?.lockedBaseUrl ?? '',
          official: account?.official ?? { image: false, vision: false }
        } : {})
      },
      ...publicSettings(profile ?? await settings.get(account?.username)),
      ...(profile?.platform && { platform: true }),
      photoshop: account && cached?.username === account.username ? cached.status : noPhotoshop
    };
    if (membershipNormal(account)) markStaleProviders(snapshot, account.lockedBaseUrl || '');
    return snapshot;
  }

  return createServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', restrictedPolicy);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    try {
      const method = request.method;
      const url = new URL(request.url, 'http://127.0.0.1');
      const path = url.pathname;
      const launchProof = panel && validPanelProof(request.headers['x-pswb-cep-proof'], panel.key);
      sameLoopback(request, path, launchProof);
      const token = cookieValue(request, cookieName);
      if (panel && path.startsWith('/api/') && !launchProof &&
          !(method === 'GET' && validPanelImage(panel.key, token, path, url.searchParams.get('image')))) {
        throw new WorkbenchError(403, '请从 Photoshop 的扩展菜单重新打开工作台，以验证当前 Windows 用户。');
      }
      const hostHeader = request.headers['x-pswb-host'];
      let panelMajor;
      if (panel && hostHeader !== undefined) {
        panelMajor = Number(hostHeader);
        if (!supportedPhotoshop(panelMajor) || hostHeader !== String(panelMajor)) {
          throw new WorkbenchError(400, '工作台的 Photoshop 宿主版本无效。');
        }
      }
      if (method === 'GET' && path === '/health') {
        if (panel) {
          const nonce = new URL(request.url, 'http://127.0.0.1').searchParams.get('nonce');
          const proof = /^[a-f0-9]{32}$/.test(nonce ?? '') ? createHmac('sha256', panel.key).update(nonce).digest('hex') : undefined;
          return sendJson(response, 200, { product: 'pswb-imagepanel', version: panelVersion, fingerprint, proof });
        }
        return sendJson(response, 200, { product: 'ps-image-workbench', version: '0.1.0', fingerprint });
      }
      const asset = panel ? panelAssets.get(path === '/' ? '/panel' : path) : assets.get(path);
      if (asset && method === 'GET') {
        const body = await readFile(join(root, 'ui', asset[0]));
        response.writeHead(200, { 'Content-Type': asset[1], 'Content-Length': body.length });
        response.end(body);
        return;
      }
      if (path === '/api/account/register' || path === '/api/account/login') {
        allowPost(method);
        const action = path.split('/').at(-1);
        const body = await requestJson(request, 4096);
        const { signed, persistent, loginNotice } = panelLogin ?
          await panelLogin.signIn(action, body, request.socket.remoteAddress) :
          { signed: await accounts[action](body, request.socket.remoteAddress) };
        setSession(response, signed.token, signed.expiresAt, cookieName, persistent);
        const signedProfile = platform?.isPlatform(signed, '1') ? await platform.profile(signed.token) : undefined;
        const snapshot = await state(signed, signedProfile, panelMajor);
        if (loginNotice) snapshot.loginNotice = loginNotice;
        return sendJson(response, 200, snapshot);
      }
      if (panelLogin && method === 'POST' && path === '/api/account/forget-login') {
        const { username } = await requestJson(request, 1024);
        await panelLogin.forget(username);
        return sendJson(response, 200, await panelLogin.options());
      }
      if (path === '/api/account/logout') {
        allowPost(method);
        agentRuns?.logout(token);
        if (panelLogin) await panelLogin.disableAutoLogin();
        setSession(response, '', 0, cookieName);
        await accounts.logout(token).catch(() => {});
        return sendJson(response, 200, await state(null));
      }
      const account = await accounts.verify(token);
      const slot = panel ? request.headers['x-pswb-preset'] || '1' : '1';
      if (!panelPresets.has(slot)) throw new WorkbenchError(400, '模型配置编号无效。');
      const platformOwned = Boolean(platform?.isPlatform(account, '1'));
      const managed = platform?.isPlatform(account, slot);
      // For WD-managed accounts, slot 1 is platform-hosted and slot 2 uses their own multi-provider store.
      const profileUser = account && (slot === '1' || platformOwned ? account.username : account.username + '\0preset2');
      const profileFor = async (operation) => {
        const profile = managed ? await platform.profile(token, operation) : await settings.get(profileUser);
        if (!membershipMode || !profile) return profile;
        const gate = { authorize: (endpoint, baseUrl) => accounts.permit(token, { endpoint, baseUrl }) };
        const wrap = (role) => role && typeof role === 'object' ? { ...role, membership: gate } : role;
        return { ...profile, image: wrap(profile.image), vision: wrap(profile.vision) };
      };
      if (method === 'GET' && path === '/api/state') {
        const snapshot = await state(account, await profileFor(), panelMajor);
        if (panel) {
          snapshot.account.serviceLabel = panel.serviceLabel;
          snapshot.account.serviceChannel = platform ? 'wd' : 'public';
          if (platformOwned) snapshot.account.platformOwned = true;
          snapshot.account.savedLogin = await panelLogin.options();
        }
        return sendJson(response, 200, snapshot);
      }
      if (!account) throw new WorkbenchError(401, '请先登录工作台。');
      if (panel && method === 'POST' && path === '/api/account/redeem') {
        if (!membershipMode) throw new WorkbenchError(404, '接口不存在。');
        const updated = await accounts.redeem(token, await requestJson(request, 4096));
        const snapshot = await state(updated, await settings.get(updated.username), panelMajor);
        snapshot.account.serviceLabel = panel.serviceLabel;
        snapshot.account.savedLogin = await panelLogin.options();
        return sendJson(response, 200, snapshot);
      }
      const owner = authority + '\0' + account.username;
      function jobForPanel(job) {
        if (!panel) return job;
        const imageUrl = path => path + '?image=' + panelImageTag(panel.key, token, path);
        return { ...job, outputs:job.outputs.map(output => ({...output, url:imageUrl(output.url)})),
          ...(job.layers && {layers:job.layers.map(layer=>layer.url ? {...layer,url:imageUrl(layer.url)} : layer)}),
          ...(job.hasSourcePreview && {sourcePreviewUrl:imageUrl('/api/jobs/' + job.id + '/source')}) };
      }
      if (panel && path.startsWith('/api/agent/')) {
        const legacyScopes = major => (!managed && slot === '1' ? [[owner, '2', major]] : []);
        if (method === 'GET' && (path === '/api/agent/conversations' || path.startsWith('/api/agent/conversations/'))) {
          const major = requestMajor(panelMajor, undefined, true);
          const scope = [owner, slot, major];
          const fallbacks = legacyScopes(major);
          if (path === '/api/agent/conversations') {
            return sendJson(response, 200, {conversations:await agentRuns.recent(scope, fallbacks)});
          }
          return sendJson(response, 200, await agentRuns.conversation(scope, path.slice('/api/agent/conversations/'.length), fallbacks));
        }
        if (method === 'POST' && path === '/api/agent/preflight') {
          const body = await requestJson(request, 2048);
          const major = requestMajor(panelMajor, body.major, true);
          return sendJson(response, 200, await preflightDocument(photoshop, major));
        }
        if (method === 'GET' && path === '/api/agent/capabilities') {
          const available = bundledPhotoshopMcpAvailable(panelMajor);
          return sendJson(response, 200, {bundledAvailable:available, externalAvailable:available});
        }
        if (method === 'POST' && path === '/api/agent/runs') {
          const body = await requestJson(request, Math.ceil(referenceByteLimit / 3) * 4 + 96 * 1024);
          const major = requestMajor(panelMajor, body.major, true);
          if (body.useExternal === true && !bundledPhotoshopMcpAvailable(major)) {
            throw new WorkbenchError(409, '内置增强工具适用于 Photoshop 2026（27.x）。');
          }
          const context = {scope:[owner, slot, major], fallbackScopes:legacyScopes(major), owner, major, token, profileFor,
            credentials:role => jobSettings.credentials(role)};
          return sendJson(response, 202, {run:await agentRuns.start(context, body)});
        }
        const item = /^\/api\/agent\/runs\/([a-f0-9-]+)(\/cancel)?$/.exec(path);
        if (item && method === (item[2] ? 'POST' : 'GET')) {
          const major = requestMajor(panelMajor, undefined, true);
          return sendJson(response, 200, {run:await agentRuns.get([owner, slot, major], item[1], Boolean(item[2]), legacyScopes(major))});
        }
      }
      if (panel && path === '/api/models' && method === 'POST') {
        const draft = await requestJson(request, 12 * 1024);
        requireLockedForm(account, draft.baseUrl);
        const startedAt = Date.now();
        if (managed && !draft.providerId && !draft.baseUrl) {
          const catalog = await platform.catalog(token);
          return sendJson(response, 200, { ...catalog, latencyMs: Math.max(1, Date.now() - startedAt) });
        }
        const credentials = await settings.catalogCredentials(profileUser, draft);
        const catalog = await listProviderModels(credentials);
        const latencyMs = Math.max(1, Date.now() - startedAt);
        if (credentials.providerId) {
          await settings.cacheProviderModels(account.username, credentials.providerId, catalog.baseUrl, catalog.models).catch(() => {});
        }
        return sendJson(response, 200, { ...catalog, latencyMs });
      }
      if (panel && path === '/api/account/panel' && (method === 'GET' || method === 'PUT')) {
        if (method === 'PUT') await panelAccounts.setFolder(owner, (await requestJson(request, 8192)).folder);
        return sendJson(response, 200, await panelAccounts.read(owner, account.username));
      }
      if (panel && path === '/api/account/feedback' && method === 'POST') {
        await panelAccounts.feedback(owner, (await requestJson(request, 12 * 1024)).text);
        return sendJson(response, 200, await panelAccounts.read(owner, account.username));
      }
      if (panel && path === '/api/account/prompts') {
        if (method === 'GET') return sendJson(response, 200, {
          ...await panelAccounts.prompts(owner), ...panelAccounts.builtinPrompts()
        });
        allowPost(method);
        const body = await requestJson(request, 40 * 1024);
        const value = body.title === undefined && body.group === undefined ? body.text : body;
        return sendJson(response, 200, await panelAccounts.addPrompt(owner, value));
      }
      if (panel && path === '/api/account/prompts/remove' && method === 'POST') {
        return sendJson(response, 200, await panelAccounts.removePrompt(owner, (await requestJson(request, 1024)).id));
      }
      if (panel && path === '/api/account/prompts/edit' && method === 'POST') {
        const body = await requestJson(request, 40 * 1024);
        return sendJson(response, 200, await panelAccounts.editPrompt(owner, body.id, body));
      }
      if (panel && path === '/api/account/prompts/preview' && method === 'POST') {
        const source = await requestJson(request, promptCsvLimit * 6 + 1024);
        return sendJson(response, 200, await panelAccounts.previewPromptImport(owner, source));
      }
      if (panel && path === '/api/account/prompts/import' && method === 'POST') {
        const body = await requestJson(request, promptCsvLimit * 6 + 1024);
        return sendJson(response, 200, await panelAccounts.importPromptTemplates(owner, body));
      }
      if (panel && path === '/api/account/prompts/export' && method === 'POST') {
        const { group } = await requestJson(request, 1024);
        return sendJson(response, 200, await panelAccounts.exportPromptCsv(owner, group));
      }
      if (panel && path === '/api/account/folder-picker' && method === 'POST') {
        const major = requestMajor(panelMajor, (await requestJson(request, 1024)).major, true);
        const { folder } = await photoshop.choosePhotoshopFolder({ major });
        return sendJson(response, 200, { folder });
      }
      if (panel && path === '/api/photoshop/prompt-editor' && method === 'POST') {
        const body = await requestJson(request, 32 * 1024);
        const major = requestMajor(panelMajor, body.major, true), text = body.text;
        if (typeof text !== 'string' || text.length > 6000) {
          throw new WorkbenchError(400, '请将提示词控制在 6000 字以内。');
        }
        const result = await photoshop.editPhotoshopPrompt({ major, text });
        return sendJson(response, 200, { text: result.text });
      }
      if (panel && path === '/api/photoshop/reference' && method === 'POST') {
        const body = await requestJson(request, 2048);
        return sendJson(response, 200, await capturePanelReference(photoshop, dataDirectory,
          { ...body, major: requestMajor(panelMajor, body.major, true) }));
      }
      if (panel && method === 'POST' && path === '/api/providers/save') {
        if (managed) throw new WorkbenchError(403, '此配置由平台提供。');
        const body = await requestJson(request, 256 * 1024);
        requireLockedForm(account, body.baseUrl);
        const next = await settings.saveProvider(account.username, body);
        const snapshot = await state(account, next, panelMajor);
        if (next.savedProviderId) snapshot.savedProviderId = next.savedProviderId;
        return sendJson(response, 200, snapshot);
      }
      if (panel && method === 'POST' && path === '/api/providers/delete') {
        if (managed) throw new WorkbenchError(403, '此配置由平台提供。');
        const { id } = await requestJson(request, 2048);
        const next = await settings.deleteProvider(account.username, id);
        return sendJson(response, 200, await state(account, next, panelMajor));
      }
      if (method === 'PUT' && path === '/api/settings') {
        if (managed) throw new WorkbenchError(403, '此配置由平台提供。自定义接口请切换到配置二。');
        const body = await requestJson(request, 32 * 1024);
        if (membershipNormal(account)) {
          if (!account.lockedBaseUrl) throw new WorkbenchError(503, '管理员尚未设置接口地址。', 'LOCKED_API_UNSET');
          if (body.selection && typeof body.selection === 'object') {
            const stored = await settings.get(profileUser);
            for (const role of ['image', 'vision']) {
              const side = body.selection[role];
              if (!side?.providerId) continue;
              const provider = (stored.providers || []).find((item) => item.id === side.providerId);
              if (!provider || !sameLockedBase(provider.baseUrl, account.lockedBaseUrl)) {
                throw new WorkbenchError(409, '所选服务商仍指向旧地址，请改用锁定地址并重新填写 Key。', 'MEMBERSHIP_CHANGED');
              }
            }
          }
          for (const role of ['image', 'vision']) {
            if (body[role]?.baseUrl) requireLockedForm(account, body[role].baseUrl);
          }
        }
        const next = await settings.update(profileUser, body);
        return sendJson(response, 200, await state(account, next, panelMajor));
      }
      if (method === 'POST' && path === '/api/photoshop/check') {
        const hasBody = Number(request.headers['content-length']) > 0 || Boolean(request.headers['transfer-encoding']);
        const body = hasBody ? await requestJson(request, 1024) : {};
        const major = requestMajor(panelMajor, body.major);
        const photoshopState = await photoshop.photoshopStatus({ major });
        photoshopStates.set(panel ? major : undefined, { username: account.username, status: photoshopState });
        return sendJson(response, 200, photoshopState);
      }
      if (panel && path === '/api/photoshop/quick-action' && method === 'GET') {
        return sendJson(response, 200, { actions: quickActions });
      }
      if (panel && path === '/api/photoshop/quick-action' && method === 'POST') {
        const body = await requestJson(request, 2048);
        const major = requestMajor(panelMajor, body.major, true);
        const outcome = await runQuickAction({
          photoshop, panelAccounts, owner, username: account.username, major, body
        });
        if (outcome.photoshop) {
          photoshopStates.set(major, { username: account.username, status: outcome.photoshop });
        }
        return sendJson(response, 200, outcome);
      }
      if (method === 'GET' && path === '/api/jobs') {
        return sendJson(response, 200, { jobs: (await jobs.list(owner)).map(jobForPanel) });
      }
      if (method === 'POST' && path === '/api/jobs') {
        const body = await requestJson(request, 33 * 1024 * 1024);
        if (managed && body.requestId === undefined) body.requestId = randomUUID();
        const profile = await profileFor(body.requestId);
        if (panel) {
          const touchesDocument = ['retouch', 'split', 'cutout'].includes(body.action) || ['document', 'layer'].includes(body.source) ||
            body.action === 'series' && body.options?.seriesLayout === 'document';
          body.hostMajor = requestMajor(panelMajor, body.hostMajor, touchesDocument);
        }
        if (panel && body.action === 'retouch' && (!Number.isInteger(body.expectedTarget?.documentId) || !Number.isInteger(body.expectedTarget?.layerId))) {
          throw new WorkbenchError(409, '请重新读取 Photoshop 中的文档和图层。');
        }
        const job = await jobs.enqueue(owner, body, profile, { panelWorkflows: Boolean(panel), standalonePrompt: Boolean(panel) });
        return sendJson(response, 202, { job: jobForPanel(job) });
      }
      const layerPreview = /^\/api\/jobs\/([a-f0-9-]+)\/layer\/(-1|\d{1,3})$/.exec(path);
      if (layerPreview && method === 'GET') {
        const layer = await jobs.getLayer(owner,layerPreview[1],Number(layerPreview[2]));
        response.writeHead(200,{'Content-Type':layer.mime,'Cache-Control':'private, no-store'});
        response.end(layer.bytes);
        return;
      }
      const item = /^\/api\/jobs\/([a-f0-9-]+)\/(apply|retry-layers|retry-page|open|place|save|recipe|storage|source|output\/(\d+))$/.exec(path);
      if (panel && item?.[2] === 'storage' && method === 'GET') {
        return sendJson(response, 200, {path:await jobs.storagePath(owner, item[1])});
      }
      if (item?.[2] === 'recipe' && method === 'GET') {
        return sendJson(response, 200, {recipe:await jobs.getRecipe(owner, item[1])});
      }
      if (item?.[2] === 'source' && method === 'GET') {
        const bytes = await jobs.getSourcePreview(owner, item[1]);
        response.writeHead(200, {'Content-Type':'image/png', 'Content-Length':bytes.length});
        response.end(bytes);
        return;
      }
      if (panel && item?.[2] === 'place' && method === 'POST') {
        const {major:chosenMajor,index,expectedTarget}=await requestJson(request,1536);
        const major=requestMajor(panelMajor,chosenMajor,true);
        const job=await jobs.get(owner,item[1]);
        if (!['generate','reference','series','batch'].includes(job.action)) throw new WorkbenchError(409,'该结果需要在原文档中应用。');
        if (!Number.isSafeInteger(index) || index<0 || !Number.isSafeInteger(expectedTarget?.historyId) ||
            !Number.isSafeInteger(expectedTarget?.pid) || !expectedTarget.processStart)
          throw new WorkbenchError(400,'请重新选择图片并读取目标文档。');
        const image=await jobs.getOutputFile(owner,item[1],index);
        try {
          const ps=await photoshop.photoshopStatus({major});
          const target=nativePhotoshop.panelActionTarget(ps.document,major,expectedTarget);
          const result=await photoshop.placeSavedOutput({major,target,imagePath:image.path,name:image.name});
          return sendJson(response,200,{documentId:result.documentId,layerId:result.layerId});
        } catch(error) {
          if (String(error.code || '').startsWith('photoshop_')) throw new WorkbenchError(409,error.message);
          throw error;
        }
      }
      if (panel && item?.[2] === 'open' && method === 'POST') {
        const body = await requestJson(request, 1024);
        const major = requestMajor(panelMajor, body.major, true), index = body.index;
        if (!Number.isSafeInteger(index) || index < 0) {
          throw new WorkbenchError(400, '请选择要在当前 Photoshop 中打开的结果图。');
        }
        const image = await jobs.getOutputFile(owner, item[1], index);
        try {
          await photoshop.applyPhotoshop({ snapshot: null, imagePath: image.path, name: image.name, major });
        } catch (error) {
          if (String(error.code || '').startsWith('photoshop_')) throw new WorkbenchError(409, error.message);
          throw error;
        }
        return sendJson(response, 200, { ok: true });
      }
      if (panel && item?.[2] === 'save' && method === 'POST') {
        const { index } = await requestJson(request, 1024);
        if (!Number.isSafeInteger(index) || index < 0) throw new WorkbenchError(400, '请选择要保存的图片。');
        const output = await jobs.getOutput(owner, item[1], index);
        return sendJson(response, 200, await panelAccounts.save(owner, item[1], index, output));
      }
      if (item?.[2] === 'retry-page' && method === 'POST') {
        const {index, requestId, acceptUncertain} = await requestJson(request,1024);
        const profile = await profileFor(requestId);
        const job = await jobs.retryPage(owner,item[1],profile,{index, requestId, acceptUncertain,
          accessOptions:{panelWorkflows:Boolean(panel)}});
        return sendJson(response,202,{job:jobForPanel(job)});
      }
      if (item?.[2] === 'retry-layers' && method === 'POST') {
        const body = await requestJson(request,1024);
        const profile = await profileFor(randomUUID());
        const job = await jobs.retryLayers(owner,item[1],profile,panel ? requestMajor(panelMajor,body.major,true) : undefined,body.index);
        return sendJson(response,202,{job:jobForPanel(job)});
      }
      if (item && item[2] === 'apply' && method === 'POST') {
        const profile = await settings.get(profileUser);
        const hasBody = Number(request.headers['content-length']) > 0 || Boolean(request.headers['transfer-encoding']);
        const body = hasBody ? await requestJson(request, 1024) : {};
        const major = requestMajor(panelMajor, body.major, Boolean(panel));
        const job = await jobs.apply(owner, item[1], profile,
          {localResultOnly: Boolean(panel), outputIndex: body.outputIndex, opacity:body.opacity, major,
            seriesDestination:body.seriesDestination});
        return sendJson(response, 200, { job: jobForPanel(job) });
      }
      if (item?.[3] && method === 'GET') {
        const output = await jobs.getOutput(owner, item[1], Number(item[3]));
        response.writeHead(200, { 'Content-Type': output.mime, 'Content-Length': output.bytes.length });
        response.end(output.bytes);
        return;
      }
      throw new WorkbenchError(404, '页面或操作不存在。');
    } catch (error) {
      reportError(response, String(error.code || '').startsWith('photoshop_') ? new WorkbenchError(409, error.message) : error);
    }
  });
}

function openBrowser(address) {
  if (process.platform !== 'win32') return;
  const path = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
  const child = spawn(path, ['url.dll,FileProtocolHandler', address], {
    windowsHide: true, detached: true, stdio: 'ignore'
  });
  child.on('error', () => {});
  child.unref();
}

async function launch() {
  const dataDirectory = resolve(process.env.PSWB_DATA_DIR || join(root, 'data'));
  await mkdir(dataDirectory, { recursive: true });
  const distribution = await readJson(join(root, 'distribution.json'), {});
  const accountUrl = (process.env.PSWB_ACCOUNT_URL || distribution.accountUrl || '').trim();
  const port = Number(process.env.PSWB_PORT || 43729);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的工作台端口。');
  const shouldOpen = process.argv.includes('--open');
  const server = createWorkbench({ dataDirectory, accountUrl });
  server.requestTimeout = 50000;
  server.on('error', async (error) => {
    if (error.code === 'EADDRINUSE' && shouldOpen) {
      const existing = 'http://127.0.0.1:' + port;
      try {
        const reply = await fetch(existing + '/health', { signal: AbortSignal.timeout(2000), redirect: 'error' });
        const health = await reply.json();
        const fingerprint = createHash('sha256').update(resolve(dataDirectory)).digest('hex').slice(0, 18);
        if (health.product === 'ps-image-workbench' && health.fingerprint === fingerprint) {
          openBrowser(existing);
          return;
        }
      } catch { /* Report the occupied port below. */ }
    }
    console.error('工作台无法监听端口 ' + port + '。');
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    const address = 'http://127.0.0.1:' + server.address().port;
    console.log(address);
    if (shouldOpen) openBrowser(address);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await launch();

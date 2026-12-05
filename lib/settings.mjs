import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readJson, writeJson, WorkbenchError } from './service-utils.mjs';
import { normalizeModelBase } from './model-catalog.mjs';
import { imageCapabilities } from './image-capabilities.mjs';

const defaults = {
  image: { baseUrl: 'https://api.x.ai/v1', model: 'grok-imagine-image-2.0', secret: '' },
  vision: { baseUrl: 'https://api.x.ai/v1', model: 'grok-4.7', secret: '' }
};

const supportedProtocols = new Set(['openai']);
const maxProviders = 64;
const maxCachedModels = 240;
const validKinds = new Set(['image', 'text', 'both', 'other', 'unknown']);

// Do not pass credentials in the command line or inherit a shell environment variable.
const dpapiCommand = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName System.Security',
  '$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser',
  "if ($inputData.action -eq 'protect') {",
  '  $bytes = [Text.Encoding]::UTF8.GetBytes([string]$inputData.value)',
  '  $output = [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope))',
  "} elseif ($inputData.action -eq 'unprotect') {",
  '  $encrypted = [Convert]::FromBase64String([string]$inputData.value)',
  '  $output = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($encrypted, $null, $scope))',
  "} else { throw 'Invalid action' }",
  '[Console]::Write($output)'
].join('\n');

export async function protectWindows(action, value) {
  if (process.platform !== 'win32') throw new WorkbenchError(503, '当前版本使用 Windows 凭据保护。');
  return new Promise((resolve, reject) => {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const proc = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', dpapiCommand], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
    });
    const failure = () => new WorkbenchError(500, 'Windows 凭据保护读取或写入失败。');
    let result = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (text) => { result += text; });
    proc.stdin.on('error', () => {});
    proc.on('error', () => reject(failure()));
    const timer = setTimeout(() => proc.kill(), 10000);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !result) return reject(failure());
      resolve(result);
    });
    proc.stdin.end(JSON.stringify({ action, value }));
  });
}

function roleReady(role) {
  return Boolean(role?.baseUrl && role?.model && role?.secret);
}

// Older installations stored the address exactly as entered. Keep an invalid old
// value editable while comparing valid addresses using the actual request base.
function storedBase(address) {
  if (!address) return '';
  try { return normalizeModelBase(address); } catch { return address; }
}

function inputKey(value, label) {
  if (typeof value !== 'string' || value.length > 4096 || /[\r\n\0]/.test(value) ||
      !/^[\x21-\x7e]*$/.test(value.trim())) {
    throw new WorkbenchError(400, label + ' Key 格式不正确，请检查粘贴内容中的空格和特殊字符。');
  }
  return value.trim();
}

function cleanModelId(value, label = '模型') {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length > 128 || /[\x00-\x1f]/.test(trimmed)) {
    throw new WorkbenchError(400, label + '名称过长或包含无效字符。');
  }
  return trimmed;
}

function modelPriority(kind) {
  if (kind === 'image' || kind === 'text' || kind === 'both') return 0;
  if (kind === 'unknown') return 1;
  return 2;
}

function sanitizeModelList(items, extraIds = []) {
  const map = new Map();
  const normalizedItems = [];
  if (Array.isArray(items)) {
    for (const raw of items) {
      const id = typeof raw === 'string' ? raw.trim() : typeof raw?.id === 'string' ? raw.id.trim() : '';
      if (!id || id.length > 128 || /[\x00-\x1f]/.test(id)) continue;
      const kind = typeof raw?.kind === 'string' && validKinds.has(raw.kind) ? raw.kind : 'unknown';
      const limits=imageCapabilities(raw?.limits);
      normalizedItems.push({id,kind,...(limits && {limits})});
    }
  }
  const knownModels = new Map();
  for (const entry of normalizedItems) {
    if (!knownModels.has(entry.id) || knownModels.get(entry.id).kind === 'unknown') {
      knownModels.set(entry.id, entry);
    }
  }
  // Always pin explicitly assigned or manually entered models first so large catalogs cannot evict them.
  for (const extra of extraIds) {
    if (typeof extra !== 'string') continue;
    const id = extra.trim();
    if (!id || id.length > 128 || /[\x00-\x1f]/.test(id) || map.has(id)) continue;
    map.set(id, knownModels.get(id) || {id,kind:'unknown'});
    if (map.size >= maxCachedModels) return [...map.values()];
  }
  normalizedItems.sort((a, b) => modelPriority(a.kind) - modelPriority(b.kind));
  for (const entry of normalizedItems) {
    if (!map.has(entry.id)) {
      map.set(entry.id, entry);
      if (map.size >= maxCachedModels) break;
    } else if (map.get(entry.id).kind === 'unknown' && entry.kind !== 'unknown') {
      map.set(entry.id, entry);
    }
  }
  return [...map.values()];
}

function hostLabel(address) {
  try { return new URL(storedBase(address)).host || '自定义服务商'; }
  catch { return '自定义服务商'; }
}

export function publicSettings(settings = {}) {
  const img = settings.image || {};
  const vis = settings.vision || {};
  const image = roleReady(img);
  const vision = roleReady(vis);
  const view = (item) => ({
    baseUrl: storedBase(item.baseUrl || ''),
    model: item.model || '',
    hasKey: Boolean(item.secret),
    ...(item.providerId ? { providerId: item.providerId } : {}),
    ...(item.providerName ? { providerName: item.providerName } : {})
  });
  const providers = Array.isArray(settings.providers)
    ? settings.providers.map((p) => ({
        id: p.id,
        name: p.name || hostLabel(p.baseUrl),
        protocol: p.protocol || 'openai',
        baseUrl: storedBase(p.baseUrl || ''),
        hasKey: Boolean(p.secret),
        models: sanitizeModelList(p.models)
      }))
    : [];
  const selection = {
    image: {
      providerId: settings.selection?.image?.providerId || img.providerId || '',
      model: settings.selection?.image?.model ?? img.model ?? ''
    },
    vision: {
      providerId: settings.selection?.vision?.providerId || vis.providerId || '',
      model: settings.selection?.vision?.model ?? vis.model ?? ''
    }
  };
  return {
    profileName: settings.profileName || '',
    image: view(img),
    vision: view(vis),
    providers,
    selection,
    access: { basic: image, advanced: image && vision }
  };
}

export function settingsStore(dataDirectory, authority, protector = protectWindows, { panel = false } = {}) {
  const pending = new Map();
  // An empty panel preset should only contact a provider chosen by its user.
  const initial = panel ? { image: { baseUrl: '', model: '', secret: '' }, vision: defaults.vision } : defaults;
  const profileDir = (username) => join(
    dataDirectory, 'profiles', createHash('sha256').update(authority + '\0' + username).digest('hex')
  );
  const settingsPath = (username) => join(profileDir(username), 'settings.json');
  const providersPath = (username) => join(profileDir(username), 'providers.json');
  const isPreset2 = (username) => typeof username === 'string' && username.endsWith('\0preset2');

  function enqueue(username, work) {
    const key = username || '';
    const task = (pending.get(key) ?? Promise.resolve()).then(work);
    const settled = task.catch(() => {}).finally(() => {
      if (pending.get(key) === settled) pending.delete(key);
    });
    pending.set(key, settled);
    return task;
  }

  function resolveProvidersDoc(doc) {
    const list = Array.isArray(doc?.providers) ? doc.providers : [];
    const selImg = doc?.selection?.image || { providerId: '', model: '' };
    const selVis = doc?.selection?.vision || { providerId: '', model: '' };
    const imgProv = list.find((p) => p.id === selImg.providerId) || null;
    const visProv = list.find((p) => p.id === selVis.providerId) || null;
    const image = {
      baseUrl: imgProv ? storedBase(imgProv.baseUrl) : '',
      model: imgProv ? (selImg.model || '') : '',
      secret: imgProv ? (imgProv.secret || '') : '',
      providerId: imgProv ? imgProv.id : '',
      providerName: imgProv ? imgProv.name : ''
    };
    const vision = {
      baseUrl: visProv ? storedBase(visProv.baseUrl) : '',
      model: visProv ? (selVis.model || '') : '',
      secret: visProv ? (visProv.secret || '') : '',
      providerId: visProv ? visProv.id : '',
      providerName: visProv ? visProv.name : ''
    };
    return {
      profileName: imgProv?.name || visProv?.name || '',
      image,
      vision,
      providers: list,
      selection: {
        image: { providerId: image.providerId, model: image.model },
        vision: { providerId: vision.providerId, model: vision.model }
      }
    };
  }

  function hasLegacyRole(role, isImage) {
    if (!role || typeof role !== 'object') return false;
    if (role.secret) return true;
    if (!panel && isImage && role.baseUrl === defaults.image.baseUrl && role.model === defaults.image.model) return false;
    return Boolean(role.baseUrl || role.model);
  }

  function buildLegacyProviders(slot1, slot2) {
    const providers = [];
    const mapped = { 1: { image: '', vision: '' }, 2: { image: '', vision: '' } };
    for (const [num, slot, fallbackLabel] of [[1, slot1, '配置一'], [2, slot2, '配置二']]) {
      if (!slot || typeof slot !== 'object') continue;
      const alias = typeof slot.profileName === 'string' ? slot.profileName.trim() : '';
      const img = slot.image || {};
      const vis = slot.vision || {};
      const imgHas = hasLegacyRole(img, true) && Boolean(img.baseUrl);
      const visHas = hasLegacyRole(vis, false) && Boolean(vis.baseUrl);
      const imgBase = storedBase(img.baseUrl || '');
      const visBase = storedBase(vis.baseUrl || '');
      const sameKeyState = (Boolean(img.secret) && Boolean(vis.secret) && img.secret === vis.secret) ||
        (!img.secret && !vis.secret);
      // Never merge a cleared-key role into a keyed role: sharing a key across roles must be explicit.
      if (imgHas && visHas && imgBase === visBase && sameKeyState) {
        const id = 'legacy-' + num;
        providers.push({
          id,
          name: alias || hostLabel(imgBase) || fallbackLabel,
          protocol: 'openai',
          baseUrl: imgBase,
          secret: img.secret || '',
          models: sanitizeModelList([
            img.model ? { id: img.model, kind: 'image' } : null,
            vis.model ? { id: vis.model, kind: 'text' } : null
          ].filter(Boolean))
        });
        mapped[num].image = id;
        mapped[num].vision = id;
        continue;
      }
      if (imgHas) {
        const id = 'legacy-' + num + '-image';
        providers.push({
          id,
          name: alias ? (visHas ? alias + ' · 生图' : alias) : (visHas ? fallbackLabel + ' · 生图' : (hostLabel(imgBase) || fallbackLabel)),
          protocol: 'openai',
          baseUrl: imgBase,
          secret: img.secret || '',
          models: sanitizeModelList(img.model ? [{ id: img.model, kind: 'image' }] : [])
        });
        mapped[num].image = id;
      }
      if (visHas) {
        const id = 'legacy-' + num + '-vision';
        providers.push({
          id,
          name: alias ? (imgHas ? alias + ' · 文本' : alias) : (imgHas ? fallbackLabel + ' · 文本' : (hostLabel(visBase) || fallbackLabel)),
          protocol: 'openai',
          baseUrl: visBase,
          secret: vis.secret || '',
          models: sanitizeModelList(vis.model ? [{ id: vis.model, kind: 'text' }] : [])
        });
        mapped[num].vision = id;
      }
    }
    const base1 = slot1 || structuredClone(initial);
    const pickImgSlot = !roleReady(base1.image) && !base1.image?.baseUrl && roleReady(slot2?.image) ? 2 : 1;
    const pickVisSlot = !roleReady(base1.vision) && !base1.vision?.baseUrl && roleReady(slot2?.vision) ? 2 : 1;
    const activeImg = (pickImgSlot === 2 ? slot2.image : base1.image) || initial.image;
    const activeVis = (pickVisSlot === 2 ? slot2.vision : base1.vision) || initial.vision;
    const selection = {
      image: { providerId: mapped[pickImgSlot].image, model: activeImg.model || '' },
      vision: { providerId: mapped[pickVisSlot].vision, model: activeVis.model || '' }
    };
    return {
      profileName: base1.profileName || (pickImgSlot === 2 ? slot2?.profileName || '' : ''),
      image: { ...activeImg, ...(selection.image.providerId ? { providerId: selection.image.providerId } : {}) },
      vision: { ...activeVis, ...(selection.vision.providerId ? { providerId: selection.vision.providerId } : {}) },
      providers,
      selection
    };
  }

  async function get(user) {
    if (!user) {
      const empty = structuredClone(initial);
      return { ...empty, providers: [], selection: { image: { providerId: '', model: '' }, vision: { providerId: '', model: '' } } };
    }
    if (isPreset2(user)) {
      const slotOnly = await readJson(settingsPath(user), structuredClone(initial));
      return { ...slotOnly, providers: [], selection: { image: { providerId: '', model: '' }, vision: { providerId: '', model: '' } } };
    }
    const v2 = await readJson(providersPath(user), null);
    if (v2 && Array.isArray(v2.providers)) return resolveProvidersDoc(v2);
    const [slot1, slot2] = await Promise.all([
      readJson(settingsPath(user), null),
      panel ? readJson(settingsPath(user + '\0preset2'), null) : Promise.resolve(null)
    ]);
    if (!slot1 && !slot2) {
      const empty = structuredClone(initial);
      return { ...empty, providers: [], selection: { image: { providerId: '', model: '' }, vision: { providerId: '', model: '' } } };
    }
    return buildLegacyProviders(slot1, slot2);
  }

  async function loadOrMigrateDoc(username) {
    const existing = await readJson(providersPath(username), null);
    if (existing && Array.isArray(existing.providers)) {
      return {
        version: 2,
        providers: existing.providers.map((p) => ({ ...p, models: sanitizeModelList(p.models) })),
        selection: {
          image: { providerId: existing.selection?.image?.providerId || '', model: existing.selection?.image?.model || '' },
          vision: { providerId: existing.selection?.vision?.providerId || '', model: existing.selection?.vision?.model || '' }
        }
      };
    }
    const [slot1, slot2] = await Promise.all([
      readJson(settingsPath(username), null),
      panel ? readJson(settingsPath(username + '\0preset2'), null) : Promise.resolve(null)
    ]);
    const derived = buildLegacyProviders(slot1, slot2);
    return {
      version: 2,
      providers: derived.providers.map((p) => ({ ...p, models: sanitizeModelList(p.models) })),
      selection: {
        image: { providerId: derived.selection.image.providerId, model: derived.selection.image.model },
        vision: { providerId: derived.selection.vision.providerId, model: derived.selection.vision.model }
      }
    };
  }

  async function persistProvidersDoc(username, doc) {
    await writeJson(providersPath(username), doc);
    const resolved = resolveProvidersDoc(doc);
    await writeJson(settingsPath(username), {
      profileName: resolved.profileName,
      image: { baseUrl: resolved.image.baseUrl, model: resolved.image.model, secret: resolved.image.secret },
      vision: { baseUrl: resolved.vision.baseUrl, model: resolved.vision.model, secret: resolved.vision.secret }
    });
    return resolved;
  }

  async function updateRole(input, before, label) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return before;
    const model = typeof input.model === 'string' ? input.model.trim() : before.model;
    const address = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : before.baseUrl;
    if (model.length > 128 || /[\r\n\0]/.test(model) || address.length > 1024) {
      throw new WorkbenchError(400, label + '配置太长或格式错误。');
    }
    const baseUrl = address ? normalizeModelBase(address) : '';
    let secret = before.secret;
    if (secret && baseUrl !== storedBase(before.baseUrl) && !('key' in input)) {
      throw new WorkbenchError(400, '接口地址已更换，请重新填写' + label + ' Key 或清除旧 Key。');
    }
    if ('key' in input) {
      const value = inputKey(input.key, label);
      secret = value ? await protector('protect', value) : '';
    }
    if (secret && (!model || !baseUrl)) {
      throw new WorkbenchError(400, '保存' + label + ' Key 时，请同时填写接口地址和模型名。');
    }
    return { baseUrl, model, secret };
  }

  function validateSelectionSide(side, providers, label) {
    if (!side || typeof side !== 'object' || Array.isArray(side)) return null;
    const providerId = typeof side.providerId === 'string' ? side.providerId.trim() : '';
    const model = cleanModelId(side.model ?? '', label + '模型');
    if (!providerId) return { providerId: '', model: '' };
    const found = providers.find((p) => p.id === providerId);
    if (!found) throw new WorkbenchError(400, '所选的' + label + '服务商不存在。');
    if (model) found.models = sanitizeModelList(found.models, [model]);
    return { providerId: found.id, model };
  }

  return {
    get,
    async catalogCredentials(username, draft = {}) {
      if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
        throw new WorkbenchError(400, '模型目录查询参数无效。');
      }
      // Provider-based or standalone connection test / model catalog lookup
      if ('providerId' in draft || !('role' in draft)) {
        const providerId = typeof draft.providerId === 'string' ? draft.providerId.trim() : '';
        const state = await get(username);
        const saved = providerId ? state.providers.find((p) => p.id === providerId) : null;
        if (providerId && !saved) throw new WorkbenchError(404, '未找到对应的服务商配置。');
        const address = draft.baseUrl === undefined ? saved?.baseUrl : draft.baseUrl;
        if (typeof address !== 'string' || !address.trim() || address.length > 1024) {
          throw new WorkbenchError(400, '请填写有效的 API 地址。');
        }
        const baseUrl = normalizeModelBase(address);
        if (draft.key !== undefined && String(draft.key).trim() !== '') {
          const key = inputKey(draft.key, 'API');
          return { baseUrl, key, ...(saved && baseUrl === storedBase(saved.baseUrl) ? { providerId: saved.id } : {}) };
        }
        if (!saved || !saved.secret) throw new WorkbenchError(400, '请先填写此服务商的 API Key。');
        if (baseUrl !== storedBase(saved.baseUrl)) {
          throw new WorkbenchError(400, '接口地址已更换，请为新地址重新填写 API Key。');
        }
        return { baseUrl, key: await protector('unprotect', saved.secret), providerId: saved.id };
      }
      // Legacy role-based catalog lookup
      if (draft.role !== 'image' && draft.role !== 'vision') throw new WorkbenchError(400, '请选择生图或文本模型目录。');
      const label = draft.role === 'image' ? '生图' : '文本';
      const saved = (await get(username))[draft.role];
      const address = draft.baseUrl === undefined ? saved.baseUrl : draft.baseUrl;
      if (typeof address !== 'string' || !address.trim() || address.length > 1024) throw new WorkbenchError(400, '请填写有效的' + label + ' API 地址。');
      const baseUrl = normalizeModelBase(address);
      if (draft.key !== undefined) {
        const key = inputKey(draft.key, label);
        if (key) return { baseUrl, key };
      }
      if (!saved.secret) throw new WorkbenchError(400, '请先填写' + label + ' API Key，再获取模型。');
      if (baseUrl !== storedBase(saved.baseUrl)) throw new WorkbenchError(400, '接口地址已更换，请为新地址填写' + label + ' Key。');
      return { baseUrl, key: await protector('unprotect', saved.secret) };
    },
    saveProvider(username, input = {}) {
      if (!username || isPreset2(username)) throw new WorkbenchError(400, '账号状态无效。');
      return enqueue(username, async () => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          throw new WorkbenchError(400, '服务商参数格式无效。');
        }
        const doc = await loadOrMigrateDoc(username);
        const rawId = typeof input.id === 'string' ? input.id.trim() : '';
        let target = rawId ? doc.providers.find((p) => p.id === rawId) : null;
        if (rawId && !target) throw new WorkbenchError(404, '未找到要编辑的服务商，请刷新后重试。');
        if (!target && doc.providers.length >= maxProviders) {
          throw new WorkbenchError(400, '最多可保存 ' + maxProviders + ' 个服务商。');
        }
        const protocol = input.protocol === undefined ? (target?.protocol || 'openai') : String(input.protocol).trim();
        if (!supportedProtocols.has(protocol)) {
          throw new WorkbenchError(400, '当前版本仅支持 OpenAI 兼容协议。');
        }
        const rawAddress = input.baseUrl === undefined ? target?.baseUrl : input.baseUrl;
        if (typeof rawAddress !== 'string' || !rawAddress.trim() || rawAddress.length > 1024) {
          throw new WorkbenchError(400, '请填写有效的 API 地址。');
        }
        const baseUrl = normalizeModelBase(rawAddress);
        const rawName = input.name === undefined ? (target?.name || '') : input.name;
        if (typeof rawName !== 'string' || rawName.trim().length > 64 || /[\r\n\0]/.test(rawName)) {
          throw new WorkbenchError(400, '服务商名称最多 64 字，且不能包含换行符。');
        }
        const name = rawName.trim() || hostLabel(baseUrl);
        let secret = target ? target.secret : '';
        const addressChanged = Boolean(target && baseUrl !== storedBase(target.baseUrl));
        if (input.clearKey === true) {
          secret = '';
        } else if ('key' in input && String(input.key).trim() !== '') {
          const clean = inputKey(String(input.key), name);
          secret = await protector('protect', clean);
        } else if ('key' in input && String(input.key) === '' && !target) {
          secret = '';
        } else if (addressChanged && secret) {
          throw new WorkbenchError(400, '接口地址已更换，请重新填写 API Key 或勾选清除旧 Key。');
        }
        const extraModels = [];
        if (typeof input.assignImageModel === 'string' && input.assignImageModel.trim()) {
          extraModels.push(cleanModelId(input.assignImageModel, '生图模型'));
        }
        if (typeof input.assignVisionModel === 'string' && input.assignVisionModel.trim()) {
          extraModels.push(cleanModelId(input.assignVisionModel, '文本模型'));
        }
        const models = input.models !== undefined
          ? sanitizeModelList(input.models, extraModels)
          : sanitizeModelList(addressChanged ? [] : target?.models, extraModels);
        if (target) {
          target.name = name;
          target.protocol = protocol;
          target.baseUrl = baseUrl;
          target.secret = secret;
          target.models = models;
        } else {
          target = { id: 'prov_' + randomUUID().replace(/-/g, '').slice(0, 16), name, protocol, baseUrl, secret, models };
          doc.providers.push(target);
        }
        if (input.assignImageModel !== undefined) {
          const m = cleanModelId(input.assignImageModel, '生图模型');
          doc.selection.image = m ? { providerId: target.id, model: m } : { providerId: '', model: '' };
        }
        if (input.assignVisionModel !== undefined) {
          const m = cleanModelId(input.assignVisionModel, '文本模型');
          doc.selection.vision = m ? { providerId: target.id, model: m } : { providerId: '', model: '' };
        }
        const resolved = await persistProvidersDoc(username, doc);
        return { ...resolved, savedProviderId: target.id };
      });
    },
    deleteProvider(username, providerId) {
      if (!username || isPreset2(username)) throw new WorkbenchError(400, '账号状态无效。');
      return enqueue(username, async () => {
        const id = typeof providerId === 'string' ? providerId.trim() : '';
        if (!id) throw new WorkbenchError(400, '请指定要删除的服务商。');
        const doc = await loadOrMigrateDoc(username);
        const beforeCount = doc.providers.length;
        doc.providers = doc.providers.filter((p) => p.id !== id);
        if (doc.providers.length === beforeCount) throw new WorkbenchError(404, '未找到要删除的服务商。');
        if (doc.selection.image.providerId === id) doc.selection.image = { providerId: '', model: '' };
        if (doc.selection.vision.providerId === id) doc.selection.vision = { providerId: '', model: '' };
        return persistProvidersDoc(username, doc);
      });
    },
    cacheProviderModels(username, providerId, baseUrl, models) {
      if (!username || isPreset2(username) || !providerId) return Promise.resolve();
      return enqueue(username, async () => {
        const doc = await loadOrMigrateDoc(username);
        const found = doc.providers.find((p) => p.id === providerId);
        if (!found || storedBase(found.baseUrl) !== storedBase(baseUrl)) return;
        const pinned = [
          doc.selection?.image?.providerId === providerId ? doc.selection.image.model : '',
          doc.selection?.vision?.providerId === providerId ? doc.selection.vision.model : ''
        ].filter(Boolean);
        found.models = sanitizeModelList(models, pinned);
        await writeJson(providersPath(username), doc);
      });
    },
    update(username, body = {}) {
      return enqueue(username, async () => {
        if (body && typeof body === 'object' && 'selection' in body && !isPreset2(username)) {
          const doc = await loadOrMigrateDoc(username);
          const sel = body.selection;
          if (!sel || typeof sel !== 'object' || Array.isArray(sel)) {
            throw new WorkbenchError(400, '模型选择格式无效。');
          }
          const nextImage = 'image' in sel ? validateSelectionSide(sel.image, doc.providers, '生图') : null;
          const nextVision = 'vision' in sel ? validateSelectionSide(sel.vision, doc.providers, '文本') : null;
          if (nextImage) doc.selection.image = nextImage;
          if (nextVision) doc.selection.vision = nextVision;
          return persistProvidersDoc(username, doc);
        }
        // Legacy role-based settings update
        const before = await readJson(settingsPath(username), structuredClone(initial));
        const image = await updateRole(body.image, before.image, '生图');
        const vision = await updateRole(body.vision, before.vision, '视觉模型');
        const profileName = body.profileName === undefined ? before.profileName || '' : body.profileName;
        if (typeof profileName !== 'string' || profileName.length > 64) throw new WorkbenchError(400, '配置名称最多 64 字。');
        const next = { image, vision, profileName: profileName.trim() };
        await writeJson(settingsPath(username), next);
        // If v2 providers.json already exists on the primary account, keep it aligned too
        if (!isPreset2(username)) {
          const existingV2 = await readJson(providersPath(username), null);
          if (existingV2 && Array.isArray(existingV2.providers)) {
            for (const [roleKey, roleVal, roleKind, roleLabel] of [
              ['image', image, 'image', '生图服务商'],
              ['vision', vision, 'text', '文本服务商']
            ]) {
              if (!roleVal.baseUrl) {
                existingV2.selection[roleKey] = { providerId: '', model: '' };
                continue;
              }
              let prov = existingV2.providers.find((p) => p.id === existingV2.selection?.[roleKey]?.providerId && storedBase(p.baseUrl) === roleVal.baseUrl) ||
                existingV2.providers.find((p) => storedBase(p.baseUrl) === roleVal.baseUrl);
              if (prov) {
                if ('key' in (body[roleKey] || {})) prov.secret = roleVal.secret;
                if (roleVal.model) prov.models = sanitizeModelList(prov.models, [roleVal.model]);
              } else {
                prov = {
                  id: 'prov_' + randomUUID().replace(/-/g, '').slice(0, 16),
                  name: next.profileName || hostLabel(roleVal.baseUrl) || roleLabel,
                  protocol: 'openai',
                  baseUrl: roleVal.baseUrl,
                  secret: roleVal.secret,
                  models: sanitizeModelList(roleVal.model ? [{ id: roleVal.model, kind: roleKind }] : [])
                };
                existingV2.providers.push(prov);
              }
              existingV2.selection[roleKey] = { providerId: prov.id, model: roleVal.model };
            }
            await writeJson(providersPath(username), existingV2);
            return resolveProvidersDoc(existingV2);
          }
        }
        return get(username);
      });
    },
    async credentials(role) {
      if (!roleReady(role)) throw new WorkbenchError(403, '请先完成模型配置。');
      const { baseUrl, model, secret } = role;
      return { baseUrl, model, key: await protector('unprotect', secret) };
    }
  };
}

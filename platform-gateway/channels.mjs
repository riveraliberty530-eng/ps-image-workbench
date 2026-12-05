import { normalizeModelBase } from '../lib/model-catalog.mjs';
import { validateMapped } from './mapped-provider.mjs';

const endpoints = {
  image: ['images/generations', 'images/edits'],
  vision: ['chat/completions']
};
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validModel = value => typeof value === 'string' && value.length > 0 && value.length <= 128 &&
  value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);

export function legacyChannels(providers) {
  if (!isRecord(providers.primary)) throw Error('请配置 channels 数组或旧版 primary 渠道。');
  const rows = [{ name: 'wd', ...providers.primary }];
  if (providers.alternate) {
    const fallback = { name: 'alternate' };
    for (const role of Object.keys(endpoints)) {
      if (providers.alternate[role]) {
        fallback[role] = { ...providers.alternate[role], alias: providers.primary[role]?.model };
      }
    }
    if (fallback.image || fallback.vision) rows.push(fallback);
  }
  return rows;
}

function requestedOperations(role, config, supported) {
  const requested = config.operations ?? supported;
  if (!Array.isArray(requested) || !requested.length || requested.length !== new Set(requested).size ||
      requested.some(route => !endpoints[role].includes(route) || !supported.includes(route))) {
    throw Error('渠道模型的 operations 与其角色或协议配置不一致。');
  }
  return requested;
}

// Channel order controls quota failover within one public model and operation.
export function normalizeChannels(providers, { adapters = new Map() } = {}) {
  if (!isRecord(providers)) throw Error('网关渠道配置须为 JSON 对象。');
  if ('channels' in providers && ('primary' in providers || 'alternate' in providers)) {
    throw Error('请只使用一种渠道配置格式。');
  }
  const channels = 'channels' in providers ? providers.channels : legacyChannels(providers);
  if (!Array.isArray(channels) || !channels.length) throw Error('channels 至少需要一个渠道。');
  const names = new Set(), models = new Map();
  for (const channel of channels) {
    if (!isRecord(channel) || typeof channel.name !== 'string' ||
        !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(channel.name) ||
        channel.name.trim() !== channel.name || names.has(channel.name)) {
      throw Error('每个渠道需要唯一名称。');
    }
    names.add(channel.name);
    let configured = false;
    for (const role of Object.keys(endpoints)) {
      if (channel[role] == null) continue;
      const entries = Array.isArray(channel[role]) ? channel[role] : [channel[role]];
      for (const entry of entries) {
        if (!isRecord(entry) || !validModel(entry.model) || !validModel(entry.alias ?? entry.model)) {
          throw Error('渠道模型及公开别名需要有效的模型 ID。');
        }
        const alias = entry.alias ?? entry.model;
        const config = { ...entry, protocol: entry.protocol ?? 'openai' };
        let supported = endpoints[role];
        if (config.protocol === 'openai') {
          if (typeof config.key !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(config.key.trim())) {
            throw Error('OpenAI 兼容渠道需要有效的 API Key。');
          }
          config.baseUrl = normalizeModelBase(config.baseUrl);
        } else if (config.protocol === 'http-json') {
          supported = validateMapped(config, role);
        } else if (config.protocol === 'adapter') {
          if (typeof config.adapter !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(config.adapter) ||
              typeof adapters.get(config.adapter) !== 'function') throw Error('渠道指定的服务器适配器尚未安装。');
        } else throw Error('未识别的上游协议。');

        let model = models.get(alias);
        if (!model) {
          model = { role, routes: new Map() };
          models.set(alias, model);
        }
        if (model.role !== role) throw Error('同一公开模型别名不能同时声明为生图和文本。');
        for (const route of requestedOperations(role, config, supported)) {
          const candidates = model.routes.get(route) ?? [];
          if (candidates.some(candidate => candidate.name === channel.name)) {
            throw Error('同一渠道重复配置了同一公开模型的操作。');
          }
          candidates.push({ name: channel.name, config });
          model.routes.set(route, candidates);
        }
        configured = true;
      }
    }
    if (!configured) throw Error('渠道至少需要配置一个 image 或 vision 模型。');
  }
  return {
    catalog: Array.from(models, ([id, model]) => ({
      id, type: model.role === 'image' ? 'image' : 'text',
      endpoints: [...model.routes.keys()].map(route => '/' + route)
    })),
    resolve: (model, route) => models.get(model)?.routes.get(route) ?? []
  };
}

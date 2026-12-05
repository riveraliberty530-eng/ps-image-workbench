import { setTimeout as sleep } from 'node:timers/promises';
import { apiBase } from '../lib/service-utils.mjs';
import { decodeImage, downloadImage, errorDetail, providerError, readBody, validatedImage } from '../lib/providers.mjs';

const MAX_IMAGE_JSON = 32 * 1024 * 1024 + 128 * 1024;
const MAX_TEXT_JSON = 1024 * 1024;
const variables = new Set([
  'model', 'prompt', 'size', 'width', 'height', 'transparent', 'system', 'json',
  'referenceDataUrl', 'referenceBase64', 'referenceMime', 'referenceDataUrls', 'referenceBase64s',
  'maskDataUrl', 'maskBase64'
]);
const placeholder = /^\{\{([A-Za-z][A-Za-z0-9]*)\}\}$/;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function invalid(field) {
  throw new Error('HTTP JSON 渠道配置无效，请检查 ' + field + '。');
}

function endpoint(base, path, model, id) {
  if (typeof path !== 'string' || !path.trim() || path !== path.trim() || /[\\#\r\n]/.test(path) ||
      /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path)) invalid('path');
  const expanded = path.replace(/\{([^{}]+)\}/g, (_match, name) => {
    const value = name === 'id' ? id : name === 'model' ? model : undefined;
    if (!['string','number'].includes(typeof value) || !String(value).length ||
        value === '.' || value === '..') invalid('path 参数');
    return encodeURIComponent(value);
  });
  if (/[{}]/.test(expanded)) invalid('path');
  const result = new URL(expanded, base);
  if (result.origin !== base.origin || result.username || result.password) invalid('path');
  return result;
}

// Paths use dot-separated keys and zero-based array indexes. Object.hasOwn keeps
// inherited properties out of a response mapping.
function selector(path, obj) {
  if (typeof path !== 'string' || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(path)) invalid('响应字段路径');
  for (const key of path.split('.')) {
    if (obj == null || !Object.hasOwn(obj, key)) return undefined;
    obj = obj[key];
  }
  return obj;
}

function template(value, lookup) {
  if (Array.isArray(value)) return value.map(item => template(item, lookup)).filter(item => item !== undefined);
  if (record(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, template(item, lookup)]));
  if (typeof value !== 'string') return value;
  const token = placeholder.exec(value);
  if (!token) {
    if (value.includes('{{') || value.includes('}}')) invalid('请求模板占位符');
    return value;
  }
  if (!variables.has(token[1])) invalid('请求模板占位符');
  return lookup(token[1]);
}

function upstreamHeaders(config, transportHeaders) {
  if (config.headers !== undefined && (!record(config.headers) ||
      Object.values(config.headers).some(value => typeof value !== 'string'))) invalid('headers');
  const headers = new Headers(config.headers);
  if (config.auth !== false) {
    const auth = config.auth ?? {};
    if (!record(auth) || typeof config.key !== 'string' || !config.key ||
        (auth.header !== undefined && typeof auth.header !== 'string') ||
        (auth.prefix !== undefined && typeof auth.prefix !== 'string')) invalid('auth');
    headers.set(auth.header ?? 'Authorization', (auth.prefix ?? 'Bearer ') + config.key);
  }
  for (const [name, value] of Object.entries(transportHeaders || {})) headers.set(name, value);
  if (['host','content-length','transfer-encoding','connection'].some(key => headers.has(key))) invalid('HTTP 请求头');
  return headers;
}

export function validateMapped(config, role) {
  const base = new URL(apiBase(config.baseUrl, '上游') + '/');
  if (typeof config.model !== 'string' || !config.model.trim()) invalid('model');
  try { upstreamHeaders(config); } catch { invalid('鉴权或静态请求头'); }
  if (!record(config.mappings) || !Object.keys(config.mappings).length) invalid('mappings');
  const routes = Object.keys(config.mappings);
  const validRoutes = role === 'vision' ? ['chat/completions'] : ['images/generations','images/edits'];
  for (const route of routes) {
    const op = config.mappings[route];
    if (!validRoutes.includes(route) || !record(op) || !record(op.body) || !record(op.result)) invalid('mappings');
    endpoint(base, op.path, config.model);
    const used = new Set();
    template(op.body, name => used.add(name));
    if (!used.has('prompt')) invalid('body 缺少 {{prompt}}');
    if (route === 'images/edits' && ![...used].some(name => ['referenceDataUrl','referenceBase64','referenceDataUrls','referenceBase64s'].includes(name))) invalid('编辑请求缺少参考图');
    const fields = Object.keys(op.result);
    const kinds = role === 'vision' ? ['text'] : ['base64','url','binary'];
    if (fields.length !== 1 || !kinds.includes(fields[0])) invalid('result');
    if (fields[0] === 'binary') {
      if (op.result.binary !== true || op.poll) invalid('result.binary');
    } else selector(op.result[fields[0]]);
    if (!op.poll) continue;
    const poll = op.poll;
    if (!record(poll) || typeof poll.path !== 'string' || !poll.path.includes('{id}')) invalid('poll.path');
    endpoint(base, poll.path, config.model, 'job-id');
    selector(poll.id);
    selector(poll.status);
    for (const values of [poll.done, poll.failed]) {
      if (!Array.isArray(values) || !values.length || values.some(v => !['number','string'].includes(typeof v))) invalid('poll.done / poll.failed');
    }
    if (poll.done.some(value => poll.failed.includes(value))) invalid('poll.done / poll.failed');
    if (poll.intervalMs !== undefined && (!Number.isInteger(poll.intervalMs) || poll.intervalMs < 100 || poll.intervalMs > 60000)) invalid('poll.intervalMs');
  }
  return routes;
}

export function mappedInputIssue(config, route, params) {
  const mapping = config.mappings[route];
  if (!mapping) return '当前渠道未配置所选操作。';
  const refs = params.references || (params.reference ? [params.reference] : []);
  const used = new Set();
  template(mapping.body, name => used.add(name));
  const sendsAll = used.has('referenceBase64s') || used.has('referenceDataUrls');
  if (refs.length && !sendsAll && (refs.length > 1 || (!used.has('referenceBase64') && !used.has('referenceDataUrl')))) {
    return '当前模型未配置所需的参考图字段，请减少参考图或切换模型。';
  }
  if (params.mask && !used.has('maskBase64') && !used.has('maskDataUrl')) return '当前模型未配置选区蒙版字段，请选择支持蒙版的模型。';
  return null;
}

function requestBody(mapping, config, params) {
  const refs = params.references || (params.reference ? [params.reference] : []);
  const src = refs[0];
  const mask = params.mask;
  const encode = item => item.bytes.toString('base64');
  const asUrl = item => 'data:' + item.mime + ';base64,' + encode(item);
  const dimensions = /^(\d+)x(\d+)$/.exec(params.size || '');
  const body = template(mapping.body, name => {
    switch (name) {
      case 'model': return config.model;
      case 'width': return dimensions ? Number(dimensions[1]) : undefined;
      case 'height': return dimensions ? Number(dimensions[2]) : undefined;
      case 'referenceBase64s': return refs.map(encode);
      case 'referenceDataUrls': return refs.map(asUrl);
      case 'referenceBase64': return src ? encode(src) : undefined;
      case 'referenceDataUrl': return src ? asUrl(src) : undefined;
      case 'referenceMime': return src?.mime;
      case 'maskBase64': return mask ? mask.toString('base64') : undefined;
      case 'maskDataUrl': return mask ? asUrl({bytes:mask, mime:'image/png'}) : undefined;
      default: return params[name];
    }
  });
  return JSON.stringify(body);
}

async function payload(response, limit) {
  const bytes = await readBody(response, limit, 'HTTP JSON 上游');
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('上游返回的数据无法解析为 JSON。'); }
}

export async function requestMapped(config, role, params, {timeoutMs, route}) {
  validateMapped(config, role);
  const mapping = config.mappings[route];
  if (!mapping) invalid('请求操作');
  const issue = mappedInputIssue(config, route, params);
  if (issue) throw Object.assign(new Error(issue), {unsupportedInput:true});
  const base = new URL(apiBase(config.baseUrl, '上游') + '/');
  const url = endpoint(base, mapping.path, config.model);
  const body = requestBody(mapping, config, params);
  const signal = AbortSignal.timeout(timeoutMs ?? (role === 'image' ? 505000 : 135000));
  const transport = config.transport;
  const headers = upstreamHeaders(config, transport?.headers?.());
  headers.set('Content-Type', 'application/json');
  const limit = role === 'image' ? MAX_IMAGE_JSON : MAX_TEXT_JSON;
  transport?.dispatch?.();
  let response;
  try {
    response = await fetch(url, {method:'POST', headers, body, signal, redirect:'error'});
  } catch {
    throw Object.assign(new Error('提交上游请求时连接中断，请核对任务状态。'), { uncertain:true });
  }
  transport?.response?.(response.status, response.headers);
  if (!response.ok) throw providerError('上游', response.status, await errorDetail(response));
  try {
    if (mapping.result.binary) return validatedImage(await readBody(response, 24*1024*1024, '图像'), '生成图像');
    const poll = mapping.poll;
    let json = await payload(response, poll ? MAX_TEXT_JSON : limit);
    transport?.receipt?.(json);
    if (poll) {
      const id = selector(poll.id, json);
      if (!['number','string'].includes(typeof id) || !String(id).length || String(id).length > 256) throw new Error('缺少上游任务编号。');
      transport?.receipt?.({task_id:String(id)});
      const pollUrl = endpoint(base, poll.path, config.model, id);
      const pollHeaders = upstreamHeaders(config);
      for (;;) {
        await sleep(poll.intervalMs ?? 1000, undefined, {signal});
        response = await fetch(pollUrl, {headers:pollHeaders, signal, redirect:'error'});
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error('读取上游任务状态失败。');
        }
        json = await payload(response, limit);
        const state = selector(poll.status, json);
        if (poll.done.includes(state)) break;
        if (poll.failed.includes(state)) {
          const err = new Error('上游任务已返回失败状态。');
          err.upstreamFailed = true;
          throw err;
        }
        if (state == null) throw new Error('上游缺少任务状态。');
      }
    }
    const [type, path] = Object.entries(mapping.result)[0];
    const value = selector(path, json);
    if (typeof value !== 'string' || !value.trim()) throw new Error('上游响应缺少配置的结果字段。');
    if (type === 'base64') return decodeImage(value);
    if (type === 'url') return await downloadImage(value, base, signal);
    return value;
  } catch (error) {
    if (error.upstreamFailed) throw error;
    // Once a submit is accepted, polling and download failures cannot establish
    // whether the provider charged for the work.
    throw Object.assign(new Error('上游已接收任务，但未能取得完整结果。'), {uncertain:true});
  }
}

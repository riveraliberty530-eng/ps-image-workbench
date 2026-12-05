import { lookup } from 'node:dns';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { normalizeModelBase } from './model-catalog.mjs';
import { checkImageCapabilities } from './image-capabilities.mjs';
import { WorkbenchError } from './service-utils.mjs';
import { completeImageType, imageType, extensions } from './images.mjs';
import { promptReferenceRoles } from './prompt-writing.mjs';

const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_IMAGE_WIRE_BYTES = MAX_IMAGE_BYTES * 4 / 3 + 128 * 1024;
const MAX_VISION_BYTES = 1024 * 1024;
export { decodeImage, downloadImage, errorDetail, providerError, readBody, validatedImage };
const privateAddresses = new BlockList();

for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) {
  privateAddresses.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['2001::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) {
  privateAddresses.addSubnet(address, prefix, 'ipv6');
}

function validatedImage(bytes, label) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(label + '超过 24 MiB 或数据无效。');
  }
  const mime = completeImageType(bytes);
  if (!mime) throw new Error(label + '需要有效的 PNG、JPEG 或 WebP 图像。');
  return { bytes, mime };
}

function referenceImage(reference, position) {
  const image = validatedImage(reference?.bytes, '参考图');
  const stem = typeof reference.name === 'string'
    ? reference.name.split(/[\\/]/).at(-1).replace(/\.[^.]+$/, '').replace(/[\r\n"]/g, '').slice(0, 100)
    : '';
  return { ...image, name: (stem || ('reference-' + (position + 1))) + '.' + extensions[image.mime] };
}

function parseUrl(value, message, base) {
  try {
    return new URL(value, base);
  } catch {
    throw new Error(message);
  }
}

function endpointConfig(config, label) {
  const base = new URL(normalizeModelBase(config?.baseUrl));
  if (typeof config.key !== 'string' || !/^[\x21-\x7E]{1,8192}$/.test(config.key.trim())) {
    throw new Error('请配置有效的' + label + ' API Key。');
  }
  if (typeof config.model !== 'string' || !config.model.trim() ||
      config.model.length > 256 || /[\r\n]/.test(config.model)) {
    throw new Error('请配置有效的' + label + '模型名称。');
  }

  return { base, key: config.key.trim(), model: config.model.trim() };
}

function endpoint(base, path) {
  const url = new URL(base);
  url.pathname += path;
  return url;
}

function executionSignal(signal, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function cleanPrompt(value, maximum = 32000) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new Error('请输入 1 至 ' + maximum + ' 字符的提示词。');
  }
  return value.trim();
}

// Only expose local descriptions. Gateways sometimes echo credentials or the submitted
// prompt in an error message, including in a nominally successful JSON/SSE response.
class ProviderFailure extends Error {
  constructor(message, stopSequence = false, providerResultUnknown = false) {
    super(message);
    this.stopSequence = stopSequence;
    this.providerResultUnknown = providerResultUnknown;
  }
}

const billingRefusals = [
  /insufficient (?:(?:user|account|api key) )?(?:quota|funds|credits?|balance)/i,
  /(?:quota|credits?|balance) (?:is )?(?:insufficient|exhausted|too low|not enough)/i,
  /(?:not enough|out of) (?:credits?|quota|funds)|exceeded your current quota|billing hard limit/i,
  /(?:余额|额度|点数|积分|代币|余量)(?:已)?(?:不足|用尽|耗尽|用完)/
];

function providerError(label, status, payload) {
  const detail = payload?.error || payload?.response?.error || payload;
  const fields = [detail?.code, detail?.type, detail?.message, payload?.message,
    typeof detail === 'string' ? detail : ''];
  const reason = fields.filter(value => typeof value === 'string').map(value => value.slice(0, 2048))
    .join(' ').replace(/[\s_-]+/g, ' ');
  const prefix = label + (status ? '请求失败（HTTP ' + status + '）。' : '服务报告任务失败。');
  if (billingRefusals.some(pattern => pattern.test(reason)) || /quota is not enough|令牌额度已用尽|预扣费.*(?:余额|额度)不足/.test(reason)) {
    const failure = new ProviderFailure(prefix + '供应商报告余额或可用额度不足，请核对该 Key 对应账户的余额和配额。', true);
    failure.billingRefused = true;
    return failure;
  }
  if (/rate limit|too many requests|并发限制|请求过于频繁/i.test(reason)) {
    return new ProviderFailure(prefix + '供应商限制了请求频率或并发数，请稍后再试。', true);
  }
  if (/invalid api key|incorrect api key|invalid authentication|无效的?(?:令牌|密钥)/i.test(reason)) {
    return new ProviderFailure(prefix + '供应商未接受该 API Key，请核对配置。', true);
  }
  if (/model not found|unknown model|模型不存在/i.test(reason)) {
    return new ProviderFailure(prefix + '供应商未找到所选模型，请核对模型名称和接口地址。', true);
  }
  if (/timed? out|timeout|超时/i.test(reason) || status === 408 || status === 504) {
    return new ProviderFailure(prefix + '上游响应超时，请先核对供应商任务和扣费记录。', true, true);
  }
  if (/content policy|content filter|moderation blocked|safety violation|(?:内容|安全)审核|内容违规/i.test(reason)) {
    return new ProviderFailure(prefix + '供应商内容审核未通过，请检查本项提示词和参考图。');
  }
  if (/invalid image|unsupported image|image too large|图片格式不支持/i.test(reason)) {
    return new ProviderFailure(prefix + '供应商未接受本项参考图，请检查图片格式和大小。');
  }
  const explanations = {
    400: '请检查当前模型是否支持所选参数。',
    401: '请核对该模型的 API Key。',
    402: '供应商要求付款，请核对账户结算状态。',
    403: '请核对该 Key 的模型和接口权限。',
    404: '请核对 API 基础地址和模型名称。',
    429: '请检查模型额度、限速或并发限制。',
  };
  return new ProviderFailure(prefix + (explanations[status] || '请核对供应商任务和扣费记录。'),
    status !== 400 && status !== 422, status >= 500);
}

async function errorDetail(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let length = 0;
  const timer = setTimeout(() => reader.cancel().catch(() => {}), 2000);
  try {
    while (length < 16384) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, 16384 - length);
      chunks.push(chunk);
      length += chunk.length;
    }
    const text = Buffer.concat(chunks, length).toString('utf8');
    try { return JSON.parse(text); } catch { return text; }
  } catch { return null; }
  finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

const textDispatch = new AsyncLocalStorage();
let pendingPosts = 0, activeProof;

async function fetchPost(url, options, text) {
  pendingPosts++;
  let proof, subscriptions = [];
  try {
    if (activeProof) activeProof.ambiguous = true;
    if (!text || url.protocol !== 'https:' || pendingPosts !== 1) return await fetch(url, options);

    proof = activeProof = {ambiguous:false};
    const relevant = request => !request?.origin || String(request.origin) === url.origin;
    const sent = ({request}) => {
      if (!relevant(request)) return;
      if (request === proof.request) proof.sent = true;
      else proof.ambiguous = true;
    };
    const events = {
      'request:create': ({request}) => {
        if (!relevant(request)) return;
        if (textDispatch.getStore() === proof && !proof.request && request?.method === 'POST' &&
            String(request.origin) === url.origin && request.path === url.pathname + url.search) proof.request = request;
        else proof.ambiguous = true;
      },
      'client:sendHeaders': sent,
      'request:bodySent': sent,
      'request:headers': sent,
      'client:connectError': ({connectParams, error}) => {
        if (!connectParams?.protocol || !connectParams.host) { proof.ambiguous = true; return; }
        if (connectParams.protocol === url.protocol && connectParams.host === url.host) {
          if (proof.connectError) proof.ambiguous = true;
          else proof.connectError = error;
        }
      },
      'request:error': ({request, error}) => {
        if (!relevant(request)) return;
        if (request !== proof.request || proof.requestError) proof.ambiguous = true;
        else proof.requestError = error;
      }
    };
    subscriptions = Object.entries(events).map(([name, handler]) => [channel('undici:' + name), handler]);
    for (const [event, handler] of subscriptions) event.subscribe(handler);
    try {
      return await textDispatch.run(proof, () => fetch(url, options));
    } catch (error) {
      // A pool-level connector error alone cannot tell which request failed.
      // Undici must deliver that very error to our own, still-unsent request.
      const cause = error?.cause;
      if (options.signal.aborted || proof.ambiguous || proof.sent || !proof.request || cause?.code !== 'ECONNRESET' ||
          proof.connectError !== cause || proof.requestError !== cause) throw error;
    }
    return await fetch(url, options);
  } finally {
    for (const [event, handler] of subscriptions) event.unsubscribe(handler);
    if (proof && activeProof === proof) activeProof = undefined;
    pendingPosts--;
  }
}

async function post(url, { body, key, stream, webForm, signal, label, transport, text = false }) {
  let response;
  const headers = transport?.headers?.();
  transport?.dispatch?.();
  try {
    response = await fetchPost(url, {
      method: 'POST',
      body,
      headers: {
        ...headers,
        Authorization: 'Bearer ' + key,
        Accept: stream ? 'text/event-stream, application/json' : 'application/json, image/*, text/event-stream',
        ...(webForm ? {} : { 'Content-Type': 'application/json' }),
      },
      signal,
      redirect: 'error',
    }, text);
  } catch {
    throw new ProviderFailure(label + '请求中断。' +
      (signal.aborted ? '可能已取消或超时。' : '请检查网络和 API 地址。') +
      '供应商可能已收到请求，请先核对任务和扣费记录。', true, true);
  }
  transport?.response?.(response.status, response.headers);
  if (!response.ok) {
    throw providerError(label, response.status, await errorDetail(response));
  }
  return response;
}

async function readBody(response, limit, label) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(label + '返回了空响应。');
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw new Error(label + '返回的数据超过大小上限。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.from(Buffer.concat(chunks, length));
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(label + '返回的 JSON 格式无效。');
  }
}

function imageCandidate(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const candidate = payload.data?.[0] ?? payload.output?.find?.(item => item?.type === 'image_generation_call') ?? payload;
  const base64 = candidate?.b64_json || candidate?.base64 ||
    (candidate?.type === 'image_generation_call' ? candidate.result : null);
  const url = typeof candidate?.url === 'string' ? candidate.url : null;
  if (typeof base64 === 'string' && base64) return { base64 };
  return url ? { url } : null;
}

function streamEvent(lines, receipt) {
  const eventName = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
  const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
  if (!data || data.trim() === '[DONE]') return null;
  const event = parseJson(data, '生图流');
  receipt?.(event, lines.find(line => line.startsWith('id:'))?.slice(3).trim());
  const type = String(event?.type || eventName || '');
  if (event?.error || /(?:^|[.])(?:error|failed)$/.test(type)) {
    throw providerError('生图', null, event);
  }
  if (/partial|preview/i.test(type) || event?.partial_image_index !== undefined) return null;
  return imageCandidate(event);
}

async function readImageStream(response, receipt) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('生图流返回了空响应。');
  const decoder = new TextDecoder();
  let pending = '';
  let lines = [];
  let eventLength = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });

      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (!line) {
          const result = streamEvent(lines, receipt);
          if (result) return result;
          lines = [];
          eventLength = 0;
        } else if (!line.startsWith(':')) {
          eventLength += line.length;
          if (eventLength > MAX_IMAGE_WIRE_BYTES) throw new Error('生图流数据超过大小上限。');
          lines.push(line);
        }
        newline = pending.indexOf('\n');
      }
      if (pending.length + eventLength > MAX_IMAGE_WIRE_BYTES) throw new Error('生图流数据超过大小上限。');
      if (done) {
        if (pending) lines.push(pending.replace(/\r$/, ''));
        const result = streamEvent(lines, receipt);
        if (result) return result;
        throw new Error('生图流已结束，未收到完整图像。');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function decodeImage(encoded) {
  const data = encoded.replace(/^data:image\/(?:png|jpe?g|webp);base64,/i, '');
  if (data.length > MAX_IMAGE_WIRE_BYTES || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(data) || data.length % 4 === 1) {
    throw new Error('生图服务返回的 Base64 图像无效或超过大小上限。');
  }
  return validatedImage(Buffer.from(data, 'base64'), '生成图像');
}

function checkPublicAddress(address, family) {
  return Boolean(family) && !privateAddresses.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

function publicLookup(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(({ address, family }) => !checkPublicAddress(address, family))) {
      return callback(new Error('图像下载域名未解析到公有网络。'));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function downloadPublic(url, signal) {
  return new Promise((resolve, reject) => {
    const download = request(url, {
      method: 'GET',
      headers: { Accept: 'image/png, image/jpeg, image/webp' },
      lookup: publicLookup,
      agent: false,
      signal,
    }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.destroy();
        resolve({ redirect: response.headers.location });
        return;
      }
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('生成图像下载失败（HTTP ' + response.statusCode + '）。'));
        return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > MAX_IMAGE_BYTES) {
          response.destroy(new Error('生成图像超过大小上限。'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', () => reject(new Error('生成图像下载中断或数据过大。')));
      response.on('end', () => resolve({ bytes: Buffer.concat(chunks, length) }));
    });
    download.on('error', () => reject(new Error('生成图像下载中断。')));
    download.end();
  });
}

async function downloadImage(value, base, signal) {
  if (/^data:image\//i.test(value)) return decodeImage(value);
  let url = parseUrl(value, '生图服务返回的图像地址无效。', base);
  const configuredOrigin = base.origin;
  for (let hops = 0; hops <= 2; hops += 1) {
    if (url.username || url.password || (url.protocol !== 'https:' &&
       !(url.protocol === 'http:' && url.origin === configuredOrigin))) {
      throw new Error('生图服务返回了不受支持的图像地址。');
    }

    if (url.origin === configuredOrigin) {
      // A local configured gateway can return a local URL. Download without the API Key.
      let response;
      try {
        response = await fetch(url, { signal, redirect: 'manual', headers: { Accept: 'image/*' } });
      } catch {
        throw new Error('生成图像下载中断。');
      }
      const next = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && next) {
        await response.body?.cancel().catch(() => {});
        url = parseUrl(next, '生成图像跳转地址无效。', url);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error('图像下载失败（HTTP ' + response.status + '）。');
      }
      return validatedImage(await readBody(response, MAX_IMAGE_BYTES, '图像下载'), '生成图像');
    }

    const address = url.hostname.replace(/^\[|\]$/g, '');
    const family = isIP(address);
    if (family && !checkPublicAddress(address, family)) {
      throw new Error('图像地址指向配置之外的内部网络。');
    }
    const result = await downloadPublic(url, signal);
    if (!result.redirect) return validatedImage(result.bytes, '生成图像');
    url = parseUrl(result.redirect, '生成图像跳转地址无效。', url);
  }
  throw new Error('生成图像的下载跳转次数过多。');
}

async function reserveMembership(config, endpoint) {
  if (!config?.membership) return;
  let gate;
  try {
    gate = await config.membership.authorize(endpoint, config.baseUrl);
  } catch (error) {
    error.stopSequence = true;
    throw error;
  }
  if (gate?.canUseCustomApi === true) return;
  const locked = typeof gate?.lockedBaseUrl === 'string' ? gate.lockedBaseUrl : '';
  if (!locked) {
    const error = new WorkbenchError(503, '管理员尚未设置接口地址。', 'LOCKED_API_UNSET');
    error.stopSequence = true;
    throw error;
  }
  let actual = '';
  try { actual = normalizeModelBase(config.baseUrl); } catch { actual = ''; }
  if (actual !== locked) {
    const error = new WorkbenchError(409, '会员权益已变化，请刷新面板并重新确认接口。', 'MEMBERSHIP_CHANGED');
    error.stopSequence = true;
    throw error;
  }
}

async function generateImageCall(config, { prompt, references = [], mask = null, transparent = false, size }, options = {}) {
  const { base, key, model } = endpointConfig(config, '生图');
  prompt = cleanPrompt(prompt);
  if (!Array.isArray(references) || references.length > 8) throw new Error('每次最多添加 8 张参考图。');
  checkImageCapabilities(config.limits,{references,transparent,size});
  const images = references.map(referenceImage);
  if (mask) {
    const selection = validatedImage(mask, '选区蒙版');
    const source = images[0];
    if (selection.mime !== 'image/png' || selection.bytes.length < 26 || selection.bytes[25] !== 6 ||
        source?.mime !== 'image/png' || !selection.bytes.subarray(16, 24).equals(source.bytes.subarray(16, 24))) {
      throw new Error('选区蒙版必须是与第一张参考图同尺寸、带透明通道的 PNG。');
    }
  }
  if (images.reduce((size, image) => size + image.bytes.length, 0) > 64 * 1024 * 1024) {
    throw new Error('参考图合计超过 64 MiB。');
  }

  const wdgpt = ['direct.wdgpt.cc', 'wdgpt.cc'].includes(base.hostname);
  const stream = config.stream === true || (config.stream !== false && wdgpt);
  const fields = { model, prompt, n: 1 };
  if (/^gpt-image-/i.test(model) || wdgpt) {
    Object.assign(fields, { size: 'auto', quality: 'auto', output_format: 'png' });
  }
  if (size) fields.size = size;
  if (transparent) fields.background = 'transparent';
  if (stream) Object.assign(fields, { stream: true, partial_images: 1 });

  const signal = executionSignal(options.signal, options.timeoutMs || 10 * 60 * 1000);
  const url = endpoint(base, images.length ? '/images/edits' : '/images/generations');
  let body = JSON.stringify(fields);
  if (images.length) {
    body = new FormData();
    Object.entries(fields).forEach(([name, value]) => body.append(name, String(value)));
    for (const image of images) {
      body.append('image', new Blob([image.bytes], { type: image.mime }), image.name);
    }
    if (mask) body.append('mask', new Blob([mask], { type: 'image/png' }), 'selection.png');
  }

  await reserveMembership(config, 'image');
  const response = await post(url, { body, key, stream, webForm: images.length > 0, signal, label: '生图', transport: config.transport });
  const type = response.headers.get('content-type') || '';
  let candidate;
  try {
    if (type.includes('text/event-stream')) {
      candidate = await readImageStream(response, config.transport?.receipt);
    } else if (/^image\//i.test(type)) {
      return validatedImage(await readBody(response, MAX_IMAGE_BYTES, '生图'), '生成图像');
    } else {
      const bytes = await readBody(response, MAX_IMAGE_WIRE_BYTES, '生图');
      const mime = imageType(bytes);
      if (mime) return validatedImage(bytes, '生成图像');
      const payload = parseJson(bytes.toString('utf8'), '生图');
      config.transport?.receipt?.(payload);
      if (payload?.error || payload?.success === false || payload?.status === 'failed') throw providerError('生图', null, payload);
      candidate = imageCandidate(payload);
    }
    if (candidate?.base64) return decodeImage(candidate.base64);
    if (candidate?.url) return await downloadImage(candidate.url, base, signal);
    throw new Error('生图服务未返回图像。');
  } catch (error) {
    if (error instanceof ProviderFailure) throw error;
    const description = /^(生图|生成图像|图像)/.test(error?.message) ? error.message : '接收生图结果时中断。';
    throw new ProviderFailure(description + '请先核对供应商任务和扣费记录。', true, true);
  }
}

export async function generateImage(config, input, options) {
  return generateImageCall(config, input, options);
}

async function askVisionCall(config, { system, prompt, reference = null, references, json = false }, options = {}) {
  const { base, key, model } = endpointConfig(config, '视觉理解');
  prompt = cleanPrompt(prompt, json ? 60000 : 32000);
  const instructions = typeof system === 'string' ? system.trim() : '';
  const messages = [];
  if (instructions || json) {
    messages.push({
      role: 'system',
      content: [instructions, json ? 'Return one JSON object.' : ''].filter(Boolean).join('\n'),
    });
  }

  let content = prompt;
  const images = references ?? (reference ? [reference] : []);
  if (images.length) {
    content = [{ type: 'text', text: prompt }];
    images.forEach((ref, index) => {
      const image = referenceImage(ref, index);
      if (references) content.push({
        type: 'text', text: '参考图 ' + (index + 1) + ' · 角色：' + (promptReferenceRoles[ref.role] || '综合参考')
      });
      content.push({ type: 'image_url', image_url: { url: 'data:' + image.mime + ';base64,' + image.bytes.toString('base64') } });
    });
  }
  messages.push({ role: 'user', content });

  const signal = executionSignal(options.signal, options.timeoutMs || 3 * 60 * 1000);
  const body = JSON.stringify({ model, messages, ...(json ? { response_format: { type: 'json_object' } } : {}) });
  await reserveMembership(config, 'vision');
  const response = await post(endpoint(base, '/chat/completions'), { body, key, signal, label: '视觉理解', transport: config.transport, text:true });
  let payload;
  try {
    payload = parseJson((await readBody(response, MAX_VISION_BYTES, '视觉理解')).toString('utf8'), '视觉理解');
  } catch (error) {
    if (error instanceof Error && /^视觉理解/.test(error.message)) throw error;
    throw new Error('读取视觉理解结果时中断。请先核对供应商记录。');
  }

  if (payload?.error || payload?.success === false || payload?.status === 'failed') throw providerError('视觉理解', null, payload);
  config.transport?.receipt?.(payload);
  const output = payload?.choices?.[0]?.message?.content;
  const result = Array.isArray(output)
    ? output.map(part => typeof part?.text === 'string' ? part.text : '').join('')
    : output;
  if (typeof result !== 'string' || !result.trim()) throw new Error('视觉理解服务未返回可用文本。');
  return result.trim();
}

export async function askVision(config, input, options) {
  return askVisionCall(config, input, options);
}


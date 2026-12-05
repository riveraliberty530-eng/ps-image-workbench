import { apiBase, WorkbenchError } from './service-utils.mjs';
import { imageCapabilities } from './image-capabilities.mjs';

const knownEndpoint = /\/(?:models|chat\/completions|images\/(?:generations|edits|variations)|responses|embeddings|completions)\/?$/i;
const versionedBase = /\/v\d+(?:\.\d+)*(?:[a-z][a-z\d]*)?(?:\/|$)/i;

export function normalizeModelBase(value) {
  let address = typeof value === 'string' ? value.trim() : '';
  if (!address || address.length > 1024 || /[\s\\?#]/.test(address)) {
    throw new WorkbenchError(400, '请填写模型服务的域名或 API 地址，不含查询参数和片段。');
  }
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(address)) {
    if (/^(?:\/|https?:)/i.test(address)) throw new WorkbenchError(400, '模型 API 地址格式无效。');
    const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(address);
    address = (local ? 'http://' : 'https://') + address;
  }
  const base = new URL(apiBase(address, '模型 API'));
  const prefix = base.pathname.replace(/\/+$/, '').replace(knownEndpoint, '');
  base.pathname = versionedBase.test(prefix) ? prefix : prefix + '/v1';
  return base.href;
}

function tokens(value) {
  if (Array.isArray(value)) return value.flatMap(tokens);
  if (value && typeof value === 'object') {
    return Object.keys(value).filter(key => value[key] === true).flatMap(tokens);
  }
  if (typeof value !== 'string') return [];
  return value.toLowerCase().split(/[\s,+|]+/).filter(Boolean);
}

function kindFromSignals(image, text, other) {
  if (image && text) return 'both';
  if (image) return 'image';
  if (text) return 'text';
  return other ? 'other' : 'unknown';
}

function declaredModelKind(entry) {
  const architecture = entry.architecture;
  const modalityParts = typeof architecture?.modality === 'string' ? architecture.modality.split('->') : [];
  const outputs = tokens([entry.output_modalities, entry.modalities?.output, architecture?.output_modalities,
    entry.capabilities?.output_modalities, modalityParts.length === 2 ? modalityParts[1] : null]);
  const declared = kindFromSignals(outputs.includes('image'), outputs.includes('text'),
    outputs.some(value => /^(audio|video|embedding|embeddings)$/.test(value)));
  if (declared !== 'unknown') return declared;

  const types = tokens([entry.type, entry.model_type, entry.mode, entry.task, entry.pipeline_tag]);
  const capabilities = [...types, ...tokens(entry.capabilities)];
  return kindFromSignals(
    types.includes('image') || capabilities.some(value => /^(?:supports?[_-])?(?:image[_-](?:generation|editing)|generate[_-]images|text-to-image|image-to-image)$/.test(value)),
    types.includes('text') || capabilities.some(value => /^(?:supports?[_-])?(?:chat|text[_-]generation|text-to-text|image-to-text|conversational|chat[_-]completions?)$/.test(value)),
    capabilities.some(value => /^(embeddings?|rerank|text-to-speech|speech-to-text|text-to-video|image-to-video)$/.test(value)));
}

function modelKind(entry, id) {
  const declared = declaredModelKind(entry);
  const endpoints = tokens([entry.endpoints, entry.supported_endpoints, entry.supported_endpoint_types])
    .map(value => value.replace(/\/+$/, ''));
  const byEndpoint = kindFromSignals(
    endpoints.some(value => /(?:^|\/)images\/(?:generations|edits)$|^(?:openai[-_]image|image[_-]generation)$/.test(value)),
    endpoints.some(value => /(?:^|\/)chat\/completions$|^chat$/.test(value)),
    endpoints.some(value => /(?:^|\/)(?:responses|images\/variations|completions|embeddings|rerank|audio\/(?:speech|transcriptions))$/.test(value)));
  if (byEndpoint !== 'unknown') {
    if (declared === 'unknown') return byEndpoint;
    // Only recommend output formats the plugin can obtain through a listed route.
    return kindFromSignals(
      ['both', 'image'].includes(declared) && ['both', 'image'].includes(byEndpoint),
      ['both', 'text'].includes(declared) && ['both', 'text'].includes(byEndpoint),
      true);
  }
  if (declared !== 'unknown') return declared;

  const name = id.toLowerCase().split('/').pop();
  if (/(?:^|[-_.])(?:embedding[s]?|rerank(?:er)?|whisper|tts|transcribe|transcription|sora|veo|kling|video|audio|moderation)(?:[-_.\d]|$)/.test(name)) return 'other';
  if (/(?:^|[-_.])(?:gpt[-_]?image|dall[-_]?e|imagen|flux|ideogram|recraft|seedream|seededit|sdxl|nano[-_]?banana|stable[-_]?diffusion|text[-_]to[-_]image|image[-_]to[-_]image)(?:[-_.\d]|$)/.test(name) ||
      /^(?:image[-_.]?\d|(?:chatgpt|gpt|gemini|qwen|grok|glm)(?:[-_.\d].*)?[-_]image(?:[-_.\d]|$))/.test(name)) return 'image';
  if (/^(?:gpt[-_.]?\d|chatgpt|o[1-9](?:[-_.]|$)|claude|gemini|gemma|llama|deepseek|qwen|mistral|mixtral|grok|glm|kimi|command[-_]r)/.test(name)) return 'text';
  return 'unknown';
}

function modelEntries(payload) {
  const rows = [payload?.data, payload?.models, payload?.data?.models, payload].find(Array.isArray);
  if (!rows || payload?.error) throw new WorkbenchError(502, '该地址未返回兼容的模型目录，可以手动填写模型 ID。');
  const models = new Map();
  for (const row of rows) {
    const candidate = typeof row === 'string' ? row : row?.id ?? row?.model ?? row?.name;
    if (typeof candidate !== 'string') continue;
    const id = candidate.trim();
    if (!id || id.length > 128 || /[\x00-\x1f]/.test(id)) continue;
    if (!models.has(id) || models.get(id).kind === 'unknown') {
      const limits=imageCapabilities({...row,...row?.capabilities});
      models.set(id, { id, kind: modelKind(row, id), ...(limits && {limits}) });
    }
  }
  return [...models.values()];
}

const catalogErrors = {
  401: '请核对这个服务的 API Key。',
  403: '该 Key 没有查询模型目录的权限，可手动填写模型 ID。',
  404: '该地址没有模型目录，可核对地址或手动填写模型 ID。',
  405: '该服务不支持读取模型目录，可手动填写模型 ID。',
  429: '模型目录查询过于频繁，请稍后刷新。'
};

export async function listProviderModels({ baseUrl, key }) {
  const base = normalizeModelBase(baseUrl);
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(key.trim())) {
    throw new WorkbenchError(400, '请先填写此服务的 API Key。');
  }
  const signal = AbortSignal.timeout(15000);
  try {
    const response = await fetch(base + '/models', {
      headers: { Authorization: 'Bearer ' + key.trim(), Accept: 'application/json' },
      redirect: 'manual', signal
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const hint = catalogErrors[response.status] || '请核对供应商地址，或手动填写模型 ID。';
      throw new WorkbenchError(response.status === 429 ? 429 : 502, '模型目录请求失败（HTTP ' + response.status + '）。' + hint);
    }
    let length = 0;
    const chunks = [];
    for await (const chunk of response.body ?? []) {
      length += chunk.length;
      if (length > 8 * 1024 * 1024) throw new WorkbenchError(502, '供应商的模型目录过大，可手动填写模型 ID。');
      chunks.push(chunk);
    }
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks, length).toString('utf8').replace(/^\uFEFF/, '')); }
    catch { throw new WorkbenchError(502, '供应商未返回 JSON 模型目录，请核对 API 地址或手动填写模型 ID。'); }
    return { baseUrl: base, models: modelEntries(payload) };
  } catch (error) {
    if (error instanceof WorkbenchError) throw error;
    if (signal.aborted) throw new WorkbenchError(504, '读取模型目录超时，请稍后刷新或手动填写模型 ID。');
    throw new WorkbenchError(502, '无法连接模型目录，请检查网络与 API 地址，或手动填写模型 ID。');
  }
}

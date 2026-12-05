import { createHash } from 'node:crypto';
import { completeImageType } from '../lib/images.mjs';
import { WorkbenchError } from '../lib/service-utils.mjs';

export const bodyLimit = 32 * 1024 * 1024;
function bad(message) { throw new WorkbenchError(400, message); }
function clean(text, maximum) {
  if (typeof text !== 'string' || !text.trim() || text.length > maximum) bad('提示词或文本长度无效。');
  return text.trim();
}
async function bounded(req) {
  if (Number(req.headers['content-length']) > bodyLimit) throw new WorkbenchError(413, '上传超过 32 MiB。');
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > bodyLimit) throw new WorkbenchError(413, '上传超过 32 MiB。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function imageFile(bytes, name) {
  const mime = completeImageType(bytes);
  if (!mime || bytes.length > 24 * 1024 * 1024) bad('图像格式无效或超过 24 MiB。');
  return { name, mime, bytes };
}
function chat(body) {
  const rows = body.messages;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 2 || rows.at(-1)?.role !== 'user' ||
      (rows.length === 2 && rows[0]?.role !== 'system')) bad('不支持这组对话消息。');
  const system = rows.length === 2 ? clean(rows[0].content, 16000) : '';
  const user = rows.at(-1).content;
  let prompt, reference = null;
  if (typeof user === 'string') prompt = clean(user, 60000);
  else {
    if (!Array.isArray(user) || user.length !== 2 || user[0]?.type !== 'text' || user[1]?.type !== 'image_url') bad('视觉请求需要文本和一张参考图。');
    prompt = clean(user[0].text, 60000);
    const url = user[1].image_url?.url;
    if (typeof url !== 'string') bad('缺少内嵌图像。');
    const comma = url.indexOf(',');
    if (comma < 0 || !/^data:image\/(?:png|jpeg|webp);base64$/i.test(url.slice(0,comma))) bad('视觉输入仅支持内嵌图像。');
    const data = url.slice(comma + 1);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) bad('内嵌图像格式错误。');
    reference = imageFile(Buffer.from(data, 'base64'), 'vision');
  }
  if (body.stream || (body.response_format && body.response_format.type !== 'json_object')) bad('文本响应格式无效。');
  return { system, prompt, reference, json: body.response_format?.type === 'json_object' };
}

export async function parseInput(req, route, legacy = false) {
  const contentType = req.headers['content-type'] || '';
  const editing = route === 'images/edits';
  if (editing ? !/^multipart\/form-data;/i.test(contentType) : !/^application\/json(?:;|$)/i.test(contentType))
    throw new WorkbenchError(415, '请求的 Content-Type 不匹配。');
  const bytes = await bounded(req);
  let fields, references = [], mask = null;
  if (editing) {
    let form;
    try { form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData(); }
    catch { bad('无法读取表单。'); }
    const inputs = form.getAll('image');
    if (!inputs.length || inputs.length > 8 || form.getAll('mask').length > 1) bad('参考图或蒙版数量无效。');
    const file = async (item,name) => {
      if (!item || typeof item.arrayBuffer !== 'function') bad('缺少图像文件。');
      return imageFile(Buffer.from(await item.arrayBuffer()), name);
    };
    for (const [n,item] of inputs.entries()) references.push(await file(item, 'source-' + n));
    if (form.has('mask')) mask = (await file(form.get('mask'), 'mask')).bytes;
    fields = Object.fromEntries([...form].filter(([,v]) => typeof v === 'string'));
  } else {
    try { fields = JSON.parse(bytes.toString('utf8')); } catch { bad('JSON 无效。'); }
  }
  const model = fields?.model;
  if (typeof model !== 'string' || !model.length || model.length > 128 ||
      model.trim() !== model || /[\x00-\x1f\x7f]/.test(model)) bad('请提供模型目录中的模型 ID。');
  let params;
  if (route === 'chat/completions') params = chat(fields);
  else {
    if (fields.n !== undefined && String(fields.n) !== '1') bad('每次仅支持生成一张图。');
    const size = fields.size || 'auto';
    if (size !== 'auto' && (!/^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(size) || size.split('x').some(v => +v > 8192))) bad('输出尺寸无效。');
    if (mask && (completeImageType(mask) !== 'image/png' || mask[25] !== 6 || references[0]?.mime !== 'image/png' ||
        !mask.subarray(16,24).equals(references[0].bytes.subarray(16,24)))) bad('蒙版必须是与第一张 PNG 同尺寸的 RGBA 图像。');
    params = { prompt: clean(fields.prompt, 32000), references, mask, size, transparent: fields.background === 'transparent' };
  }
  // Multipart boundaries can change across retries. Hash the normalized fields and exact files.
  const hash = createHash('sha256');
  const add = v => { const b = Buffer.isBuffer(v) ? v : Buffer.from(v); hash.update(String(b.length) + ':'); hash.update(b); };
  const { references: refs, mask: region, reference, ...text } = params;
  add(JSON.stringify({ route, model, ...text, ...(!legacy && { references: refs?.length || 0, mask: Boolean(region), vision: Boolean(reference) }) }));
  for (const item of refs || []) add(item.bytes);
  if (region) add(region);
  if (reference) add(reference.bytes);
  return { model, params, fingerprint: (legacy ? '' : 'v2:') + hash.digest('hex'),
    sourceBytes: (refs || []).reduce((n,r) => n + r.bytes.length, reference?.bytes.length || 0),
    maskBytes: region?.length || 0 };
}

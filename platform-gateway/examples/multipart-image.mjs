// Example of a private provider that requires multipart input and returns raw image bytes.
export async function request(config, role, params, { timeoutMs, route }) {
  if (role !== 'image' || !['images/generations', 'images/edits'].includes(route)) throw new Error('Unsupported operation');
  const form = new FormData();
  form.set('engine', config.model);
  form.set('prompt', params.prompt);
  for (const ref of params.references || []) form.append('image', new Blob([ref.bytes], { type: ref.mime }), ref.name);
  if (params.mask) form.set('mask', new Blob([params.mask], { type: 'image/png' }), 'mask.png');
  if (params.size && params.size !== 'auto') form.set('size', params.size);
  if (params.transparent) form.set('background', 'transparent');
  const headers = { ...config.transport.headers() };
  if (config.key) headers.Authorization = 'Bearer ' + config.key;
  config.transport.dispatch();
  const response = await fetch(config.baseUrl.replace(/\/+$/, '') + '/render', {
    method: 'POST', headers, body: form, signal: AbortSignal.timeout(timeoutMs), redirect: 'error'
  });
  config.transport.response(response.status, response.headers);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Image provider returned HTTP ' + response.status);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 24 * 1024 * 1024) throw new Error('Image exceeds 24 MiB');
    chunks.push(chunk);
  }
  return { bytes: Buffer.concat(chunks, size), mime: response.headers.get('content-type')?.split(';')[0] };
}

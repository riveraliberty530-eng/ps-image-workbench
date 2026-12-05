import { createServer } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModelBase, listProviderModels } from '../lib/model-catalog.mjs';
import { askVision, generateImage } from '../lib/providers.mjs';

const key = 'fixture-key';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=';

async function fixture(t, handler) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ path: request.url, method: request.method, auth: request.headers.authorization });
    request.resume();
    handler(request, response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { address: 'http://127.0.0.1:' + server.address().port, seen };
}

test('normalizes bare/root, versioned prefixes and pasted endpoint URLs consistently', () => {
  for (const [input, expected] of [
    ['  gateway.example ', 'https://gateway.example/v1'],
    ['https://gateway.example/', 'https://gateway.example/v1'],
    ['https://gateway.example/api', 'https://gateway.example/api/v1'],
    ['gateway.example:9443/api/v1/models/', 'https://gateway.example:9443/api/v1'],
    ['gateway.example/api/v1beta/openai/chat/completions', 'https://gateway.example/api/v1beta/openai'],
    ['gateway.example/v1/org/compat/chat/completions', 'https://gateway.example/v1/org/compat'],
    ['gateway.example/proxy/v1beta/tenant/compat/models/', 'https://gateway.example/proxy/v1beta/tenant/compat'],
    ['gateway.example/proxy/av1/service', 'https://gateway.example/proxy/av1/service/v1'],
    ['gateway.example/api/v2/images/edits', 'https://gateway.example/api/v2'],
    ['gateway.example/api/images/generations', 'https://gateway.example/api/v1'],
    ['127.0.0.1:19000/api/responses', 'http://127.0.0.1:19000/api/v1'],
    ['[::1]:19000/v1/', 'http://[::1]:19000/v1'],
    ['https://localhost:19000/v1', 'https://localhost:19000/v1']
  ]) {
    assert.equal(normalizeModelBase(input), expected, input);
    assert.equal(normalizeModelBase(expected), expected, 'Canonical bases must be reusable');
  }
  for (const bad of ['', '/v1/models', 'https:/example.org', 'ftp://example.org', 'http://external.example',
    'https://user:pwd@gateway.example/v1', 'https://gateway.example?key=secret', 'https://gateway.example/#notes']) {
    assert.throws(() => normalizeModelBase(bad), { status: 400 });
  }
});

test('catalog, text requests and image requests share one compatible base', async t => {
  const { address, seen } = await fixture(t, (req, res) => {
    const result = req.url.endsWith('/models') ? { data: [] } : req.url.endsWith('/chat/completions') ?
      { choices: [{message:{content:'OK'}}] } : { data:[{b64_json:png}] };
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(result));
  });
  const baseUrl = address.slice('http://'.length) + '/proxy/v1/acme/compat/images/edits/';
  assert.deepEqual(await listProviderModels({baseUrl, key}), {baseUrl:address + '/proxy/v1/acme/compat', models:[]});
  await askVision({baseUrl, key, model:'fixture-chat'}, {prompt:'test'});
  await generateImage({baseUrl, key, model:'fixture-image'}, {prompt:'test'});
  assert.deepEqual(seen.map(({method,path})=>[method,path]), [
    ['GET','/proxy/v1/acme/compat/models'], ['POST','/proxy/v1/acme/compat/chat/completions'], ['POST','/proxy/v1/acme/compat/images/generations']
  ]);
  assert(seen.every(entry => entry.auth === 'Bearer ' + key));
});

test('catalog uses endpoint and output metadata, keeps unknowns, and distinguishes vision input from image generation', async t => {
  const rows = [
    [{id:'gpt-image-2.6',type:'model',display_name:'Image 2.6'},'image'],
    [{id:'gpt-6.1-sol',type:'model',display_name:'GPT 6.1 Sol'},'text'], ['provider/qwen-image-edit','image'],
    ['image2.6','image'], ['gpt6.1sol','text'], ['chatgpt-image-latest','image'],
    ['grok-imagine-video-1.5','other'], ['grok-4.7','text'], ['grok-imagine-image-2.0','image'],
    ['text-embedding-3-small','other'],
    ['provider/glm-image','image'], ['gpt-4o-mini-transcribe','other'],
    [{id:'vision-fixture', architecture:{modality:'text+image->text'}}, 'text'],
    [{id:'gpt-image-labelled', input_modalities:['image'], output_modalities:['text']}, 'text'],
    [{id:'vision-input-only',input_modalities:['image']}, 'unknown'],
    [{id:'mixed',architecture:{output_modalities:['image','text']}}, 'both'],
    [{id:'may-draw', capabilities:{supports_image_generation:true}}, 'image'],
    [{id:'private-image',supported_endpoint_types:['openai-image']}, 'image'],
    [{id:'custom-text',supported_endpoints:['/v1/chat/completions']}, 'text'],
    [{id:'responses-only',output_modalities:['text'],supported_endpoints:['/v1/responses']}, 'other'],
    [{id:'variations-only',capabilities:{supports_image_generation:true},supported_endpoints:['/v1/images/variations']}, 'other'],
    [{id:'chat-and-responses',supported_endpoints:['/v1/responses','/v1/chat/completions/']}, 'text'],
    [{id:'image-via-chat-only',output_modalities:['image'],supported_endpoints:['/v1/chat/completions']}, 'other'],
    [{id:'mixed-output-chat',output_modalities:['text','image'],supported_endpoints:['/v1/chat/completions']}, 'text'],
    [{id:'image-and-chat',supported_endpoints:['/v1/chat/completions','/v1/images/edits']}, 'both'],
    [{id:'catalog-vector',type:'embeddings'}, 'other'],
    ['personal-build', 'unknown']
  ];
  const {address,seen} = await fixture(t, (_req,res) => {
    res.end(JSON.stringify({data:{models:[...rows.map(([row])=>row), 'gpt-image-2.6', null, {id:'  '}]}}));
  });
  const result=await listProviderModels({baseUrl:address, key});
  assert.deepEqual(result.models, rows.map(([row,kind])=>({id:row.id || row, kind})));
  assert.equal(seen.length,1);
});

test('image capability declarations retain explicit limits without guessing from model names', async t => {
  const {address}=await fixture(t,(_req,res)=>res.end(JSON.stringify({data:[
    {id:'test-editor',capabilities:{image_editing:true,transparent_background:false,max_reference_images:2,supported_sizes:['1024x1024','auto','1024x1024']}},
    {id:'gpt-image-example'}
  ]})));
  const {models}=await listProviderModels({baseUrl:address,key});
  assert.deepEqual(models[0].limits,{edit:true,transparent:false,maxRefs:2,sizes:['1024x1024']});
  assert.equal(models[1].limits,undefined);
});

test('failed catalog calls do not expose keys or raw errors, follow redirects or start a model', async t => {
  const {address,seen} = await fixture(t, (req,res) => {
    if (req.url.startsWith('/moved/')) return res.writeHead(302, {location:'/other/v1/models'}).end();
    if (req.url.startsWith('/html/')) return res.end('<html>' + key + '</html>');
    if (req.url.startsWith('/bad/')) return res.end(JSON.stringify({error:{message:key}}));
    res.writeHead(401).end(JSON.stringify({error:{message:key}}));
  });
  for (const [prefix, message] of [['denied','401'],['moved','302'],['html','JSON'],['bad','目录']]) {
    await assert.rejects(listProviderModels({baseUrl:address+'/'+prefix, key}), e =>
      e.status === 502 && e.message.includes(message) && !e.message.includes(key));
  }
  assert.equal(seen.length,4);
  assert(seen.every(request => request.method==='GET' && request.path.endsWith('/v1/models')));
  assert(!seen.some(request=>request.path.startsWith('/other')));
});

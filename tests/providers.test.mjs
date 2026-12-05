import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { askVision, generateImage } from '../lib/providers.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=', 'base64');
const sample = { bytes: png, mime: 'image/png', name: 'source.png' };
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGqc/9k=', 'base64');
const webp = Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoCAAIAAUAmJaACdLoAA5gA/vNpl9ahGHM5v/voB/3oB/3oB/XwAA==', 'base64');
const dummyImageKey = 'fixture-image-key';
const dummyVisionKey = 'fixture-vision-key';

async function withFixture(handler, run) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const entry = { method: request.method, path: request.url, headers: request.headers, body: Buffer.concat(chunks) };
    requests.push(entry);
    try {
      handler(entry, response);
    } catch (error) {
      response.writeHead(500).end();
      requests.at(-1).fixtureError = error;
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const baseUrl = 'http://127.0.0.1:' + server.address().port;
    await run(baseUrl, requests);
    assert.equal(requests.find(entry => entry.fixtureError)?.fixtureError, undefined);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function sendJson(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

test('generates one image and validates decoded bytes', async () => {
  await withFixture((entry, response) => {
    assert.equal(entry.path, '/v1/images/generations');
    assert.equal(entry.headers.authorization, 'Bearer ' + dummyImageKey);
    const body = JSON.parse(entry.body);
    assert.equal(body.model, 'gpt-image-2.5');
    assert.equal(body.n, 1);
    assert.equal(body.output_format, 'png');
    assert.equal(body.stream, undefined);
    sendJson(response, { data: [{ b64_json: png.toString('base64') }] });
  }, async (baseUrl, requests) => {
    const result = await generateImage({ baseUrl, model: 'gpt-image-2.5', key: dummyImageKey }, { prompt: 'Test' });
    assert.deepEqual(result, { bytes: png, mime: 'image/png' });
    assert.equal(requests.length, 1);
  });
});

test('edits with multipart reference and skips partial SSE images', async () => {
  await withFixture((entry, response) => {
    assert.equal(entry.path, '/gateway/v1/images/edits');
    assert.match(entry.headers['content-type'], /^multipart\/form-data; boundary=/);
    const fields = entry.body.toString('latin1');
    assert.match(fields, /name="image"; filename="source.png"/);
    assert.match(fields, /name="partial_images"\r\n\r\n1/);
    assert.match(fields, /name="background"\r\n\r\ntransparent/);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('event: image_generation.partial_image\r\ndata: ' +
      JSON.stringify({ b64_json: Buffer.from('bogus preview').toString('base64') }) + '\r\n\r\n');
    response.end('data: ' + JSON.stringify({ type: 'image_generation.completed', b64_json: png.toString('base64') }));
  }, async (baseUrl, requests) => {
    const result = await generateImage({ baseUrl: baseUrl + '/gateway/v1/images/edits', model: 'gpt-image-2.5',
      key: dummyImageKey, stream: true }, { prompt: 'Test', references: [sample], transparent: true });
    assert.deepEqual(result, { bytes: png, mime: 'image/png' });
    assert.equal(requests.length, 1);
  });
});

test('downloads a returned result without forwarding the API Key', async () => {
  await withFixture((entry, response) => {
    if (entry.method === 'POST') {
      sendJson(response, { data: [{ url: '/results/pixel' }] });
      return;
    }
    assert.equal(entry.path, '/results/pixel');
    assert.equal(entry.headers.authorization, undefined);
    response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(png);
  }, async (baseUrl, requests) => {
    const result = await generateImage({ baseUrl, model: 'model-a', key: dummyImageKey }, { prompt: 'Test' });
    assert.deepEqual(result, { bytes: png, mime: 'image/png' });
    assert.deepEqual(requests.map(entry => entry.method), ['POST', 'GET']);
  });
});

test('vision uses its own key and includes a valid multimodal message', async () => {
  await withFixture((entry, response) => {
    assert.equal(entry.path, '/v1/chat/completions');
    assert.equal(entry.headers.authorization, 'Bearer ' + dummyVisionKey);
    const body = JSON.parse(entry.body);
    assert.equal(body.model, 'vision-model');
    assert.equal(body.response_format.type, 'json_object');
    assert.match(body.messages[0].content, /JSON object/);
    assert.equal(body.messages[1].content[0].text, 'Find objects');
    assert.equal(body.messages[1].content[1].image_url.url, 'data:image/png;base64,' + png.toString('base64'));
    sendJson(response, { choices: [{ message: { content: [{ type: 'text', text: '{"parts":[]}' }] } }] });
  }, async (baseUrl, requests) => {
    const result = await askVision({ baseUrl, model: 'vision-model', key: dummyVisionKey },
      { prompt: 'Find objects', reference: sample, json: true });
    assert.equal(result, '{"parts":[]}');
    assert.equal(requests.length, 1);
  });
});

test('provider error does not leak response contents or replay the request', async () => {
  await withFixture((_entry, response) => {
    sendJson(response, { error: { message: 'Sensitive ' + dummyImageKey } }, 500);
  }, async (baseUrl, requests) => {
    await assert.rejects(generateImage({ baseUrl, model: 'gpt-image-2.5', key: dummyImageKey, stream: true },
      { prompt: 'Test' }), error => /HTTP 500/.test(error.message) && !error.message.includes(dummyImageKey));
    assert.equal(requests.length, 1);
  });
});

test('recognizes billing refusals in HTTP, successful JSON and SSE without exposing gateway details', async () => {
  const secret = 'fixture-private-detail';
  const replies = [
    res => sendJson(res, { error: { type: 'insufficient_quota', message: secret } }, 403),
    res => sendJson(res, { success: false, message: '用户额度不足 ' + secret }),
    res => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      'event: response.failed\ndata: ' + JSON.stringify({ response: { error: { code: 'billing_hard_limit_reached', message: secret } } }) + '\n\n'),
    res => sendJson(res, { error: { message: 'Your credit balance is too low. ' + secret } }),
    res => sendJson(res, { error: { code: 'rate_limit_exceeded', message: secret } }, 429),
    res => res.writeHead(402, { 'Content-Type': 'text/plain' }).end('Payment required')
  ];
  await withFixture((_entry, res) => replies.shift()(res), async (baseUrl, requests) => {
    const config = { baseUrl, model: 'fixture', key: dummyImageKey };
    const expected = [/余额或可用额度不足/, /余额或可用额度不足/, /余额或可用额度不足/, /余额或可用额度不足/, /频率或并发/, /要求付款/];
    for (const [index, pattern] of expected.entries()) {
      const execute = index === 3 ? askVision : generateImage;
      await assert.rejects(execute(config, { prompt: 'fixture' }), error => {
        assert.match(error.message, pattern);
        assert(!error.message.includes(secret));
        assert.equal(error.stopSequence, true);
        return true;
      });
    }
    assert.equal(requests.length, expected.length);
  });
});

test('an interrupted accepted response stops subsequent images and asks to verify the charge', async () => {
  const controller = new AbortController();
  await withFixture((_entry, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': accepted\n\n');
    setTimeout(() => controller.abort(), 80);
  }, async (baseUrl, requests) => {
    await assert.rejects(generateImage({ baseUrl, key: dummyImageKey, model: 'fixture' },
      { prompt: 'fixture' }, { signal: controller.signal }), error => {
      assert.match(error.message, /扣费记录/);
      assert.equal(error.stopSequence, true);
      return true;
    });
    assert.equal(requests.length, 1);
  });
});

test('distinguishes an item-specific refusal from a gateway timeout or an unclassified failure', async () => {
  const failures = [
    { value: { code: 'content_policy_violation' }, stop: false, hint: /内容审核/ },
    { value: { code: 'invalid_image_format' }, stop: false, hint: /参考图/ },
    { value: { type: 'gateway_timeout' }, stop: true, hint: /上游响应超时/ },
    { value: { type: 'undocumented_failure' }, stop: true, hint: /核对供应商任务/ }
  ];
  let index = 0;
  await withFixture((_entry, res) => sendJson(res, { error: failures[index++].value }), async (baseUrl, requests) => {
    for (const failure of failures) {
      await assert.rejects(generateImage({ baseUrl, key: dummyImageKey, model: 'fixture' }, { prompt: 'test' }), error => {
        assert.match(error.message, failure.hint);
        assert.equal(error.stopSequence, failure.stop);
        return true;
      });
    }
    assert.equal(requests.length, failures.length);
  });
});

test('does not publish a truncated provider image as ready or send a truncated edit source', async () => {
  for (const [bytes, mime] of [[png, 'image/png'], [jpeg, 'image/jpeg'], [webp, 'image/webp']]) {
    const truncated = bytes.subarray(0, -2);
    let complete = false;
    await withFixture((_entry, res) => {
      res.writeHead(200, { 'Content-Type': mime }).end(complete ? bytes : truncated);
    }, async (baseUrl, requests) => {
      const config = { baseUrl, key: dummyImageKey, model: 'fixture' };
      await assert.rejects(generateImage(config, { prompt: 'test', references: [{ bytes: truncated }] }), /参考图需要有效/);
      assert.equal(requests.length, 0);
      await assert.rejects(generateImage(config, { prompt: 'test' }), error => error.stopSequence && /扣费记录/.test(error.message));
      complete = true;
      assert.deepEqual(await generateImage(config, { prompt: 'test' }), { bytes, mime });
      assert.equal(requests.length, 2);
    });
  }
});

test('rejects a cross-origin private image link and invalid binary', async () => {
  await withFixture((_entry, response) => {
    sendJson(response, { data: [{ url: 'https://127.0.0.1:9443/local-only' }] });
  }, async (baseUrl, requests) => {
    await assert.rejects(generateImage({ baseUrl, model: 'model-a', key: dummyImageKey },
      { prompt: 'Test' }), /内部网络/);
    assert.equal(requests.length, 1);
  });

  await withFixture((_entry, response) => {
    response.writeHead(200, { 'Content-Type': 'image/png' }).end('not an image');
  }, async (baseUrl) => {
    await assert.rejects(generateImage({ baseUrl, model: 'model-a', key: dummyImageKey },
      { prompt: 'Test' }), /需要有效的 PNG/);
  });
});


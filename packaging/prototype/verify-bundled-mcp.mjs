import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const runtime = resolve(process.argv[2]);
const embedded = join(runtime, 'lib', 'embedded');
// The handshake must use only files shipped alongside the panel runtime.
process.env.PSWB_PHOTOSHOP_MCP_2026 = join(runtime, 'not-installed', 'server.mjs');
for (const file of ['type.jsx', 'geometry.jsx', 'retouch.jsx']) await access(join(embedded, file));
const { openBundledPhotoshopMcp } = await import(pathToFileURL(join(embedded, 'server.mjs')));
const target = {major:27, pid:123, processStart:'fixture', documentId:7, activeLayerId:9, historyId:5};
let calls = 0;
const photoshop = {
  async applyAgentSteps({target:pin, steps}) {
    assert.equal(pin.documentId, target.documentId);
    assert.equal(pin.historyId, target.historyId);
    assert.equal(steps.length, 1);
    calls++;
    return {...pin, historyId:6, steps:[{name:steps[0].name, layerId:9}]};
  }
};
const connection = await openBundledPhotoshopMcp({major:27, target, photoshop, signal:new AbortController().signal});
try {
  assert.equal(new Set(connection.tools.map(tool => tool.name)).size, 11);
  const receipt = await connection.callTool('photoshop_select_polygon', {points:[[1, 1], [1, 3], [3, 1]]});
  assert.equal(calls, 1);
  assert.equal(receipt.structuredContent.historyId, 6);
  console.log('Verified bundled Photoshop MCP catalog and native host dispatch using the packaged Node runtime and a fixture host.');
} finally {
  await connection.close?.();
}

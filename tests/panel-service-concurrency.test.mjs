import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { validPanelProof } from '../lib/panel-session-proof.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('simultaneous Windows panel launches reuse one authenticated fallback service', {skip:process.platform !== 'win32'}, async t => {
  const work = join(root, 'work');
  await mkdir(work, {recursive:true});
  const fixture = await mkdtemp(join(work, 'service-concurrency-'));
  const runtime = join(fixture, 'runtime');
  await mkdir(join(runtime, 'lib'), {recursive:true});
  await copyFile(join(root, 'panel/start-service.mjs'), join(fixture, 'start-service.mjs'));
  await copyFile(join(root, 'package.json'), join(runtime, 'package.json'));
  await copyFile(join(root, 'lib/panel-session-proof.mjs'), join(runtime, 'lib/panel-session-proof.mjs'));
  const starts = join(fixture, 'starts.log');
  const stop = join(fixture, 'stop-test-service');
  // Only this fixture's child observes the stop file. Run the actual service.
  await writeFile(join(runtime, 'panel-server.mjs'), [
    "import {appendFileSync, existsSync} from 'node:fs';",
    'appendFileSync(' + JSON.stringify(starts) + ', process.pid + "\\n");',
    'setInterval(() => { if (existsSync(' + JSON.stringify(stop) + ')) process.exit(0); }, 75);',
    'await import(' + JSON.stringify(pathToFileURL(join(root, 'panel-server.mjs')).href) + ');'
  ].join('\n'));
  const occupied = createServer((req, res) => res.writeHead(200).end('{"product":"other"}'));
  await new Promise(done => occupied.listen(0, '127.0.0.1', done));
  const port = occupied.address().port;
  t.after(async () => {
    await writeFile(stop, 'stop');
    if (occupied.listening) await new Promise(done => occupied.close(done));
  });
  const localAppData = join(fixture, 'account');
  const env = {...process.env, LOCALAPPDATA:localAppData, PSWB_LAUNCH_PORT:String(port)};
  delete env.PSWB_ACCOUNT_URL;
  async function launch() {
    const ticket = randomBytes(16).toString('hex');
    const child = await exec(process.execPath, [join(fixture, 'start-service.mjs'), ticket],
      {env, windowsHide:true, timeout:30000});
    assert.doesNotMatch(child.stderr, /MaxListenersExceededWarning/);
    const home = join(localAppData, 'PSWB-ImagePanel');
    const receipt = JSON.parse(await readFile(join(home, 'launch', ticket + '.json'), 'utf8'));
    assert.equal(receipt.ok, true, receipt.error);
    assert.equal(receipt.ticket, ticket);
    assert.ok(validPanelProof(receipt.proof, await readFile(join(home, 'data', 'panel-instance.key'))));
    return receipt;
  }
  const receipts = await Promise.all([launch(), launch(), launch()]);
  const servicePort = receipts[0].port;
  assert.notEqual(servicePort, port);
  assert.ok(receipts.every(receipt => receipt.port === servicePort));
  const base = 'http://127.0.0.1:' + servicePort;
  const state = await fetch(base + '/api/state', {headers:{'x-pswb-cep-proof':receipts[0].proof}});
  assert.equal(state.status, 200);
  assert.equal((await state.json()).account.signedIn, false);
  await new Promise(done => occupied.close(done));
  assert.equal((await launch()).port, servicePort);
  assert.equal((await readFile(starts, 'utf8')).trim().split(/\s+/).length, 1);
  await writeFile(stop, 'stop');
  for (let i = 0; i < 40; i++) {
    if (await fetch(base + '/health').then(() => false, () => true)) return;
    await delay(100);
  }
  assert.fail('isolated service did not stop');
});

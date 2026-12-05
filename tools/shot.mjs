// 用无头 Edge/Chrome 按步骤操作页面并截图，用于界面审查与回归对照。
// 用法：node tools/shot.mjs <steps.json> <输出目录>
// steps.json: { "url": "...", "width": 330, "height": 820, "steps": [ {"eval": "js"}, {"wait": 300}, {"shot": "name", "full": true} ] }
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const [specPath, outDir = 'work/shots'] = process.argv.slice(2);
const spec = JSON.parse(await readFile(specPath, 'utf8'));
const browser = process.env.PSWB_TEST_BROWSER || [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'
].find(existsSync);
await mkdir(outDir, { recursive: true });
const profile = await mkdtemp(join(resolve('work'), 'shot-profile-'));
const port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=' + port, '--user-data-dir=' + profile, '--force-device-scale-factor=' + (spec.scale || 2),
  '--lang=zh-CN', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page'); } catch {}
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let seq = 0; const waiting = new Map(); const logs = [];
ws.addEventListener('message', ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  if (msg.method === 'Runtime.consoleAPICalled') logs.push(msg.params.type + ': ' + msg.params.args.map(a => a.value ?? a.description).join(' '));
  if (msg.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
});
const send = (method, params = {}) => new Promise(r => { const id = ++seq; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
await send('Runtime.enable'); await send('Page.enable');
let currentWidth = spec.width || 330;
let currentHeight = spec.height || 820;
await send('Emulation.setDeviceMetricsOverride', { width: currentWidth, height: currentHeight, deviceScaleFactor: spec.scale || 2, mobile: false });
await send('Page.navigate', { url: spec.url });
await sleep(spec.initialWait || 1500);
const results = [];
for (const step of spec.steps) {
  if (step.wait) await sleep(step.wait);
  if (step.eval) {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${step.eval} })()`, awaitPromise: true, returnByValue: true });
    const value = r.result?.result?.value; const err = r.result?.exceptionDetails;
    results.push({ eval: step.eval.slice(0, 60), value, error: err && (err.exception?.description || err.text) });
  }
  if (step.size) {
    currentWidth = step.size[0];
    currentHeight = step.size[1];
    await send('Emulation.setDeviceMetricsOverride', { width: currentWidth, height: currentHeight, deviceScaleFactor: spec.scale || 2, mobile: false });
  }
  if (step.shot) {
    let clip;
    if (step.full) {
      const m = await send('Page.getLayoutMetrics');
      const { height } = m.result.cssContentSize;
      clip = { x: 0, y: 0, width: currentWidth, height: Math.max(currentHeight, Math.min(height, 6000)), scale: 1 };
    }
    const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!step.full, ...(clip && { clip }) });
    await writeFile(join(outDir, step.shot + '.png'), Buffer.from(r.result.data, 'base64'));
    results.push({ shot: step.shot });
  }
}
console.log(JSON.stringify({ results, logs }, null, 1));
ws.close(); proc.kill();
await sleep(300);
await rm(profile, { recursive: true, force: true }).catch(() => {});

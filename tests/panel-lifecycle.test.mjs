import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';

const script = await readFile(new URL('../panel/startup.js', import.meta.url), 'utf8');

async function boot(hostMajor, { declinesPersistence = false, legacy = false, userDataUnavailable = false, appId = 'PHXS',
  declaredVersion = hostMajor + '.2.0', port = 43731, expectedError, expectedLaunches = 0 } = {}) {
  const events = [];
  let ticket;
  let scriptCalls = 0;
  let launches = 0;
  const folder = 'C:\\用户目录\\Local';
  const result = new Promise((resolve) => {
    const controls = {
      status: {},
      retry: {
        addEventListener() {},
        set hidden(value) { if (!value) resolve({ error: controls.status.textContent }); }
      }
    };
    runInNewContext(script, {
      URL, Uint8Array, crypto: webcrypto, setTimeout, clearTimeout,
      document: { getElementById: id => controls[id] },
      window: {
        __adobe_cep__: {
          getHostEnvironment: () => JSON.stringify({ appId, appVersion: declaredVersion }),
          getExtensionId: () => 'com.pswb.imagepanel.workspace',
          getSystemPath: kind => {
            if (kind === 'extension') return 'C:/sample/panel';
            return userDataUnavailable ? '' : 'file:///C:/user%20data/Roaming';
          },
          evalScript: (_, reply) => {
            scriptCalls++;
            assert.equal(events.length, 1);
            reply(['C:\\Windows', folder, String(hostMajor)].join('\r\n'));
          },
          dispatchEvent(event) {
            events.push(event);
            if (declinesPersistence) throw Error('persistence unavailable');
          }
        },
        cep: {
          process: { createProcess(...args) {
            launches++;
            assert.equal(args[0], 'C:\\Windows\\System32\\wscript.exe');
            assert.equal(args[3], 'C:\\sample\\panel\\launcher.vbs');
            ticket = args.at(-1);
            return { err: 0 };
          } },
          fs: {
            readFile: path => {
              if (!ticket) {
                assert.equal(path, 'C:\\user data\\Roaming\\PSWB-ImagePanel\\launch-paths.txt');
                return legacy ? { err: 3 } : { err: 0, data: '\uFEFFC:\\Windows\r\n' + folder + '\r\n' };
              }
              assert.equal(path, folder + '\\PSWB-ImagePanel\\launch\\' + ticket + '.json');
              return { err: 0, data: JSON.stringify({
                ticket, port, ok: true, proof: 'v1.' + Date.now() + '.' + ticket + '.' + 'a'.repeat(64)
              }) };
            },
            deleteFile() {}
          }
        },
        location: { replace: url => resolve({ url }) }
      }
    });
  });
  const { url, error } = await result;
  if (expectedError) {
    assert.match(error, expectedError);
    assert.equal(launches, expectedLaunches);
    assert.equal(url, undefined);
    return;
  }
  assert.equal(error, undefined);
  const location = new URL(url);
  assert.equal(location.searchParams.get('host'), String(hostMajor));
  assert.match(location.hash, /^#cep=v1\./);
  assert.equal(location.origin, 'http://127.0.0.1:' + port);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'com.adobe.PhotoshopPersistent');
  assert.equal(events[0].scope, 'APPLICATION');
  assert.equal(events[0].appId, appId);
  assert.equal(events[0].extensionId, 'com.pswb.imagepanel.workspace');
  assert.equal(scriptCalls, Number(legacy || userDataUnavailable));
  assert.equal(launches, 1);
}

test('a verified CEP launch routes all released 20.x to 28.x Photoshop hosts to their own panel', async () => {
  for (let major = 20; major <= 28; major++) await boot(major);
  await boot(20, { appId: 'PHSP' });
  await boot(27, { port: 51437 });
});

test('a host declining persistence still opens its verified panel', async () => {
  await boot(27, { declinesPersistence: true });
});

test('a launch cannot navigate using a malformed receipt port', async () => {
  for (const port of [null, 0, 65536, '43731']) {
    await boot(27, {port, expectedError:/端口无效/, expectedLaunches:1});
  }
});

test('manual installs missing the path locator use the existing Photoshop environment fallback', async () => {
  await boot(20, { legacy: true });
  await boot(28, { legacy: true, declaredVersion: '' });
});

test('a CEP engine without a user data path can launch through the Photoshop environment', async () => {
  await boot(20, { userDataUnavailable: true });
});

test('unsupported and conflicting hosts stop before starting the service', async () => {
  await boot(19, { expectedError: /20\.x 至 28\.x/ });
  await boot(29, { expectedError: /20\.x 至 28\.x/ });
  await boot(20, { appId: 'ILST', expectedError: /Photoshop 的扩展菜单/ });
  await boot(28, { declaredVersion: '20.0.4', legacy: true, expectedError: /不一致/ });
});

// Read one local profile and pipe it into an authenticated SSH process.
// No cleartext credential file is created on Windows. Set the destination
// yourself; this public edition does not contain a server address.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { settingsStore } from '../../lib/settings.mjs';
const [identity] = process.argv.slice(2);
const host = process.env.PSWB_DEPLOY_HOST || '';
const profileName = process.env.PSWB_PROFILE_USER || '';
if (!/^root@[A-Za-z0-9.-]+$/.test(host) || !identity || !profileName) {
  throw Error('Set PSWB_DEPLOY_HOST=root@your-server and PSWB_PROFILE_USER, then pass an SSH identity file.');
}
const store = settingsStore(join(process.env.LOCALAPPDATA, 'PSWB-ImagePanel', 'data'), 'http://127.0.0.1:43732');
const profile = await store.get(profileName);
const primary = {};
for (const role of ['image', 'vision']) {
  const { baseUrl, model, key } = await store.credentials(profile[role]);
  if (!baseUrl || !model || !key) throw new Error('The selected local profile has no ' + role + ' credential.');
  primary[role] = { baseUrl, model, key };
}
const remote = 'set -eu; umask 077; install -d -m 700 /etc/pswb-gateway; cd /etc/pswb-gateway; test ! -e providers.json; tmp=$(mktemp .providers.XXXXXX); trap \'rm -f -- "$tmp"\' EXIT; cat > "$tmp"; test -s "$tmp"; ln "$tmp" providers.json';
const ssh = spawn('ssh.exe', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12', '-i', identity, host, remote], { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true });
ssh.stdin.on('error', () => {});
ssh.stdin.end(JSON.stringify({ primary }));
const code = await new Promise((ok, no) => { ssh.once('error', no); ssh.once('close', ok); });
if (code !== 0) throw Error('Secure transfer did not complete.');
console.log('Uploaded the local profile to the configured host.');

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function readMachineGuid() {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await exec('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
      windowsHide: true,
      timeout: 5000
    });
    const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(stdout);
    const guid = match?.[1]?.trim().toLowerCase() ?? '';
    return /^[0-9a-f-]{36}$/.test(guid) ? guid : null;
  } catch {
    return null;
  }
}

export async function deviceHash(read = readMachineGuid) {
  const guid = await read();
  if (!guid) return null;
  return createHash('sha256').update('pswb-membership-v1\0' + guid).digest('hex');
}

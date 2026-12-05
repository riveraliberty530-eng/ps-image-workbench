import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { protectWindows } from '../../lib/settings.mjs';

const [username,identity]=process.argv.slice(2);
if(!/^wd\.[a-z0-9][a-z0-9-]{1,25}$/.test(username||'') || !identity) throw Error('Expected a WD trial name and SSH identity.');
const directory=join(process.env.LOCALAPPDATA,'PSWB-ImagePanel','platform-access');
await mkdir(directory,{recursive:true});
const target=join(directory,username+'.json');
let password;
try {
  const saved=JSON.parse(await readFile(target,'utf8'));
  password=await protectWindows('unprotect',saved.secret);
} catch(error) {
  if(error.code!=='ENOENT') throw error;
  password=randomBytes(27).toString('base64url');
  const secret=await protectWindows('protect',password);
  await writeFile(target,JSON.stringify({username,secret}),{flag:'wx',mode:0o600});
}
const host=process.env.PSWB_PLATFORM_HOST||'';
if(!/^[A-Za-z0-9.-]+$/.test(host)) throw Error('Set PSWB_PLATFORM_HOST to the platform server hostname.');
const proc=spawn('ssh.exe',['-T','-o','StrictHostKeyChecking=yes','-o','BatchMode=yes','-i',identity,'root@'+host,
  'runuser -u pswb-gateway -- /opt/pswb-gateway/bin/node --disable-warning=ExperimentalWarning /opt/pswb-gateway/current/platform-gateway/admin.mjs create '+username],{windowsHide:true,stdio:['pipe','pipe','ignore']});
proc.stdin.on('error',()=>{}); proc.stdin.end(password);
const code=await new Promise((ok,no)=>{proc.once('error',no);proc.once('close',ok);});
if(code) throw Error('Account creation was not confirmed. The private credential was preserved.');
console.log('Provisioned '+username+'; its local password is protected for this Windows user.');

// An isolated installed-panel entry can be started while another Photoshop session
// has the normal listener in use. Both entries trust this installation's CEP proof.
import { join } from 'node:path';
import { readFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createHash, createHmac, randomBytes } from 'node:crypto';
const home=join(process.env.LOCALAPPDATA,'PSWB-ImagePanel');
const directory=join(home,'platform-trial');
const runtime=join(process.env.LOCALAPPDATA,'Programs','PSWB ImagePanel','runtime');
const load=name=>import(pathToFileURL(join(runtime,name)).href);
const {createWorkbench}=await load('server.mjs');
const {createPlatformPanel}=await load('lib/platform-panel.mjs');
const {remoteAccounts}=await load('lib/accounts.mjs');
const {createPanelLogin}=await load('lib/panel-account.mjs');
const {protectWindows}=await load('lib/settings.mjs');
const {platformUrl}=JSON.parse(await readFile(join(home,'distribution.json'),'utf8'));
const expected=process.env.PSWB_EXPECTED_PLATFORM_URL||'';
if(expected && platformUrl!==expected) throw Error('Unexpected platform URL.');
const key=await readFile(join(home,'data','panel-instance.key'));
if(key.length!==32) throw Error('Invalid installation identity.');
const nonce=randomBytes(16).toString('hex');
let existing;
try {
  existing=await fetch('http://127.0.0.1:43733/health?nonce='+nonce,{redirect:'error',signal:AbortSignal.timeout(1800)});
} catch(error) { if(error.cause?.code!=='ECONNREFUSED') throw Error('The local trial port did not respond.'); }
if(existing) {
  const info=await existing.json();
  const fingerprint=createHash('sha256').update(directory).digest('hex').slice(0,18);
  if(info.product!=='pswb-imagepanel' || info.fingerprint!==fingerprint ||
      info.proof!==createHmac('sha256',key).update(nonce).digest('hex')) throw Error('Unexpected local trial service.');
  console.log('WD trial panel is already running.');
  process.exit(0);
}
await mkdir(directory,{recursive:true});
process.env.PSWB_PS_WORK_DIR=join(directory,'bridge');
const platform=createPlatformPanel(platformUrl,remoteAccounts(platformUrl));
if(process.argv.includes('--remember-trial')) {
  const trialUser=process.env.PSWB_TRIAL_USER||'';
  if(!/^wd\.[a-z0-9][a-z0-9-]{1,25}$/.test(trialUser)) throw Error('Set PSWB_TRIAL_USER to the local trial account name.');
  const stored=JSON.parse(await readFile(join(home,'platform-access',trialUser+'.json'),'utf8'));
  const account=await createPanelLogin(directory,platformUrl,platform.accounts).signIn('login',{
    username:stored.username,password:await protectWindows('unprotect',stored.secret),remember:true,autoLogin:true
  });
  await platform.accounts.logout(account.signed.token);
}
const service=createWorkbench({dataDirectory:directory,accountUrl:platformUrl,accounts:platform.accounts,
  panel:{key,platform,trial:true,serviceLabel:'WD 平台试用 · 独立登录'}});
service.listen(43733,'127.0.0.1');

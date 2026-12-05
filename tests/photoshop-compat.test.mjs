import assert from 'node:assert/strict';
import { panelHeaders } from './fixtures/panel-launch.mjs';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import test from 'node:test';
import { createWorkbench } from '../server.mjs';
import { photoshopProgId, selectPhotoshop, snapshotHost } from '../lib/photoshop.mjs';

test('Windows discovery and dispatch exclude another owner sharing the desktop', {skip:process.platform !== 'win32'}, async t => {
  const run = promisify(execFile);
  const source = await readFile(new URL('../lib/photoshop.mjs',import.meta.url),'utf8');
  function transportPart(name) {
    const first = source.indexOf('const ' + name + ' = [');
    const end = source.indexOf('\n\n',first);
    assert.ok(first >= 0 && end > first);
    return vm.runInNewContext(source.slice(first,end) + '\n' + name);
  }
  const discovery = transportPart('discoverCommand');
  const rows = discovery.slice(0,discovery.indexOf('$hk='));
  assert.match(rows,/SessionId=.*\$session/);
  // Query only this helper's own WMI object. Other owners and denied lookups
  // are synthetic; no other Windows account or Photoshop process is inspected.
  const fixture = [
    'function Get-WmiObject($Class,$Filter) {',
    '  if ($Filter -ne ("Name=\'Photoshop.exe\' AND SessionId="+(Get-Process -Id $PID).SessionId)) {throw "wrong session filter"}',
    '  $self=[wmi]("Win32_Process.Handle=\'"+$PID+"\'")',
    '  $self',
    '  foreach ($other in @("foreign","denied")) {',
    '    $row=[pscustomobject]@{ProcessId=17;ExecutablePath=$null;Simulated=$other}',
    '    $row | Add-Member ScriptMethod GetOwnerSid {if ($this.Simulated -eq "denied") {throw "denied"}; @{ReturnValue=0;Sid="S-1-0-0"}}',
    '    $row',
    '  }',
    '}',
    rows,
    'if ($rows.Count -ne 1 -or $rows[0].pid -ne $PID -or $rows[0].owner -ne $identity.User.Value) {throw "wrong owner"}',
    '"own-process-only"'
  ].join('\n');
  const system = join(process.env.SystemRoot,'System32');
  const powershell = join(system,'WindowsPowerShell','v1.0','powershell.exe');
  const own = await run(powershell,['-NoProfile','-NonInteractive','-Command',fixture],{windowsHide:true,timeout:15000});
  assert.match(own.stdout,/own-process-only/);

  const bridge = transportPart('bridge');
  const fn = bridge.slice(bridge.indexOf('Function TargetIsRunning()'),bridge.indexOf('End Function') + 'End Function'.length);
  assert.match(fn,/SessionId=.*PSWB_PS_SESSION/);
  assert.equal((bridge.match(/If Not TargetIsRunning\(\) Then WScript.Quit 21/g) || []).length,2);
  assert.ok(bridge.indexOf('If otherOwner Then') < bridge.indexOf('result = app.DoJavaScript'));
  // Substitute only the WMI row collection. Execute the production comparison
  // in Windows Script Host with no Photoshop, COM attachment, JSX or network.
  const compare = fn.replace(/  Set processes = wmi\.ExecQuery\([^\r\n]*\)/,'  processes = rows');
  assert.notEqual(compare,fn);
  const vbs = [
    'Option Explicit', 'Dim env, rows, otherOwner, own, foreign, duplicate, denied',
    'Set env = CreateObject("WScript.Shell").Environment("PROCESS")',
    'env("PSWB_PS_OWNER") = "S-own"', 'env("PSWB_PS_PID") = "42"',
    'env("PSWB_PS_START") = "abc"', 'env("PSWB_PS_EXE") = "C:\\fake\\Photoshop.exe"',
    'Class ProcessFixture', '  Public ProcessId, ExecutablePath, CreationDate, Owner, Code',
    '  Public Function GetOwnerSid(ByRef value)', '    value = Owner', '    GetOwnerSid = Code',
    '  End Function', 'End Class',
    'Function MakeProc(pid, sid, rc)', '  Dim p', '  Set p = New ProcessFixture',
    '  p.ProcessId=pid', '  p.Owner=sid', '  p.Code=rc', '  p.CreationDate="abc"',
    '  p.ExecutablePath=env("PSWB_PS_EXE")', '  Set MakeProc=p', 'End Function',
    compare,
    'Set own=MakeProc(42,"S-own",0)', 'Set foreign=MakeProc(43,"S-other",0)',
    'Set denied=MakeProc(44,"",2)', 'denied.ExecutablePath=Null',
    'Set duplicate=MakeProc(45,"S-own",0)',
    'rows=Array(own,foreign,denied)', 'If Not TargetIsRunning() Or Not otherOwner Then WScript.Quit 1',
    'rows=Array(foreign,denied)', 'If TargetIsRunning() Then WScript.Quit 2',
    'rows=Array(own,duplicate)', 'If TargetIsRunning() Then WScript.Quit 3',
    'rows=Array(own)', 'otherOwner=False', 'If Not TargetIsRunning() Or otherOwner Then WScript.Quit 4',
    'own.CreationDate="new"', 'If TargetIsRunning() Then WScript.Quit 5',
    'WScript.Echo "owner-and-incarnation-checked"'
  ].join('\r\n');
  const work = fileURLToPath(new URL('../work/',import.meta.url));
  await mkdir(work,{recursive:true});
  const dir=await mkdtemp(join(work,'host-owner-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sample = join(dir,'owner-simulation.vbs');
  await writeFile(sample,vbs,'ascii');
  const checked=await run(join(system,'cscript.exe'),['//NoLogo',sample],{windowsHide:true,timeout:10000});
  assert.match(checked.stdout,/owner-and-incarnation-checked/);

  const profileGuard = bridge.slice(bridge.indexOf('If otherOwner Then'),bridge.indexOf('jsx = Replace'));
  const profileFixture = [
    'Option Explicit','Dim otherOwner,app,env,shell', 'otherOwner=True',
    'Set shell=CreateObject("WScript.Shell")','Set env=shell.Environment("PROCESS")',
    'env("PSWB_PS_ACCOUNT")="SYNTHETIC\\current"',
    'Class MockApplication', '  Public Function DoJavaScript(script)',
    '    If script="Folder.userData.fsName" Then',
    '      If WScript.Arguments.Item(0)="profile" Then DoJavaScript="X:\\wrong-profile" Else DoJavaScript=shell.SpecialFolders("AppData")',
    '    ElseIf InStr(script,"USERDOMAIN")>0 Then',
    '      If WScript.Arguments.Item(0)="account" Then DoJavaScript="SYNTHETIC\\other" Else DoJavaScript=env("PSWB_PS_ACCOUNT")',
    '    Else', '      WScript.Quit 9', '    End If', '  End Function','End Class',
    'Set app=New MockApplication',profileGuard,'WScript.Echo "same-profile-and-account"'
  ].join('\r\n');
  await writeFile(sample,profileFixture,'ascii');
  const cscript=join(system,'cscript.exe');
  for (const changed of ['profile','account']) {
    await assert.rejects(run(cscript,['//NoLogo',sample,changed],{windowsHide:true,timeout:10000}),{code:21});
  }
  const ownProfile=await run(cscript,['//NoLogo',sample,'own'],{windowsHide:true,timeout:10000});
  assert.match(ownProfile.stdout,/same-profile-and-account/);
});

test('COM discovery matches executable paths, prefers a versioned registration and rejects a recycled PID', () => {
  const old = 'C:\\Studio Apps\\Old\\Photoshop.exe', current = 'D:\\Studio Apps\\Current\\Photoshop.exe';
  const servers = [
    { alias: 'Photoshop.Application', command: old + ' /Automation' },
    { alias: 'Photoshop.Application.200.1', command: old + ' /Automation' },
    { alias: 'Photoshop.Application.456', command: '"' + current + '" /Automation' },
    { alias: 'Photoshop.Application.123', command: old + ' /Automation' },
  ];
  assert.equal(photoshopProgId(current.toUpperCase(), servers), 'Photoshop.Application.456');
  assert.equal(photoshopProgId(old, servers), 'Photoshop.Application.123');
  assert.equal(photoshopProgId(old, servers.slice(0, 1)), 'Photoshop.Application');
  assert.equal(photoshopProgId(current, servers.slice(0, 2)), undefined);
  assert.equal(photoshopProgId(old, [{ ...servers[0], command: old + '.bak /Automation' }]), undefined);
  const processes = [20, 21, 22, 23, 24, 25, 26, 27, 28].map((major, i) =>
    ({ pid: 100 + i, major, processStart: 'first', progId: 'Photoshop.Application.' + (5000 + i) }));
  for (const p of processes) {
    assert.equal(selectPhotoshop(processes, {major:p.major, expectedPid:p.pid, processStart:'first'}), p);
    assert.throws(() => selectPhotoshop(processes, {major:p.major, expectedPid:p.pid, processStart:'prior'}), {code:'photoshop_restarted'});
  }
  for (const major of [19, 29, 20.5, '20']) assert.throws(() => selectPhotoshop(processes, {major}), {code:'photoshop_version'});
});

test('a second installation of the same version does not invalidate a pinned task', () => {
  const source = { major: 27, pid: 10, processStart: 'one', exe: 'C:\\Apps\\PS\\Photoshop.exe', progId: 'Photoshop.Application.1' };
  const second = { major: 27, pid: 20, processStart: 'two', exe: 'D:\\Apps\\PS\\Photoshop.exe', progId: 'Photoshop.Application.2' };
  const target = { major: 27, expectedPid: source.pid, processStart: source.processStart };
  assert.equal(selectPhotoshop([second, source], target), source);
  assert.throws(() => selectPhotoshop([second, source], { major: 27 }), { code: 'photoshop_ambiguous' });
  for (const exe of [source.exe.toUpperCase(), undefined]) {
    assert.throws(() => selectPhotoshop([{ ...second, exe }, source], target), { code: 'photoshop_ambiguous' });
  }
});

test('a panel version alone cannot supply the missing source identity of a saved snapshot', () => {
  for (const major of [undefined, 20, 28]) {
    assert.throws(() => snapshotHost({ documentId: 2 }, major), { code: 'photoshop_missing_host' });
  }
  assert.deepEqual(snapshotHost({ pid: 42 }, 21), { expectedPid: 42, processStart: undefined, major: 21 });
  assert.equal(snapshotHost({ major: 21 }, 21).major, 21);
  assert.throws(() => snapshotHost({ major: 21 }, 27), { code: 'photoshop_version' });
});

test('host identity on panel requests survives settings, references, capture, history and output operations', async t => {
  const work = fileURLToPath(new URL('../work/', import.meta.url));
  await mkdir(work, {recursive:true});
  const dataDirectory = await mkdtemp(join(work, 'host-routing-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=', 'base64');
  const calls = [];
  const doc = major => ({ id: 7, layerId: 2, historyId:17, pid: 5000 + major, processStart: '20261120000102.123456-480', name: 'Sample.psd' });
  const photoshop = {
    async photoshopStatus({major}) { return { connected:true, version:major + '.0', document:doc(major), hasSelection:true }; },
    async choosePhotoshopFolder({major}) { return {folder:'C:\\' + major}; },
    async editPhotoshopPrompt({major}) { return {text:String(major)}; },
    async capturePhotoshop({major, directory, scope, expectedTarget}) {
      assert.equal(expectedTarget.pid, 5000 + major);
      assert.equal(expectedTarget.processStart, doc(major).processStart);
      assert.equal(expectedTarget.historyId,17);
      const inputPath = join(directory, 'preview.png');
      await writeFile(inputPath, png);
      return { inputPath, pid:expectedTarget.pid, major, documentId:7, scope };
    },
    async applyPhotoshop({major, snapshot}) { calls.push([major, Boolean(snapshot)]); },
    async placeSavedOutput({target,major}) {
      assert.equal(target.pid,doc(major).pid);
      assert.equal(target.historyId,17);
      return {documentId:target.documentId,layerId:11};
    },
  };
  const server = createWorkbench({dataDirectory, photoshop, panel:{key:Buffer.alloc(32)},
    protector: async (_op, value) => value, adapters:{generateImage:async () => ({bytes:png})}});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDirectory, {recursive:true, force:true});
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  async function request(major, url, body, status = 200, method = body === undefined ? 'GET' : 'POST') {
    const headers = {...panelHeaders, origin, cookie, 'Content-Type':'application/json', 'x-pswb-preset':'1'};
    if (major !== undefined) headers['x-pswb-host'] = String(major);
    const res = await fetch(origin + url, {method, headers, body:JSON.stringify(body)});
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    const reply = await res.json();
    assert.equal(res.status, status, JSON.stringify(reply));
    return reply;
  }
  await request(20, '/api/account/register', {username:'test-matrix', password:'local-fixture-secret'});
  await request(20, '/api/settings', {image:{model:'example', baseUrl:'https://example.invalid', key:'fixture'}}, 200, 'PUT');
  for (let major = 20; major <= 28; major++) {
    await t.test('Photoshop ' + major + '.x host parameters', async () => {
      const state = await request(major, '/api/photoshop/check', {major});
      assert.equal(state.document.pid, doc(major).pid);
      assert.equal((await request(major, '/api/account/folder-picker', {})).folder, 'C:\\' + major);
      assert.equal((await request(major, '/api/photoshop/prompt-editor', {text:'1'})).text, String(major));
      const expectedTarget = {documentId:7, layerId:2, pid:doc(major).pid, processStart:doc(major).processStart};
      const ref = await request(major, '/api/photoshop/reference', {scope:'layer', expectedTarget});
      assert.equal(ref.file.data, png.toString('base64'));
      const crop=await request(major,'/api/photoshop/reference',{scope:'layerSelection',expectedTarget});
      assert.equal(crop.scope,'layerSelection');
      assert.match(crop.file.name,/选区矩形/);
      await request(major, '/api/photoshop/reference', {scope:'layer',expectedTarget:{...expectedTarget,historyId:16}}, 409);
      const {job} = await request(major, '/api/jobs', {action:'generate', prompt:'test', hostMajor:major}, 202);
      for (let n=0; n<60; n++) {
        const list = await request(major, '/api/jobs');
        if (list.jobs.find(item => item.id === job.id)?.canApply) break;
        await delay(15);
      }
      const otherMajor = major === 28 ? 20 : 28;
      const prefix = '/api/jobs/' + job.id;
      const before = calls.length;
      await request(major,prefix+'/place',{index:0,expectedTarget},400);
      await request(major,prefix+'/place',{index:0,expectedTarget:{...expectedTarget,historyId:16}},409);
      assert.deepEqual(await request(major,prefix+'/place',{index:0,expectedTarget:{...expectedTarget,historyId:17}}),{documentId:7,layerId:11});
      await request(otherMajor, prefix + '/apply', {major:otherMajor}, 409);
      await request(otherMajor, prefix + '/apply', {major}, 409);
      await request(undefined, prefix + '/apply', {}, 400);
      assert.equal(calls.length, before);
      await request(otherMajor, prefix + '/open', {index:0, major:otherMajor});
      assert.equal((await request(major, prefix + '/apply', {major})).job.status, 'applied');
      assert.deepEqual(calls.slice(before), [[otherMajor, false], [major, false]]);
    });
  }
  for (const major of [20, 24, 28]) assert.equal((await request(major, '/api/state')).photoshop.document.pid, doc(major).pid);
  assert.equal((await request(undefined, '/api/state')).photoshop.connected, false);
  await request(21, '/api/photoshop/check', {major:27}, 409);
  for (const invalid of [19, 29, '21.0', '020']) await request(invalid, '/api/state', undefined, 400);
});

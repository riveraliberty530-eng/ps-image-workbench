import { execFile as spawnFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { semanticMasks, semanticRepairRegions, semanticEditMask, semanticLineworkPatch, semanticSubstratePng,
  semanticCleanEdges } from './semantic-split.mjs';
import { alignRepeatingBackground } from './repeating-background.mjs';
import { pngChunk } from './images.mjs';
import { supportedPhotoshop } from './photoshop-versions.mjs';
import { validateAgentInspection, validateAgentStep } from './ps-agent-tools.mjs';
import { embeddedFamily, validateEmbeddedStep } from './embedded/catalog.mjs';

const execFile = promisify(spawnFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const sourceFile = new URL('./ps-host.jsx', import.meta.url);
const maxImageBytes = 64 * 1024 * 1024;
const systemDirectory = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
let queue = Promise.resolve();
const uncertainProcesses = new Set();
let lastDiscovery;

// The Windows COM transport uses a UTF-16 result file because WScript's
// console codepage cannot carry Chinese Photoshop document and layer names.
const bridge = [
  'Option Explicit',
  'On Error Resume Next',
  'Dim shell, env, app, jsx, resultPath, scriptPath, result, fso, output, wmi, psVersion, appExe, otherOwner',
  'Set shell = CreateObject("WScript.Shell")',
  'Set env = shell.Environment("PROCESS")',
  'scriptPath = env("PSWB_JSX_PATH")',
  'resultPath = env("PSWB_RESULT_PATH")',
  'Set fso = CreateObject("Scripting.FileSystemObject")',
  'Set wmi = GetObject("winmgmts:")',
  'Function TargetIsRunning()',
  '  On Error Resume Next',
  '  Dim processes, proc, matches, found, sid, rc',
  '  TargetIsRunning = False',
  '  Set processes = wmi.ExecQuery("SELECT * FROM Win32_Process WHERE Name=\'Photoshop.exe\' AND SessionId=" & env("PSWB_PS_SESSION"))',
  '  If Err.Number <> 0 Then Exit Function',
  '  matches = 0',
  '  found = False',
  '  For Each proc In processes',
  '    sid = ""',
  '    Err.Clear',
  '    rc = proc.GetOwnerSid(sid)',
  '    If IsNull(sid) Then sid = ""',
  '    If Err.Number <> 0 Or rc <> 0 Or LCase(sid) <> LCase(env("PSWB_PS_OWNER")) Then',
  '      otherOwner = True',
  '      Err.Clear',
  '    Else',
  '      If IsNull(proc.ExecutablePath) Then Exit Function',
  '      If LCase(CStr(proc.ExecutablePath)) = LCase(env("PSWB_PS_EXE")) Then',
  '        matches = matches + 1',
  '        If CStr(proc.ProcessId) = env("PSWB_PS_PID") And CStr(proc.CreationDate) = env("PSWB_PS_START") Then found = True',
  '      End If',
  '    End If',
  '  Next',
  '  If Err.Number = 0 Then TargetIsRunning = found And matches = 1',
  'End Function',
  'If Not TargetIsRunning() Then WScript.Quit 21',
  'Err.Clear',
  'Set app = GetObject(, env("PSWB_PS_PROGID"))',
  'If Err.Number <> 0 Or Not IsObject(app) Then',
  '  Err.Clear',
  '  Set app = CreateObject(env("PSWB_PS_PROGID"))',
  'End If',
  'If Err.Number <> 0 Or Not IsObject(app) Then',
  '  WScript.Quit 21',
  'End If',
  'Err.Clear',
  'psVersion = Split(CStr(app.Version), ".")',
  'appExe = fso.BuildPath(CStr(app.Path), "Photoshop.exe")',
  'If Err.Number <> 0 Then WScript.Quit 21',
  'If psVersion(0) <> env("PSWB_PS_MAJOR") Then WScript.Quit 21',
  'If LCase(appExe) <> LCase(env("PSWB_PS_EXE")) Then WScript.Quit 21',
  'If Not TargetIsRunning() Then WScript.Quit 21',
  // A run-as account can share the desktop session and registered EXE.
  // Check the attached application's own profile before sending any project JSX.
  'If otherOwner Then',
  '  Err.Clear',
  '  Dim appProfile, appAccount',
  '  appProfile = app.DoJavaScript("Folder.userData.fsName")',
  '  appAccount = app.DoJavaScript("$.getenv(\'USERDOMAIN\')+String.fromCharCode(92)+$.getenv(\'USERNAME\')")',
  '  If Err.Number <> 0 Then WScript.Quit 21',
  '  If LCase(CStr(appProfile)) <> LCase(CStr(shell.SpecialFolders("AppData"))) Then WScript.Quit 21',
  '  If LCase(CStr(appAccount)) <> LCase(env("PSWB_PS_ACCOUNT")) Then WScript.Quit 21',
  'End If',
  'jsx = Replace(scriptPath, "\\", "\\\\")',
  'jsx = Replace(jsx, Chr(39), "\\" & Chr(39))',
  'Err.Clear',
  'result = app.DoJavaScript("$.evalFile(" & Chr(39) & jsx & Chr(39) & ")")',
  'If Err.Number <> 0 Then WScript.Quit 22',
  'Set output = fso.CreateTextFile(resultPath, True, True)',
  'output.Write CStr(result)',
  'output.Close',
  'If Err.Number <> 0 Then WScript.Quit 23'
].join('\r\n');

function fail(message, code, unknown = false) {
  const error = new Error(message);
  error.code = code;
  if (unknown) error.unknown = true;
  return error;
}

function serialize(run) {
  const operation = queue.then(run);
  queue = operation.catch(() => {});
  return operation;
}

function jsxLiteral(value) {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

// Read the actual 64-bit registration. ProgID suffixes are not Photoshop versions.
const discoverCommand = [
  "$ErrorActionPreference='Stop'",
  '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
  '$session=(Get-Process -Id $PID).SessionId',
  '$identity=[Security.Principal.WindowsIdentity]::GetCurrent()',
  '$rows=@(foreach ($p in (Get-WmiObject Win32_Process -Filter ("Name=\'Photoshop.exe\' AND SessionId="+$session))) {',
  '  try { $owner=$p.GetOwnerSid() } catch { continue }',
  '  if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $identity.User.Value) { continue }',
  '  $exe=$p.ExecutablePath',
  '  if (!$exe) { throw "Cannot identify Photoshop in this Windows session" }',
  '  $major=[Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductMajorPart',
  '  [pscustomobject]@{ pid=$p.ProcessId; major=$major; exe=$exe; session=$session; owner=$owner.Sid; account=$identity.Name; processStart=$p.CreationDate }',
  '})',
  '$hk=[Microsoft.Win32.Registry]::ClassesRoot',
  '$servers=@(foreach ($alias in $hk.GetSubKeyNames()) {',
  "  if ($alias -notmatch '^Photoshop\\.Application(?:\\.\\d+)*$') { continue }",
  '  $clsid=$hk.OpenSubKey($alias+"\\CLSID"); if (!$clsid) { continue }',
  '  $server=$hk.OpenSubKey("CLSID\\"+$clsid.GetValue("")+"\\LocalServer32"); if (!$server) { continue }',
  '  [pscustomobject]@{ alias=$alias; command=[Environment]::ExpandEnvironmentVariables([string]$server.GetValue("")) }',
  '})',
  'ConvertTo-Json -InputObject @{processes=$rows; servers=$servers} -Depth 3 -Compress'
].join('\n');

export function photoshopProgId(exe, servers) {
  const executable = path.win32.normalize(exe).toLowerCase();
  const matching = servers.filter(({ command }) => {
    const match = /^\s*(?:"([^"]+\.exe)"|([^"\r\n]+?\.exe))(?=\s|$)/i.exec(command);
    return match && path.win32.normalize(match[1] || match[2]).toLowerCase() === executable;
  });
  // Dotted aliases such as .200.1 can share a CLSID with another installation.
  return matching.find(({ alias }) => /^Photoshop\.Application\.\d+$/i.test(alias))?.alias ??
    matching.find(({ alias }) => /^Photoshop\.Application$/i.test(alias))?.alias ??
    matching.find(({ alias }) => /^Photoshop\.Application(?:\.\d+)+$/i.test(alias))?.alias;
}

export function selectPhotoshop(processes, { expectedPid, processStart, major } = {}) {
  if (major !== undefined && !supportedPhotoshop(major)) throw fail('此面板支持 Photoshop 20.x–28.x。', 'photoshop_version');
  if (!processes.length) throw fail('请先打开支持旧版扩展的 Photoshop（20.x–28.x）。', 'photoshop_not_running');
  let candidates = processes;
  if (expectedPid !== undefined) {
    const pinned = processes.find(item => item.pid === expectedPid);
    if (!pinned || (processStart !== undefined && pinned.processStart !== processStart)) {
      throw fail('原 Photoshop 进程已关闭或重启，请重新读取文档或选区。', 'photoshop_restarted');
    }
    if (major !== undefined && pinned.major !== major) {
      throw fail('目标 Photoshop 进程与面板版本不一致，请重新检查当前文档。', 'photoshop_version');
    }
    // COM can distinguish registered installations, but not two instances of
    // the same executable. A pinned capture already identifies its installation.
    const executable = pinned.exe && path.win32.normalize(pinned.exe).toLowerCase();
    candidates = processes.filter(item => item.major === pinned.major &&
      (!executable || !item.exe || path.win32.normalize(item.exe).toLowerCase() === executable));
  } else if (major !== undefined) {
    candidates = processes.filter(item => item.major === major);
    if (!candidates.length) throw fail('请打开面板对应的 Photoshop 版本。', 'photoshop_not_running');
  }
  if (candidates.length !== 1) {
    throw fail('检测到多个 Photoshop，请从目标版本的面板读取选区，并确保该版本只有一个进程。', 'photoshop_ambiguous');
  }
  const target = candidates[0];
  if (!supportedPhotoshop(target.major)) throw fail('此面板支持 Photoshop 20.x–28.x。', 'photoshop_version');
  if (!target.progId) throw fail('当前 Photoshop 的 COM 注册路径与运行程序不匹配。请检查该版本安装。', 'photoshop_com_unavailable');
  return target;
}

async function runningPhotoshop(options) {
  if (process.platform !== 'win32') {
    throw fail('此工作台的 Photoshop 连接需要 Windows。', 'photoshop_windows_required');
  }
  // Follow-up calls already pin a specific process incarnation. The COM bridge
  // still verifies its PID, start time, session, executable and Photoshop version
  // on every call, and the host checks the document, active layer and history.
  const cached = lastDiscovery?.host;
  if (cached && options.expectedPid === cached.pid && options.processStart === cached.processStart &&
      (options.major === undefined || options.major === cached.major) && Date.now() < lastDiscovery.expires) {
    return cached;
  }
  const powershell = path.join(systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', discoverCommand],
    { windowsHide: true, timeout: 8000 });
  const { processes, servers } = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  const host = selectPhotoshop(processes.map(p => ({ ...p, progId: photoshopProgId(p.exe, servers) })), options);
  lastDiscovery = {host, expires:Date.now() + 30000};
  return host;
}

function decodeResult(buffer) {
  if (buffer[0] !== 255 || buffer[1] !== 254) {
    throw fail('Photoshop 返回了无法读取的结果。', 'photoshop_invalid_result');
  }
  return JSON.parse(buffer.subarray(2).toString('utf16le'));
}

async function runHost(request, { mutating = false, expectedPid, processStart, major, short = false, interactive = false, maskBytes } = {}) {
  const target = await runningPhotoshop({ expectedPid, processStart, major });
  const { pid } = target;
  const processKey = pid + '/' + target.processStart;
  if (mutating && uncertainProcesses.has(processKey)) {
    throw fail('前一次 Photoshop 操作结果未确认。检查画布后重启 Photoshop，再提交新操作。', 'photoshop_unknown', true);
  }

  const base = path.resolve(process.env.PSWB_PS_WORK_DIR || path.join(root, 'work', 'photoshop-bridge'));
  await mkdir(base, { recursive: true });
  const temp = await mkdtemp(path.join(base, 'com-'));
  const jsxPath = path.join(temp, 'workbench.jsx');
  const vbsPath = path.join(temp, 'bridge.vbs');
  const resultPath = path.join(temp, 'result.txt');
  // Photoshop can return the user's existing, unsaved document when app.open
  // receives its filename. The JSX will only open and close our private copy.
  const privateMaskPath = maskBytes ? path.join(temp, 'selection.png') : null;
  const privateImagePath = ['open', 'splitRepairPreview'].includes(request.action) ?
    path.join(temp, 'input' + path.extname(request.imagePath)) : null;
  const privateSeriesPaths = request.action === 'seriesPlace' ? request.pages.map((page,index) =>
    path.join(temp, 'page-' + (index + 1) + path.extname(page.imagePath))) : [];
  const previewPath = request.action === 'agentInspect' && request.includePreview ? path.join(temp,'preview.jpg') : null;
  const paths = [jsxPath, vbsPath, resultPath, privateMaskPath, privateImagePath, previewPath, ...privateSeriesPaths].filter(Boolean);
  try {
    try {
      if (privateMaskPath) await writeFile(privateMaskPath, maskBytes, { flag: 'wx' });
      if (privateImagePath) await copyFile(request.imagePath, privateImagePath);
      const copies = await Promise.allSettled(privateSeriesPaths.map((file,index) => copyFile(request.pages[index].imagePath,file)));
      const failedCopy = copies.find(copy => copy.status === 'rejected');
      if (failedCopy) throw failedCopy.reason;
      const host = await photoshopHostSource(request.steps);
      const hostRequest = { ...request, expectedMajor: target.major, id: randomUUID() };
      if (privateMaskPath) hostRequest.maskPath = privateMaskPath;
      if (privateImagePath) hostRequest.imagePath = privateImagePath;
      if (privateSeriesPaths.length) hostRequest.pages = request.pages.map((page,index) => ({...page,imagePath:privateSeriesPaths[index]}));
      if (previewPath) hostRequest.previewPath = previewPath;
      await writeFile(jsxPath, '\ufeff(function () {\n' + host + '\nreturn pswbRun(' +
        jsxLiteral(hostRequest) + ');\n})();', 'utf8');
      await writeFile(vbsPath, bridge, 'ascii');
    } catch (error) {
      error.safeToRetry = true;
      throw error;
    }
    try {
      await execFile(path.join(systemDirectory, 'cscript.exe'), ['//NoLogo', vbsPath], {
        windowsHide: true,
        timeout: interactive ? 0 : short ? 15000 :
          ['semantic','layered'].includes(request.mode) ? 120000 + request.parts.length * 15000 :
          request.action==='cutout' && request.layerIds?.length ? 120000*request.layerIds.length : 120000 + privateSeriesPaths.length * 15000,
        killSignal: 'SIGKILL',
        env: { ...process.env, PSWB_JSX_PATH: jsxPath, PSWB_RESULT_PATH: resultPath, PSWB_PS_PROGID: target.progId,
          PSWB_PS_PID: String(pid), PSWB_PS_MAJOR: String(target.major), PSWB_PS_EXE: target.exe,
          PSWB_PS_START: target.processStart, PSWB_PS_SESSION: String(target.session),
          PSWB_PS_OWNER: target.owner, PSWB_PS_ACCOUNT:target.account }
      });
    } catch (error) {
      if (error.code === 21) {
        lastDiscovery = undefined;
        throw fail('无法连接所选 Photoshop。请确认对应版本已打开且处于同一 Windows 用户会话。', 'photoshop_com_unavailable');
      }
      if (mutating && typeof error.code !== 'string') {
        uncertainProcesses.add(processKey);
        throw fail('Photoshop 操作结果未确认。请检查当前画布，避免再次提交相同操作。', 'photoshop_unknown', true);
      }
      throw fail(error.killed ? 'Photoshop 响应超时。请确认当前没有阻塞对话框。' :
        'Photoshop 未能执行工作台宿主脚本。', 'photoshop_transport');
    }
    let result;
    try {
      result = decodeResult(await readFile(resultPath));
      if (typeof result.ok !== 'boolean') throw new Error('Missing result status');
    } catch {
      if (mutating) {
        uncertainProcesses.add(processKey);
        throw fail('Photoshop 返回结果不可读取。请检查画布，避免重复操作。', 'photoshop_unknown', true);
      }
      throw fail('Photoshop 返回结果不可读取。', 'photoshop_invalid_result');
    }
    if (!result.ok) {
      if (result.uncertain) uncertainProcesses.add(processKey);
      const error = fail(result.error || 'Photoshop 操作失败。', result.code || 'photoshop_failed', result.uncertain);
      error.safeToRetry = result.rolledBack === true || result.code === 'photoshop_target_changed';
      throw error;
    }
    if (previewPath && result.value.previewReady) {
      result.value.preview = {mimeType:'image/jpeg', data:(await safeRead(previewPath)).toString('base64')};
      delete result.value.previewReady;
    }
    return { ...result.value, pid, major: target.major, processStart: target.processStart };
  } finally {
    await Promise.all(paths.map(file => unlink(file).catch(() => {})));
    await rmdir(temp).catch(() => {});
  }
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function prediction(left, above, upperLeft) {
  const estimate = left + above - upperLeft;
  const leftDistance = Math.abs(estimate - left);
  const aboveDistance = Math.abs(estimate - above);
  const diagonalDistance = Math.abs(estimate - upperLeft);
  if (leftDistance <= aboveDistance && leftDistance <= diagonalDistance) return left;
  return aboveDistance <= diagonalDistance ? above : upperLeft;
}

function visitPhotoshopPng(bytes, begin, visitRow) {
  if (!bytes.subarray(0, 8).equals(pngSignature) || bytes.length > maxImageBytes) {
    throw fail('Photoshop 快照缺少有效的 PNG 数据。', 'photoshop_invalid_snapshot');
  }
  let header;
  let palette;
  let transparency;
  const compressed = [];
  for (let position = 8; position + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(position);
    const end = position + 12 + length;
    if (end > bytes.length) throw fail('Photoshop 快照文件不完整。', 'photoshop_invalid_snapshot');
    const type = bytes.toString('ascii', position + 4, position + 8);
    const chunk = bytes.subarray(position + 8, end - 4);
    if (type === 'IHDR') header = chunk;
    if (type === 'PLTE') palette = chunk;
    if (type === 'tRNS') transparency = chunk;
    if (type === 'IDAT') compressed.push(chunk);
    if (type === 'IEND') break;
    position = end;
  }
  if (header?.length !== 13 || !compressed.length || header[8] !== 8 || header[12] !== 0) {
    throw fail('Photoshop 快照必须是 8 位、非隔行 PNG。', 'photoshop_invalid_snapshot');
  }
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const channels = [1, 0, 3, 1, 2, 0, 4][header[9]];
  const stride = width * channels;
  const inflatedSize = (stride + 1) * height;
  // Bound allocations even if Photoshop produced a very large canvas.
  if (!width || !height || !channels || inflatedSize > 256 * 1024 * 1024) {
    throw fail('Photoshop 快照尺寸太大，请缩小范围后再试。', 'photoshop_snapshot_too_large');
  }
  begin({ header, palette, transparency, width, height });
  const raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: inflatedSize });
  if (raw.length !== inflatedSize) throw fail('Photoshop 快照像素行不完整。', 'photoshop_invalid_snapshot');
  let above = Buffer.alloc(stride);
  let row = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const offset = y * (stride + 1);
    const filter = raw[offset];
    if (filter > 4) throw fail('Photoshop 快照使用了无效的 PNG 滤波。', 'photoshop_invalid_snapshot');
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const upperLeft = x >= channels ? above[x - channels] : 0;
      let add = 0;
      if (filter === 1) add = left;
      if (filter === 2) add = above[x];
      if (filter === 3) add = Math.floor((left + above[x]) / 2);
      if (filter === 4) add = prediction(left, above[x], upperLeft);
      row[x] = raw[offset + 1 + x] + add;
    }
    visitRow(row, y);
    [above, row] = [row, above];
  }
}

/** Hash decoded PNG pixels while ignoring timestamps, XMP, and compression. */
export function photoshopPixelHash(bytes) {
  const digest = createHash('sha256');
  visitPhotoshopPng(bytes, ({ header, palette, transparency }) => {
    digest.update(header);
    if (palette) digest.update(palette);
    if (transparency) digest.update(transparency);
  }, row => digest.update(row));
  return digest.digest('hex');
}

export function splitPreview(bytes) {
  let width, height, rgba, channels, transparent;
  visitPhotoshopPng(bytes, png => {
    ({width, height} = png);
    if (![2, 6].includes(png.header[9]) || width * height > 4100000) throw fail('拆分预览图格式或尺寸异常。', 'photoshop_invalid_snapshot');
    channels = png.header[9] === 6 ? 4 : 3;
    transparent = channels === 3 && png.transparency?.length === 6 ?
      [0, 2, 4].map(i => png.transparency.readUInt16BE(i)) : null;
    rgba = Buffer.alloc(width * height * 4);
  }, (row, y) => {
    if (channels === 4) { row.copy(rgba, y * width * 4); return; }
    for (let x = 0; x < width; x++) {
      const i = x * 3, dest = (y * width + x) * 4;
      rgba[dest] = row[i]; rgba[dest + 1] = row[i + 1]; rgba[dest + 2] = row[i + 2];
      rgba[dest + 3] = transparent && row[i] === transparent[0] && row[i+1] === transparent[1] && row[i+2] === transparent[2] ? 0 : 255;
    }
  });
  return {rgba, width, height};
}

// Use alpha mass projections so a stray near-transparent pixel cannot stretch a card.
// The returned box describes the visible ink within the full embedded image canvas.
export function generatedAlphaBox(bytes) {
  let xs,ys,alphaAt,total=0,clear=0;
  visitPhotoshopPng(bytes,({width,height,header,transparency})=>{
    xs=new Float64Array(width); ys=new Float64Array(height);
    switch (header[9]) {
      case 6: alphaAt=(row,x)=>row[x*4+3]; break;
      case 4: alphaAt=(row,x)=>row[x*2+1]; break;
      case 3: alphaAt=(row,x)=>transparency?.[row[x]] ?? 255; break;
      default: throw new Error('元素图没有 Alpha 通道，请使用支持真实透明 PNG 的图像编辑模型。');
    }
  },(row,y)=>{
    for(let x=0;x<xs.length;x++){
      const a=alphaAt(row,x);
      if(a===0) clear++;
      if(a>=16){ xs[x]+=a; ys[y]+=a; total+=a; }
    }
  });
  if (!clear || !total) throw new Error('元素图完全不透明或为空，无法生成可移动的透明图层。');
  function range(bins) {
    const trim=total*0.00025;
    let left=0,right=bins.length,sum=0;
    while(sum+bins[left]<=trim) sum+=bins[left++];
    sum=0;
    while(sum+bins[right-1]<=trim) sum+=bins[--right];
    return [left/bins.length,(right-left)/bins.length];
  }
  const [left,width]=range(xs),[top,height]=range(ys);
  return [left,top,width,height];
}

function labelPng({width, height, labels}, label) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const data = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    const from = y * width, to = (width + 1) * y + 1;
    for (let x = 0; x < width; x++) if (labels[from + x] === label) data[to + x] = 255;
  }
  return Buffer.concat([pngSignature, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(data, {level: 1})), pngChunk('IEND', Buffer.alloc(0))]);
}

async function semanticLayout(snapshot, parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 24) throw fail('没有有效的元素方案。', 'photoshop_invalid_parts');
  const bytes = await safeRead(snapshot.inputPath);
  if (photoshopPixelHash(bytes) !== snapshot.pixelHash) throw fail('拆分时保存的参考图已改变，请重新拆分。', 'photoshop_source_changed');
  const preview = splitPreview(bytes);
  const masks = semanticMasks(parts, preview);
  return {preview, masks, regions:semanticRepairRegions(parts, preview, masks)};
}

export async function prepareSplitReconstruction({snapshot, parts}) {
  const {masks, regions} = await semanticLayout(snapshot, parts);
  const editMask = pixels => semanticEditMask(pixels, masks.width, masks.height);
  return {
    backgroundMask:regions.background ? editMask(regions.background) : null,
    backgroundPixels:regions.background,
    objects:regions.objects.map(({index, pixels, reuseFrom}) => {
      const sharedPrints = [], separateDetails = [];
      for (const [child, owner] of regions.parents) {
        if (owner !== index) continue;
        const shared = regions.objects.some(item => item.index === child && item.reuseFrom === index);
        (shared ? sharedPrints : separateDetails).push(parts[child].name);
      }
      return {index, mask:editMask(pixels), ...(sharedPrints.length && {sharedPrints}),
        ...(separateDetails.length && {separateDetails}),
        ...(reuseFrom !== undefined && {reuseFrom})};
    })
  };
}

// Estimate stroke weight only from the captured glyph pixels of a single Latin
// line. Ignore long horizontal strokes and do not infer slant or a font family.
export function splitLatinWeight(part, {labels,width,height}, label) {
  if (!part.text || !/^[\u0020-\u00ff]+$/.test(part.text) || !/[A-Za-z]{2}/.test(part.text)) return undefined;
  const [left,top,w,h] = part.box;
  const x0=Math.max(0,Math.floor(left*width)-8), x1=Math.min(width,Math.ceil((left+w)*width)+8);
  const y0=Math.max(0,Math.floor(top*height)-8), y1=Math.min(height,Math.ceil((top+h)*height)+8);
  let firstX=x1, lastX=x0-1, firstY=y1, lastY=y0-1, count=0;
  for (let y=y0;y<y1;y++) for (let x=x0;x<x1;x++) {
    if (labels[y*width+x] !== label) continue;
    if (x<firstX) firstX=x;
    if (x>lastX) lastX=x;
    if (y<firstY) firstY=y;
    lastY=y; count++;
  }
  const glyphHeight=lastY-firstY+1, glyphWidth=lastX-firstX+1;
  if (glyphHeight<14 || glyphWidth<glyphHeight || !count) return undefined;
  const histogram=new Uint32Array(Math.ceil(glyphHeight*.34)+1);
  let samples=0;
  for (let y=firstY+Math.round(.2*glyphHeight);y<=lastY-Math.round(.2*glyphHeight);y++) {
    let run=0;
    for (let x=firstX;x<=lastX+1;x++) {
      if (x<=lastX && labels[y*width+x]===label) { run++; continue; }
      if (run && run<histogram.length) { histogram[run]++; samples++; }
      run=0;
    }
  }
  if (samples<18) return undefined;
  let thick=0;
  for (let i=Math.ceil(.16*glyphHeight);i<histogram.length;i++) thick+=histogram[i];
  if (thick>=.65*samples && count/(glyphWidth*glyphHeight)>=.30) return 'bold';
  return undefined;
}

async function alignedRepairPreview(imagePath, inputPath, masks, host) {
  if (path.extname(imagePath).toLowerCase() === '.png') {
    const bytes = await safeRead(imagePath);
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (width * masks.height === height * masks.width && width * height <= 4100000 &&
        bytes[24] === 8 && [2,6].includes(bytes[25]) && bytes[28] === 0) return splitPreview(bytes);
  }
  // Use the installed Photoshop decoder for JPEG, WebP and colour formats
  // outside the fast path, with the same centred cover placement used in the PSD.
  await runHost({action:'splitRepairPreview', imagePath, inputPath, width:masks.width, height:masks.height}, host);
  return splitPreview(await safeRead(inputPath));
}

// Transparent pixels outside the requested patch are legitimate. A model
// returning a cutout instead of filling an opaque hole can't supply a backdrop.
export function verifyBackgroundFill(plate, width, height, needsFill) {
  let covered = 0, missing = 0;
  for (let y = 0; y < height; y++) {
    const row = Math.floor((y + .5) * plate.height / height) * plate.width;
    for (let x = 0; x < width; x++) {
      if (!needsFill(y * width + x)) continue;
      covered++;
      const column = Math.floor((x + .5) * plate.width / width);
      if (plate.rgba[(row + column) * 4 + 3] < 248) missing++;
    }
  }
  if (missing && missing >= covered * .0001) {
    throw fail('生图模型的背景补图在遮挡范围内留下了透明区域，无法生成完整底图。请使用能补全遮挡内容的图片编辑模型。', 'photoshop_incomplete_background');
  }
}

async function applySemanticSplit(snapshot, parts, major, reconstruction) {
  if (!reconstruction) throw fail('这项旧版拆分没有保存生图重构结果。请从源图或旧分层副本重新点击一键拆分。', 'photoshop_split_upgrade');
  let preview, masks, regions;
  try {
    await verifySnapshot(snapshot, major);
    ({preview, masks, regions} = await semanticLayout(snapshot, parts));
    if (reconstruction.backgroundPath && !regions.background) {
      throw fail('重构图与当前元素蒙版不一致，请重新拆分。', 'photoshop_invalid_parts');
    }
  } catch (error) {
    if (error.code?.startsWith('photoshop_')) error.safeToRetry = true;
    throw error;
  }
  const folder = await mkdtemp(path.join(path.dirname(snapshot.inputPath), 'edit-masks-'));
  const files = [];
  async function saveMask(name, labels, target) {
    const file = path.join(folder, name + '.png');
    files.push(file);
    await writeFile(file, labelPng({width:masks.width, height:masks.height, labels}, target), {flag: 'wx'});
    return file;
  }
  let uncertain = false;
  try {
    const elements = [], rendered = new Map(), skippedLinework = [];
    const assets = new Map((reconstruction.objects || []).map(item => [item.index, item.path]));
    const previews = new Map();
    let previewSequence = 0;
    async function candidate(imagePath) {
      if (!previews.has(imagePath)) {
        if (previews.size >= 2) previews.delete(previews.keys().next().value);
        const converted = path.join(folder, 'preview-' + (++previewSequence) + '.png');
        files.push(converted);
        previews.set(imagePath, await alignedRepairPreview(imagePath, converted, masks, snapshotHost(snapshot, major)));
      }
      return previews.get(imagePath);
    }
    async function savePng(name, bytes) {
      const file = path.join(folder, name + '.png');
      files.push(file);
      await writeFile(file, bytes, {flag:'wx'});
      return file;
    }
    let backdrop = reconstruction.backgroundPath;
    let backdropMask;
    if (backdrop && regions.background) {
      await verifyImportFile(backdrop);
      if (!reconstruction.originalBackgroundPath && path.extname(backdrop).toLowerCase() === '.png') {
        const [source, generated] = await Promise.all([safeRead(snapshot.inputPath), safeRead(backdrop)]);
        const editing = semanticEditMask(regions.background, masks.width, masks.height);
        const aligned = alignRepeatingBackground(source, generated, editing, splitPreview);
        if (aligned) backdrop = await savePng('aligned-background', aligned);
      }
      const cleanPlate = await candidate(backdrop);
      const refined = semanticCleanEdges(parts, preview, masks, cleanPlate);
      const refinedRegions = semanticRepairRegions(parts, preview, refined);
      if (refinedRegions.background) {
        masks = refined;
        regions = refinedRegions;
      }
      verifyBackgroundFill(cleanPlate, masks.width, masks.height, i => regions.background[i] === 1);
      backdropMask = await saveMask('repair-background', regions.background, 1);
    }
    for (const region of regions.objects) {
      const repairPath = assets.get(region.index) ?? assets.get(region.reuseFrom);
      if (!repairPath) continue;
      await verifyImportFile(repairPath);
      const pixels = region.inkRgb ? semanticLineworkPatch(region.pixels, region.inkRgb,
        await candidate(repairPath), masks.width, masks.height) : region.pixels;
      if (!pixels.includes(1)) {
        skippedLinework.push(parts[region.index].name);
        continue;
      }
      const repairMask = await saveMask('repair-' + region.index, pixels, 1);
      rendered.set(region.index, {repairPath, repairMask});
    }
    for (const owner of regions.objects) {
      const asset = rendered.get(owner.index);
      if (!asset || owner.inkRgb) continue;
      const children = regions.objects.filter(child => child.reuseFrom === owner.index && rendered.has(child.index));
      if (!children.length && !masks.elements.some(e => e.inkRgb && e.label > owner.index + 1)) continue;
      const cleaned = semanticSubstratePng(await candidate(asset.repairPath), owner.pixels, children,
        masks, masks.width, masks.height);
      if (cleaned) asset.repairPath = await savePng('substrate-' + owner.index, cleaned);
    }
    const positionByPart = new Map(masks.elements.map(({label}, position) => [label - 1, position]));
    for (const {part, label} of masks.elements) {
      const maskPath = await saveMask(label, masks.labels, label);
      const parentIndex = positionByPart.get(regions.parents.get(label - 1));
      elements.push({name: nameOf(part.name, '元素'), kind: part.kind, box: normalizedBox(part.box),
        maskPath, ...rendered.get(label - 1),
        ...(parentIndex !== undefined && {parentIndex}),
        ...(part.text && {text:part.text, color:rgbColor(part.color), fontFamily:part.fontFamily,
          fontStyle:part.fontStyle, inferredWeight:part.fontStyle ? undefined : splitLatinWeight(part, masks, label)})});
    }
    const remainder = masks.labels.includes(0) ? await saveMask(0, masks.labels, 0) : null;
    const result = await runHost({...pinned(snapshot), action:'split', mode:'semantic', parts:elements, remainder, backdrop, backdropMask,
      fullSizePreview:masks.width === snapshot.canvas[0] && masks.height === snapshot.canvas[1]},
      {...snapshotHost(snapshot, major), mutating:true});
    return {...result, reconstructedObjectCount:rendered.size, skippedLinework};
  } catch (error) {
    uncertain = error.unknown === true;
    throw error;
  } finally {
    // A Photoshop operation that outlives its bridge may still be reading masks.
    if (!uncertain) {
      await Promise.all(files.map(file => unlink(file).catch(() => {})));
      await rmdir(folder).catch(() => {});
    }
  }
}

// A standalone reference shows selected pixels. An edits API mask makes those same pixels transparent.
function selectionPng(fullMask, bounds, reference) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isSafeInteger)) {
    throw fail('选区蒙版边界无效，请重新取图。', 'photoshop_invalid_mask');
  }
  const [left, top, right, bottom] = bounds;
  const width = right - left;
  const height = bottom - top;
  const stride = 1 + width * 4;
  let rgba;
  visitPhotoshopPng(fullMask, (png) => {
    if (png.header[9] !== 0 || left < 0 || top < 0 || right > png.width || bottom > png.height ||
        width <= 0 || height <= 0 || stride * height > 256 * 1024 * 1024) {
      throw fail('选区需要有效的灰度蒙版和匹配的裁剪范围。', 'photoshop_invalid_mask');
    }
    rgba = Buffer.alloc(stride * height);
  }, (row, y) => {
    if (y < top || y >= bottom) return;
    let alphaIndex = (y - top) * stride + 4;
    for (let x = left; x < right; x++, alphaIndex += 4) rgba[alphaIndex] = reference ? row[x] : 255 - row[x];
  });
  if (reference) {
    let channels;
    let transparentRgb;
    visitPhotoshopPng(reference, (png) => {
      if (png.width !== width || png.height !== height || ![2, 6].includes(png.header[9])) {
        throw fail('参考图需要与选区尺寸一致的 RGB 图像。', 'photoshop_invalid_snapshot');
      }
      channels = png.header[9] === 6 ? 4 : 3;
      if (channels === 3 && png.transparency) {
        if (png.transparency.length !== 6) throw fail('参考图的透明色数据无效。', 'photoshop_invalid_snapshot');
        transparentRgb = [0, 2, 4].map(offset => png.transparency.readUInt16BE(offset));
      }
    }, (row, y) => {
      for (let x = 0; x < width; x++) {
        const source = x * channels;
        const dest = y * stride + 1 + x * 4;
        if (channels === 4) rgba[dest + 3] = Math.round(rgba[dest + 3] * row[source + 3] / 255);
        else if (transparentRgb && row[source] === transparentRgb[0] && row[source + 1] === transparentRgb[1] &&
            row[source + 2] === transparentRgb[2]) rgba[dest + 3] = 0;
        if (rgba[dest + 3]) row.copy(rgba, dest, source, source + 3);
      }
    });
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([pngSignature, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rgba)),
    pngChunk('IEND', Buffer.alloc(0))]);
}

export function selectionEditMask(fullMask, bounds) {
  return selectionPng(fullMask, bounds, null);
}

export function selectionReferencePng(crop, fullMask, bounds) {
  return selectionPng(fullMask, bounds, crop);
}

async function safeRead(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) {
    throw fail('工作台需要绝对文件路径。', 'photoshop_invalid_path');
  }
  const info = await stat(filename);
  if (!info.isFile() || info.size < 12 || info.size > maxImageBytes) {
    throw fail('图片为空、文件类型无效或超过 64 MB。', 'photoshop_invalid_image');
  }
  return readFile(filename);
}

async function verifyImportFile(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) {
    throw fail('工作台需要绝对文件路径。', 'photoshop_invalid_path');
  }
  const handle = await open(filename, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 12 || info.size > maxImageBytes) {
      throw fail('图片为空、文件类型无效或超过 64 MB。', 'photoshop_invalid_image');
    }
    const bytes = Buffer.alloc(12);
    await handle.read(bytes, 0, bytes.length, 0);
    const ext = path.extname(filename).toLowerCase();
    const valid = (ext === '.png' && bytes.subarray(0, 8).equals(pngSignature)) ||
      ((ext === '.jpeg' || ext === '.jpg') && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) ||
      (ext === '.webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP');
    if (!valid) throw fail('仅支持图片内容与后缀一致的 PNG、JPEG 和 WebP。', 'photoshop_invalid_image');
  } finally {
    await handle.close();
  }
}

function geometryOf(bounds) {
  return { left: bounds[0], top: bounds[1], width: bounds[2] - bounds[0], height: bounds[3] - bounds[1] };
}

function nameOf(name, fallback) {
  return typeof name === 'string' ? name.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 96) || fallback : fallback;
}

export function snapshotHost(snapshot, major) {
  if (major !== undefined && snapshot.major !== undefined && major !== snapshot.major) {
    throw fail('请在原 Photoshop 版本的面板中回贴此任务。', 'photoshop_version');
  }
  if (!snapshot.pid && !supportedPhotoshop(snapshot.major)) {
    throw fail('旧任务没有记录源 Photoshop。请重新取图，或将生成结果单独打开。', 'photoshop_missing_host');
  }
  return { expectedPid: snapshot.pid, processStart: snapshot.processStart, major: major ?? snapshot.major };
}

async function verifySnapshot(snapshot, major) {
  const tempPath = path.join(path.dirname(snapshot.inputPath), 'verify-' + randomUUID() + '.png');
  try {
    const proof = await runHost({
      action: 'capture',
      scope: snapshot.scope === 'layer' ? 'layer' : 'document',
      pinnedDocument: snapshot.documentId, layerId: snapshot.layerId,
      historyId: snapshot.historyId, canvas: snapshot.canvas, bounds: snapshot.bounds,
      ...(snapshot.splitPreview && { forSplit: true, splitMode: 'regions' }),
      inputPath: tempPath
    }, snapshotHost(snapshot, major));
    if (proof.historyId !== snapshot.historyId ||
        photoshopPixelHash(await safeRead(tempPath)) !== snapshot.pixelHash) {
      throw fail('原图已改变。请重新取图或将结果打开为新文档。', 'photoshop_source_changed');
    }
    if (snapshot.maskPath) {
      const bytes = await safeRead(snapshot.maskPath);
      if (hash(bytes) !== snapshot.maskHash) {
        throw fail('原始选区蒙版已改变。请重新取图。', 'photoshop_mask_changed');
      }
      return bytes;
    }
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

function pinned(snapshot) {
  return {
    pinnedDocument: snapshot.documentId, layerId: snapshot.layerId, historyId: snapshot.historyId,
    canvas: snapshot.canvas, bounds: snapshot.bounds, maskPath: snapshot.maskPath
  };
}

export async function photoshopStatus({ major } = {}) {
  try {
    return await serialize(async () => {
      const state = await runHost({ action: 'status' }, { short: true, major });
      return { connected: true, version: state.version,
        document: state.document ? { ...state.document, pid: state.pid, processStart: state.processStart } : null,
        hasSelection: !!state.hasSelection, needsInspection: uncertainProcesses.has(state.pid + '/' + state.processStart) };
    });
  } catch (error) {
    return { connected: false, document: null, hasSelection: false, error: error.message };
  }
}

function agentTarget(target, major) {
  if (!target || !Number.isInteger(target.pid) || target.pid <= 0 || !target.processStart ||
      !supportedPhotoshop(target.major) ||
      !(target.documentId === null ? target.historyId === null && target.activeLayerId === null :
        Number.isInteger(target.documentId) && Number.isInteger(target.historyId) && Number.isInteger(target.activeLayerId))) {
    throw fail('请先读取当前 Photoshop 文档和图层。', 'photoshop_missing_host');
  }
  return {
    host:snapshotHost(target,major),
    identity:{documentId:target.documentId, historyId:target.historyId, activeLayerId:target.activeLayerId}
  };
}

// Older API callers may supply only the document and layer. Complete the
// identity from a host read before dispatch, preserving every supplied field.
export function panelDocumentTarget(doc, expected) {
  if (!doc || !Number.isSafeInteger(doc.id) || !Number.isSafeInteger(doc.layerId) ||
      !Number.isSafeInteger(doc.historyId) || !Number.isSafeInteger(doc.pid) ||
      doc.pid <= 0 || typeof doc.processStart !== 'string' || !doc.processStart) {
    throw fail('请打开 Photoshop 文档并重新读取当前画布。', 'photoshop_missing_host');
  }
  const current = {documentId:doc.id, layerId:doc.layerId, historyId:doc.historyId,
    pid:doc.pid, processStart:doc.processStart};
  if (expected !== undefined && (!expected || expected.documentId !== current.documentId ||
      expected.layerId !== current.layerId ||
      ['historyId','pid','processStart'].some(key => expected[key] !== undefined && expected[key] !== current[key]))) {
    throw fail('当前 Photoshop 文档、图层或编辑历史已变更，请重新读取画布。', 'photoshop_target_changed');
  }
  return current;
}

export function panelActionTarget(doc, major, expected) {
  const {layerId, ...identity} = panelDocumentTarget(doc, expected);
  return {...identity, activeLayerId:layerId, major};
}

export async function inspectAgentDocument({major, target, ...options} = {}) {
  const inspection = validateAgentInspection(options);
  const pin = target ? agentTarget(target, major) : null;
  return serialize(() => runHost({action:'agentInspect', ...inspection, target:pin?.identity}, pin?.host ?? {major}));
}

export async function photoshopHostSource(steps = []) {
  const families = [...new Set(steps.map(step => embeddedFamily(step.name)).filter(Boolean))];
  const files = [sourceFile, ...families.map(family => new URL('./embedded/' + family + '.jsx', import.meta.url))];
  return (await Promise.all(files.map(file => readFile(file, 'utf8')))).join('\n');
}

export async function applyAgentSteps({major, target, steps}) {
  const pin = agentTarget(target, major);
  if (!Array.isArray(steps) || !steps.length || steps.length > 32) {
    throw fail('每次可执行 1 至 32 项 Photoshop 操作。', 'photoshop_agent_steps');
  }
  const checked = steps.map(step => embeddedFamily(step?.name) ? validateEmbeddedStep(step, major) : validateAgentStep(step));
  if (checked.some(step => ['inspect_document', 'list_fonts', 'export_document'].includes(step.name) ||
      (step.name === 'create_document' && checked.length !== 1))) {
    throw fail('读取状态、查询字体、导出文档和新建文档需分别调用。', 'photoshop_agent_steps');
  }
  return serialize(() => runHost({action:'agentApply', target:pin.identity, steps:checked}, {...pin.host, mutating:true}));
}

export async function listPhotoshopFonts({ major, query, limit = 40 } = {}) {
  const args = validateAgentStep({ name: 'list_fonts', arguments: { ...(query && { query }), limit } }).arguments;
  return serialize(() => runHost({ action: 'listFonts', ...args }, { short: true, major }));
}

export async function exportPhotoshopDocument({ major, target, format = 'png', maxEdgePx, quality = 10, outputPath } = {}) {
  if (typeof outputPath !== 'string' || !path.isAbsolute(outputPath)) {
    throw fail('导出需要有效的本机绝对保存路径。', 'photoshop_invalid_path');
  }
  const pin = target ? agentTarget(target, major) : null;
  await mkdir(path.dirname(outputPath), { recursive: true });
  return serialize(() => runHost({
    action: 'exportDocument', format, ...(maxEdgePx !== undefined && { maxEdgePx }), quality, outputPath,
    ...(pin && { target: pin.identity })
  }, pin?.host ?? { major }));
}

export async function runPhotoshopQuickAction({ major, quickAction, options = {}, target } = {}) {
  if (typeof quickAction !== 'string' || !quickAction) {
    throw fail('请指定快捷操作类型。', 'photoshop_unsupported_action');
  }
  if (target === undefined) {
    const status = await photoshopStatus({major});
    if (!status.connected) throw fail(status.error || '请先连接 Photoshop。', 'photoshop_missing_host');
    target = panelActionTarget(status.document, major ?? Number(status.version.split('.')[0]));
  }
  const pin = agentTarget(target, major);
  return serialize(() => runHost({
    action: 'quickAction', quickAction, options, target:pin.identity
  }, { ...pin.host, mutating: true }));
}

export async function choosePhotoshopFolder({ major }) {
  return serialize(() => runHost({ action: 'chooseFolder' }, { major, interactive: true }));
}

export async function editPhotoshopPrompt({ major, text }) {
  return serialize(() => runHost({ action: 'editPrompt', text }, { major, interactive: true }));
}

export async function capturePhotoshop({ scope = 'document', directory, expectedTarget, major, forSplit = false, forCutout = false, splitMode, target }) {
  return serialize(async () => {
    if (!['document', 'layer', 'selection', 'layerSelection'].includes(scope)) {
      throw fail('无法识别的 Photoshop 取图范围。', 'photoshop_invalid_scope');
    }
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
      throw fail('没有设置工作台任务目录。', 'photoshop_invalid_path');
    }
    const pin = target ? agentTarget(target, major) : null;
    if (!pin && (!Number.isSafeInteger(expectedTarget?.historyId) || !expectedTarget.pid || !expectedTarget.processStart)) {
      const status = await runHost({action:'status'}, {short:true, major,
        expectedPid:expectedTarget?.pid, processStart:expectedTarget?.processStart});
      expectedTarget = panelDocumentTarget(status.document && {...status.document,pid:status.pid,processStart:status.processStart}, expectedTarget);
    }
    await mkdir(directory, { recursive: true });
    const marker = randomUUID();
    const inputPath = path.join(directory, 'source-' + marker + '.png');
    const maskPath = scope === 'selection' ? path.join(directory, 'selection-mask-' + marker + '.png') : null;
    const result = await runHost({ action: 'capture', scope, inputPath, maskPath, expectedTarget, forSplit, forCutout, splitMode,
      ...(pin && {target:pin.identity}) }, pin?.host ?? { expectedPid: expectedTarget?.pid, processStart: expectedTarget?.processStart, major });
    if (result.nativeSplit) return { ...result, scope, geometry: geometryOf(result.bounds) };
    return { ...result, inputPath, maskPath, scope, geometry: geometryOf(result.bounds), ...(forSplit && { splitPreview: true }),
      pixelHash: photoshopPixelHash(await safeRead(inputPath)),
      maskHash: maskPath ? hash(await safeRead(maskPath)) : null };
  });
}

export async function applyPhotoshop({ snapshot, imagePath, name, expectedPid, processStart, major, opacity, target }) {
  return serialize(async () => {
    let maskBytes, pin;
    try {
      if (target) {
        pin = agentTarget(target,major);
        if (snapshot && (target.documentId !== snapshot.documentId || target.historyId !== snapshot.historyId ||
            target.pid !== snapshot.pid || target.processStart !== snapshot.processStart || target.major !== snapshot.major)) {
          throw fail('生成任务的来源与当前 Agent 文档不符。','photoshop_target_changed');
        }
      }
      await verifyImportFile(imagePath);
      if (snapshot) maskBytes = await verifySnapshot(snapshot, major);
    } catch (error) {
      // The placement command has not been sent to Photoshop.
      error.safeToRetry = true;
      throw error;
    }
    if (!snapshot) {
      const title = nameOf(name ?? path.basename(imagePath), '生成结果').replace(/\.(png|jpe?g|webp)$/i, '') || '生成结果';
      return runHost({ action: 'open', imagePath, name: title, target:pin?.identity },
        { mutating: true, expectedPid, processStart, major, ...pin?.host });
    }
    return runHost({ ...pinned(snapshot), action: 'apply', imagePath, target:pin?.identity, ...(opacity !== undefined && {opacity}),
      name: nameOf(name, '生成结果'), fit: snapshot.scope === 'selection' ? 'cover' : 'contain'
    }, { ...snapshotHost(snapshot, major), mutating: true, maskBytes });
  });
}

export async function captureSeriesDestination({major, expectedTarget}) {
  const {layerId, ...identity} = expectedTarget;
  const pin = agentTarget({...identity, activeLayerId:layerId, major},major);
  return serialize(() => runHost({action:'seriesTarget',target:pin.identity},pin.host));
}

export async function placeSeriesPhotoshop({major, pages, destination}) {
  if (!Array.isArray(pages) || pages.length < 2 || pages.length > 8 || pages.some(page =>
    typeof page?.imagePath !== 'string' || !/\.(png|jpe?g|webp)$/i.test(page.imagePath))) {
    const error = fail('套系排版需要 2–8 张已经生成的图片。', 'photoshop_series_pages');
    error.safeToRetry = true;
    throw error;
  }
  return serialize(async () => {
    let host;
    try { host = destination ? snapshotHost(destination,major) : {major}; }
    catch (error) { error.safeToRetry = true; throw error; }
    try {
      return await runHost({action:'seriesPlace', destination:destination ? {
        documentId:destination.documentId, artboardId:destination.artboardId, bounds:destination.bounds, canvas:destination.canvas
      } : null, pages:pages.map(page => ({...page,name:nameOf(page.name,'套图')}))}, {...host,mutating:true});
    } catch (error) {
      if (error.code === 'photoshop_restarted') {
        error.safeToRetry = true;
        error.message = '原 Photoshop 进程已关闭或重启。已生成的页面可以排到新建长图。';
      }
      throw error;
    }
  });
}

export async function placeSavedOutput({major,target,imagePath,name}) {
  return serialize(async()=>{
    const pin=agentTarget(target,major);
    await verifyImportFile(imagePath);
    return runHost({action:'placeSavedOutput',target:pin.identity,imagePath,name:nameOf(name,'生成结果')},
      {...pin.host,mutating:true});
  });
}

function normalizedBox(box) {
  if (!Array.isArray(box) || box.length !== 4 ||
      !box.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) ||
      box[2] <= 0 || box[3] <= 0 || box[0] + box[2] > 1.001 || box[1] + box[3] > 1.001) {
    throw fail('图层元素的坐标不在画布内。', 'photoshop_invalid_part_box');
  }
  return box;
}

function rgbColor(value) {
  if (/^#[0-9a-f]{6}$/i.test(typeof value === 'string' ? value : '')) {
    return [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16));
  }
  if (Array.isArray(value) && value.length === 3 && value.every(item => Number.isFinite(item) && item >= 0 && item <= 255)) {
    return value;
  }
  return [0, 0, 0];
}

export async function verifyLayeredCopy({snapshot, copy, major}) {
  return serialize(() => runHost({action:'verifyLayeredCopy', pinnedDocument:copy.documentId, copy},
    {...snapshotHost(snapshot,major),short:true}));
}

export async function splitPhotoshop({ snapshot, parts, name, mode, major, reconstruction, copy, backgroundRequested, directed }) {
  return serialize(async () => {
    if (mode === 'layered') {
      if (!copy) await verifySnapshot(snapshot, major);
      const assets = new Map(reconstruction.objects.map(obj=>[obj.index,obj]));
      const existing = new Set(copy?.slots.filter(slot => slot.layerId !== null).map(slot => slot.index));
      const layers = [];
      if (backgroundRequested ?? Boolean(reconstruction.backgroundPath)) {
        if (!copy || (!existing.has(-1) && reconstruction.backgroundPath)) {
          if (reconstruction.backgroundPath) await verifyImportFile(reconstruction.backgroundPath);
          layers.push({index:-1,kind:'background',name:'干净背景',imagePath:reconstruction.backgroundPath,
            contentBox:reconstruction.backgroundContentBox && normalizedBox(reconstruction.backgroundContentBox)});
        }
      }
      for (const [index,part] of parts.entries()) {
        if (existing.has(index) || (copy && part.kind === 'image' && !assets.has(index))) continue;
        const box=normalizedBox(part.box);
        if (part.kind==='text') layers.push({...part,index,box,color:rgbColor(part.color)});
        else {
          const asset = assets.get(index);
          if (asset) await verifyImportFile(asset.path);
          layers.push({index,kind:'image',name:part.name,box,
            ...(asset && {imagePath:asset.path,alphaBox:normalizedBox(asset.alphaBox)})});
        }
      }
      return runHost(copy ? {action:'patchLayeredCopy',pinnedDocument:copy.documentId,mode,copy,parts:layers,bounds:snapshot.bounds} :
        {...pinned(snapshot),action:'split',mode,parts:layers,directed},
        {...snapshotHost(snapshot,major),mutating:true});
    }
    if (mode === 'semantic') return applySemanticSplit(snapshot, parts, major, reconstruction);
    if (mode === 'native' || mode === 'regions') {
      if (!snapshot || !Array.isArray(snapshot.bounds) || !snapshot.documentId) {
        throw fail('拆分需要有效的 Photoshop 源文档。', 'photoshop_invalid_parts');
      }
      let regions = [];
      if (mode === 'regions') {
        if (!Array.isArray(parts) || !parts.length || parts.length > 24) {
          throw fail('请选择 1–24 个原图区域。', 'photoshop_invalid_parts');
        }
        regions = parts.map(part => ({
          name: nameOf(part.name, '图像区域'), box: normalizedBox(part.box),
          ...(part.polygon && { polygon: splitPolygon(part.polygon) })
        }));
        await verifySnapshot(snapshot, major);
      }
      return runHost({ ...pinned(snapshot), action: 'split', parts: regions, mode,
        ...(mode === 'native' && snapshot.nativeSplit?.upgradeMovable && {upgradeMovable:true}) },
        { ...snapshotHost(snapshot, major), mutating: true });
    }
    if (!snapshot || !Array.isArray(parts) || parts.length === 0 || parts.length > 20) {
      throw fail('拆分需要有效的 Photoshop 快照和 1 到 20 个图层。', 'photoshop_invalid_parts');
    }
    const layers = [];
    for (const part of parts) {
      const box = normalizedBox(part.box);
      const name = nameOf(part.name, '拆分图层');
      if (part.kind === 'image') {
        await verifyImportFile(part.imagePath);
        layers.push({ kind: 'image', box, name, imagePath: part.imagePath });
      } else if (part.kind === 'text' && typeof part.text === 'string' && part.text.trim()) {
        layers.push({ kind: 'text', box, name, text: part.text.replace(/\r?\n/g, '\r').slice(0, 2000),
          size: typeof part.size === 'number' && Number.isFinite(part.size) ? Math.max(1, Math.min(part.size, 720)) : null,
          color: rgbColor(part.color) });
      } else {
        throw fail('拆分结果包含无法识别的图层类型。', 'photoshop_invalid_part_type');
      }
    }
    await verifySnapshot(snapshot, major);
    return runHost({ ...pinned(snapshot), action: 'split', parts: layers, name: nameOf(name, '图层拆分')
    }, { ...snapshotHost(snapshot, major), mutating: true });
  });
}

export function splitPolygon(points) {
  if (!Array.isArray(points) || points.length < 3 || points.length > 64 ||
      !points.every(p => Array.isArray(p) && p.length === 2 &&
        p.every(x => Number.isFinite(x) && x >= 0 && x <= 1))) return null;
  const area = points.reduce((sum, p, i) => {
    const next = points[(i + 1) % points.length];
    return sum + p[0] * next[1] - next[0] * p[1];
  }, 0);
  return Math.abs(area) > 1e-10 ? points : null;
}

export async function cutoutPhotoshop({ snapshot, major } = {}) {
  return serialize(async () => {
    if (!snapshot) return runHost({ action: 'cutout' }, { mutating: true, major });
    await verifySnapshot(snapshot, major);
    return runHost({ ...pinned(snapshot), action: 'cutout', layerIds:snapshot.cutoutLayerIds }, { ...snapshotHost(snapshot, major), mutating: true });
  });
}

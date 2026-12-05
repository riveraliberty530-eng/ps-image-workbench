#ifndef PanelVersion
  #error PanelVersion is required
#endif
#ifndef SignedExtension
  #error SignedExtension is required
#endif
#ifndef SignedPs27Extension
  #error SignedPs27Extension is required
#endif
#ifndef ServiceDirectory
  #error ServiceDirectory is required
#endif
#ifndef ReleaseManual
  #define ReleaseManual "安装与测试说明.txt"
#endif
#define ProgramDirectory "{localappdata}\Programs\PSWB ImagePanel"

[Setup]
#ifdef WindowsPublisherSigning
SignTool=pswbpublisher
SignedUninstaller=yes
#endif
AppId={{FE686664-34AF-4B77-A253-55415294582E}
AppName=自研图像工作台 Photoshop 插件
AppVersion={#PanelVersion}
AppPublisher=自研图像工作台
AppVerName=自研图像工作台 Photoshop 插件 {#PanelVersion}
DefaultDirName={userappdata}\Adobe\CEP\extensions\com.pswb.imagepanel
UsePreviousAppDir=no
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=no
UninstallDisplayName=自研图像工作台 Photoshop 插件
; Keep the CEP signature directory free from uninstall metadata.
UninstallFilesDir={localappdata}\Programs\PSWB ImagePanel\Uninstall
OutputBaseFilename=PSWB-ImagePanel-{#PanelVersion}-Setup
VersionInfoVersion={#PanelVersion}
VersionInfoProductName=自研图像工作台 Photoshop 插件
CloseApplications=yes
CloseApplicationsFilter=node.exe
RestartApplications=no

[Languages]
Name: "zh"; MessagesFile: "compiler:Default.isl,..\zh-CN.isl"

[Files]
Source: "{#SignedExtension}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SignedPs27Extension}\*"; DestDir: "{userappdata}\Adobe\CEP\extensions\com.pswb.imagepanel.ps27ime"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#ServiceDirectory}\*"; DestDir: "{#ProgramDirectory}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#ReleaseManual}"; DestDir: "{localappdata}\Programs\PSWB ImagePanel"; Flags: ignoreversion

; Versions through 0.4.0 bundled the companion service inside the CEP signature.
; Only remove files shipped by those versions. The node.exe entry also registers
; that specific executable with Windows Restart Manager during upgrade.
[InstallDelete]
Type: files; Name: "{#ProgramDirectory}\runtime\lib\external-photoshop-mcp.mjs"
#if !FileExists(AddBackslash(ServiceDirectory) + "runtime\lib\platform-panel.mjs")
Type: files; Name: "{#ProgramDirectory}\runtime\lib\platform-panel.mjs"
#endif
Type: files; Name: "{app}\start-service.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\node.exe"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\node-LICENSE.txt"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\panel-server.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\server.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\account-server.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\accounts.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\images.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\jobs.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\model-catalog.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\panel-account.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\panel-reference.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\photoshop.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\providers.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\ps-host.jsx"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\series-prompts.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\service-utils.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\lib\settings.mjs"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\ui\app.js"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\ui\index.html"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\ui\panel.css"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\ui\panel.html"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\ui\panel.js"; Check: IsLegacyPanel
Type: files; Name: "{app}\runtime\ui\styles.css"; Check: IsLegacyPanel
Type: dirifempty; Name: "{app}\runtime\ui"; Check: IsLegacyPanel
Type: dirifempty; Name: "{app}\runtime\lib"; Check: IsLegacyPanel
Type: dirifempty; Name: "{app}\runtime"; Check: IsLegacyPanel

[UninstallDelete]
Type: dirifempty; Name: "{app}\CSXS"
Type: dirifempty; Name: "{app}\META-INF"
Type: dirifempty; Name: "{app}"
Type: dirifempty; Name: "{userappdata}\Adobe\CEP\extensions\com.pswb.imagepanel.ps27ime\CSXS"
Type: dirifempty; Name: "{userappdata}\Adobe\CEP\extensions\com.pswb.imagepanel.ps27ime\META-INF"
Type: dirifempty; Name: "{userappdata}\Adobe\CEP\extensions\com.pswb.imagepanel.ps27ime"
Type: files; Name: "{userappdata}\PSWB-ImagePanel\launch-paths.txt"
Type: dirifempty; Name: "{userappdata}\PSWB-ImagePanel"

[Icons]
Name: "{autoprograms}\自研图像工作台\安装与测试说明"; Filename: "{localappdata}\Programs\PSWB ImagePanel\安装与测试说明.txt"

[Messages]
zh.FinishedLabel=安装程序已将 [name] 安装到您的计算机。%n%n在要处理文档的 Photoshop 中打开“窗口 → 扩展功能”或“窗口 → 扩展（旧版）”，选择“自研图像工作台”。如果菜单尚未更新，请先保存作品，再重启该版本的 Photoshop。

[Code]
#if !FileExists(AddBackslash(ServiceDirectory) + "runtime\lib\platform-panel.mjs")
const
  PlatformProbe =
    'try { $config = [IO.File]::ReadAllText(''distribution.json'') | ConvertFrom-Json -ErrorAction Stop; ' +
    'if ($config.PSObject.Properties.Name -ccontains ''platformUrl'' -and $config.platformUrl -is [string] -and $config.platformUrl.Trim()) { exit 42 }; exit 0 } catch { exit 2 }';

function InitializeSetup: Boolean;
var
  Directory, Reason: string;
  Code: Integer;
begin
  Directory := ExpandConstant('{localappdata}\PSWB-ImagePanel');
  Result := True;
  if not FileExists(AddBackslash(Directory) + 'distribution.json') then Exit;
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -NonInteractive -Command "' + PlatformProbe + '"', Directory,
      SW_HIDE, ewWaitUntilTerminated, Code) then Code := 2;
  if Code = 0 then Exit;
  if Code = 42 then
    Reason := '此 Windows 用户已启用 WD 平台通道。公共兼容版会覆盖平台面板和服务。请使用带 WD 平台通道的安装包升级。'
  else
    Reason := '无法判断现有工作台是否启用了 WD 平台通道。请检查 ' + AddBackslash(Directory) + 'distribution.json 后再安装。';
  Log(Reason);
  SuppressibleMsgBox(Reason, mbError, MB_OK, IDOK);
  Result := False;
end;
#endif

var
  AccountsPage: TInputQueryWizardPage;
  CheckedLegacy, LegacyPanel: Boolean;

function IsLegacyPanel: Boolean;
var
  Manifest: AnsiString;
begin
  if not CheckedLegacy then begin
    LegacyPanel := LoadStringFromFile(ExpandConstant('{app}\CSXS\manifest.xml'), Manifest) and
      (Pos('ExtensionBundleId="com.pswb.imagepanel"', String(Manifest)) > 0);
    CheckedLegacy := True;
  end;
  Result := LegacyPanel;
end;

function MoveFileExW(ExistingName, NewName: string; Flags: Cardinal): Boolean;
  external 'MoveFileExW@kernel32.dll stdcall';
function GetTempFileNameW(DirectoryName, Prefix: string; Unique: Cardinal; Buffer: string): Cardinal;
  external 'GetTempFileNameW@kernel32.dll stdcall';

const
  MergeAccountUrl =
    'try { const fs=require(''node:fs''); let config={}; ' +
    'try { config=JSON.parse(fs.readFileSync(''distribution.json'',''utf8'').replace(/^\uFEFF/,'''')); } ' +
    'catch (err) { if (err.code!==''ENOENT'') throw err; } ' +
    'if (!config || Array.isArray(config) || typeof config!==''object'') process.exit(1); ' +
    'config.accountUrl=process.argv[1]; ' +
    'const memberPath=new URL(config.accountUrl).pathname.replace(/\/+$/,''''); ' +
    'if (memberPath===''/pswb-members''||memberPath.endsWith(''/pswb-members'')) config.membership=true; else delete config.membership; ' +
    'fs.writeFileSync(process.argv[2],JSON.stringify(config)); ' +
    '} catch { process.exit(1); }';

function ValidAccountUrl(Value: string): Boolean;
var
  I, Separator, Port: Integer;
  Authority, Host, PortText: string;
begin
  Value := Trim(Value);
  Result := Value = '';
  if Result then Exit;
  if (Length(Value) > 1000) or (LowerCase(Copy(Value, 1, 8)) <> 'https://') then Exit;
  Authority := Copy(Value, 9, Length(Value));
  Separator := Pos('/', Authority);
  if Separator > 0 then Authority := Copy(Authority, 1, Separator - 1);
  Host := Authority;
  Separator := Pos(':', Authority);
  if Separator > 0 then begin
    Host := Copy(Authority, 1, Separator - 1);
    PortText := Copy(Authority, Separator + 1, Length(Authority));
    for I := 1 to Length(PortText) do
      if Pos(Copy(PortText, I, 1), '0123456789') = 0 then Exit;
    Port := StrToIntDef(PortText, 0);
    if (Port < 1) or (Port > 65535) then Exit;
  end;
  if Host = '' then Exit;
  if (Host[1] = '.') or (Host[Length(Host)] = '.') or (Pos('..', Host) > 0) then Exit;
  for I := 1 to Length(Host) do
    if Pos(LowerCase(Copy(Host, I, 1)), 'abcdefghijklmnopqrstuvwxyz0123456789.-') = 0 then Exit;
  for I := 9 to Length(Value) do
    if Pos(LowerCase(Copy(Value, I, 1)), 'abcdefghijklmnopqrstuvwxyz0123456789.-_~/:') = 0 then Exit;
  Result := True;
end;

procedure InitializeWizard;
begin
  AccountsPage := CreateInputQueryPage(wpWelcome, '账号服务', '选择本机账号或连接团队',
    '个人使用可直接继续。已有团队账号服务时，填写组织方提供的 HTTPS 地址。升级时留空会沿用现有设置。');
  AccountsPage.Add('团队账号服务地址（选填）', False);
  AccountsPage.Values[0] := ExpandConstant('{param:ACCOUNTURL|}');
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = AccountsPage.ID then begin
    Result := ValidAccountUrl(AccountsPage.Values[0]);
    if not Result then
      MsgBox('请输入 HTTPS 基础地址，例如 https://accounts.example.com。可包含端口和路径，请去掉用户名、密码、查询参数和片段。', mbError, MB_OK);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): string;
begin
  Result := '';
  if not ValidAccountUrl(AccountsPage.Values[0]) then Result := '团队账号服务地址格式错误。';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  AccountUrl, Directory, Config, Temporary: string;
  LaunchPaths: TArrayOfString;
  Code: Integer;
begin
  if CurStep <> ssPostInstall then Exit;
  if IsLegacyPanel and FileExists(ExpandConstant('{app}\runtime\node.exe')) then
    RaiseException('旧版工作台服务仍在使用。请等待任务结束，关闭工作台服务后重新安装。');
  Directory := ExpandConstant('{userappdata}\PSWB-ImagePanel');
  if not ForceDirectories(Directory) then RaiseException('无法创建工作台启动信息目录。');
  SetArrayLength(LaunchPaths, 2);
  LaunchPaths[0] := ExpandConstant('{win}');
  LaunchPaths[1] := ExpandConstant('{localappdata}');
  if not SaveStringsToUTF8FileWithoutBOM(AddBackslash(Directory) + 'launch-paths.txt', LaunchPaths, False) then
    RaiseException('无法写入工作台启动信息。');
  AccountUrl := Trim(AccountsPage.Values[0]);
  if AccountUrl = '' then Exit;
  Directory := ExpandConstant('{localappdata}\PSWB-ImagePanel');
  if not ForceDirectories(Directory) then RaiseException('无法创建账号配置目录。');
  Config := AddBackslash(Directory) + 'distribution.json';
  SetLength(Temporary, 260);
  if GetTempFileNameW(Directory, 'psw', 0, Temporary) = 0 then
    RaiseException('无法为账号配置创建临时文件。');
  SetLength(Temporary, Pos(#0, Temporary) - 1);
  if not Exec(ExpandConstant('{#ProgramDirectory}\runtime\node.exe'),
      '-e "' + MergeAccountUrl + '" -- ' + AddQuotes(AccountUrl) + ' ' + AddQuotes(Temporary),
      Directory, SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then begin
    DeleteFile(Temporary);
    RaiseException('无法更新工作台配置中的账号地址。请检查原 distribution.json 的格式和文件权限。');
  end;
  if not MoveFileExW(Temporary, Config, 9) then begin
    DeleteFile(Temporary);
    RaiseException('无法更新账号配置，请检查文件权限。');
  end;
end;

#ifndef WorkbenchVersion
  #define WorkbenchVersion "0.1.0"
#endif

[Setup]
AppId={{612AB102-95E6-4E14-BACD-63ACFC113EB8}
AppName=PS 图像工作台
AppVersion={#WorkbenchVersion}
AppPublisher=PS 图像工作台
DefaultDirName={localappdata}\Programs\PS Image Workbench
DefaultGroupName=PS 图像工作台
DisableDirPage=no
DisableProgramGroupPage=yes
UsePreviousAppDir=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0
OutputDir=..\release
OutputBaseFilename=PS-Image-Workbench-Setup
VersionInfoVersion={#WorkbenchVersion}
VersionInfoProductName=PS 图像工作台
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=no
UninstallDisplayName=PS 图像工作台
CreateUninstallRegKey=ShouldRegisterUninstall

[Languages]
Name: "zh"; MessagesFile: "compiler:Default.isl,zh-CN.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; Flags: unchecked; Check: ShouldRegisterUninstall

[Files]
Source: "..\server.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\account-server.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\lib\*.mjs"; DestDir: "{app}\lib"; Flags: ignoreversion
Source: "..\lib\*.jsx"; DestDir: "{app}\lib"; Flags: ignoreversion
Source: "..\ui\*"; DestDir: "{app}\ui"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\work\build-tools\node.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\work\build-tools\node-LICENSE.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "launcher.vbs"; DestDir: "{app}"; Flags: ignoreversion
#ifdef WorkbenchDistribution
Source: "distribution.json"; DestDir: "{app}"; Flags: ignoreversion
#endif

[Icons]
Name: "{autoprograms}\PS 图像工作台"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\launcher.vbs"""; WorkingDir: "{app}"; Check: ShouldRegisterUninstall
Name: "{autodesktop}\PS 图像工作台"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\launcher.vbs"""; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\launcher.vbs"""; WorkingDir: "{app}"; Description: "打开 PS 图像工作台"; Flags: postinstall nowait skipifsilent unchecked

[Code]
function ShouldRegisterUninstall: Boolean;
begin
  { The exact release can be installed into a scratch directory for smoke tests. }
  Result := CompareText(ExpandConstant('{param:WORKBENCHSMOKE|no}'), 'yes') <> 0;
end;

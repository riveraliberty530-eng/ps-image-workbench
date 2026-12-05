[CmdletBinding()]
param(
    [string]$CompilerPath
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$release = Join-Path $root 'release'
$buildRoot = Join-Path $root 'work\package-build'
$build = Join-Path $buildRoot ([Guid]::NewGuid().ToString('N'))
if (-not $CompilerPath) {
    $CompilerPath = Join-Path $root 'work\compiler-source\{app}\ISCC.exe'
}
$required = @(
    'package.json',
    'README.md',
    'server.mjs',
    'account-server.mjs',
    'lib\accounts.mjs',
    'lib\service-utils.mjs',
    'lib\providers.mjs',
    'lib\photoshop.mjs',
    'ui\index.html',
    'ui\styles.css',
    'ui\app.js',
    'packaging\launcher.vbs',
    'packaging\workbench.iss',
    'packaging\zh-CN.isl',
    'packaging\账号服务部署.md',
    'work\build-tools\node.exe',
    'work\build-tools\node-LICENSE.txt'
)
foreach ($relative in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $relative) -PathType Leaf)) {
        throw "Missing packaging input $relative"
    }
}
if (-not (Test-Path -LiteralPath $CompilerPath -PathType Leaf)) {
    throw 'Inno Setup compiler missing. Supply its ISCC.exe path with -CompilerPath.'
}
if (-not (Get-ChildItem -LiteralPath (Join-Path $root 'lib') -Filter '*.jsx' -File)) {
    throw 'Missing Photoshop host scripts.'
}

$package = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($package.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Expected a numeric application version.' }
$compilerOptions = @("/DWorkbenchVersion=$($package.version)", "/O$build", '/Qp')
$distribution = Join-Path $PSScriptRoot 'distribution.json'
if (Test-Path -LiteralPath $distribution -PathType Leaf) {
    $preset = Get-Content -LiteralPath $distribution -Raw -Encoding UTF8 | ConvertFrom-Json
    $uri = $null
    if ($preset.PSObject.Properties.Count -ne 1 -or
        -not [Uri]::TryCreate([string]$preset.accountUrl, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
        throw 'distribution.json must contain only a valid HTTPS accountUrl without credentials, query or fragment.'
    }
    $compilerOptions += '/DWorkbenchDistribution=1'
}
New-Item -ItemType Directory -Path $release, $build -Force | Out-Null

# Inno and its LZMA processes use these directories for temporary files.
$temp = Join-Path $build 'temp'
New-Item -ItemType Directory -Path $temp | Out-Null
$previousTemp = $env:TEMP
$previousTmp = $env:TMP
try {
    $env:TEMP = $temp
    $env:TMP = $temp
    & $CompilerPath @compilerOptions (Join-Path $PSScriptRoot 'workbench.iss')
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup compiler exited with $LASTEXITCODE" }
} finally {
    $env:TEMP = $previousTemp
    $env:TMP = $previousTmp
}

& (Join-Path $PSScriptRoot 'New-AccountServerArchive.ps1') -ArchivePath (Join-Path $build 'Account-Server.zip')

foreach ($name in 'PS-Image-Workbench-Setup.exe', 'Account-Server.zip') {
    $file = Join-Path $build $name
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Build output not found: $name" }
    Copy-Item -LiteralPath $file -Destination (Join-Path $release $name) -Force
}
Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $release 'PS-Image-Workbench-Setup.exe'), (Join-Path $release 'Account-Server.zip') |
    Format-Table -AutoSize

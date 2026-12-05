[CmdletBinding()]
param(
    [string]$CompilerPath,
    [string]$SignerPath = 'C:\Codex\Downloads\Adobe-CEP-ZXPSignCmd-4.1.3-x64\ZXPSignCmd.exe',
    [string]$SigningDirectory = 'C:\Codex\Work\PSWB-ImagePanel-Signing',
    [string]$RuntimeDirectory,
    [string]$BuildRoot,
    [string]$ReleaseDirectory,
    [string]$WindowsPublisherThumbprint,
    [string]$TimestampUrl,
    [string]$SignToolPath,
    [switch]$PanelOnly,
    [ValidateSet('WD','Public')][string]$Edition = 'WD'
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if (!$RuntimeDirectory) { $RuntimeDirectory = Join-Path $root 'work\build-tools' }
$platformBuild = $Edition -eq 'WD'
if (-not $BuildRoot) {
    $BuildRoot = if ($platformBuild) { Join-Path $root 'work\platform-builds' } else { Join-Path $root 'work\public-builds' }
}
if (-not $CompilerPath) {
    $CompilerPath = Join-Path $root 'work\compiler-source\{app}\ISCC.exe'
}
$panel = Join-Path $root 'panel'
$manifestPath = Join-Path $panel 'CSXS\manifest.xml'
$manifest = [xml](Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8)
$version = [string]$manifest.ExtensionManifest.ExtensionBundleVersion
$package = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $manifest.ExtensionManifest.ExtensionBundleId -ne 'com.pswb.imagepanel') {
    throw 'Unexpected panel manifest ID or version'
}
if ($version -ne $package.panelVersion -or $version -ne $manifest.ExtensionManifest.ExtensionList.Extension.Version) {
    throw 'Panel manifest, extension and service versions must match'
}
if (-not (Test-Path -LiteralPath $CompilerPath -PathType Leaf)) { throw 'Supply the Inno Setup 6 compiler path' }
if (-not (Test-Path -LiteralPath $SignerPath -PathType Leaf)) {
    throw 'Supply the Adobe-CEP/CEP-Resources ZXPSignCMD/4.1.3/x64/ZXPSignCmd.exe path'
}
$expectedSigner = 'FFC2223167225CE61D024EB463FC5AD1A1BE16133F99EF334A646F7311916C98'
if ((Get-FileHash -LiteralPath $SignerPath).Hash -ne $expectedSigner) { throw 'Unexpected Adobe signing tool hash' }

$windowsSigning = $PSBoundParameters.ContainsKey('WindowsPublisherThumbprint') -or
    $PSBoundParameters.ContainsKey('TimestampUrl') -or $PSBoundParameters.ContainsKey('SignToolPath')
if ($windowsSigning) {
    if ($WindowsPublisherThumbprint -notmatch '^[0-9A-Fa-f]{40}$' -or !$SignToolPath -or
        !(Test-Path -LiteralPath $SignToolPath -PathType Leaf)) {
        throw 'Windows signing requires an explicit CurrentUser/My certificate SHA-1 thumbprint and Windows SDK signtool.exe.'
    }
    $SignToolPath = (Resolve-Path -LiteralPath $SignToolPath).Path
    $timestamp = $null
    if (![uri]::TryCreate($TimestampUrl,[UriKind]::Absolute,[ref]$timestamp) -or
        $timestamp.Scheme -notin 'http','https' -or !$timestamp.Host -or $timestamp.UserInfo -or $TimestampUrl -match '["\s]') {
        throw 'Supply an explicit HTTP(S) RFC3161 timestamp service URL.'
    }
    $publisher = Get-Item -LiteralPath "Cert:\CurrentUser\My\$WindowsPublisherThumbprint"
    $usage = @($publisher.EnhancedKeyUsageList | ForEach-Object { $_.ObjectId })
    if (!$publisher.HasPrivateKey -or $publisher.Subject -eq $publisher.Issuer -or
        $publisher.NotBefore -gt (Get-Date) -or $publisher.NotAfter -lt (Get-Date) -or
        $usage -notcontains '1.3.6.1.5.5.7.3.3' -or !$publisher.Verify()) {
        throw 'The specified certificate must have its private key, code signing EKU, current validity and a trusted CA chain.'
    }
}
function Confirm-WindowsArtifact([string]$Path) {
    $sig = Get-AuthenticodeSignature -LiteralPath $Path
    if ($windowsSigning) {
        & $SignToolPath verify /pa /all /tw $Path
        if ($LASTEXITCODE -ne 0 -or $sig.Status -ne 'Valid' -or !$sig.TimeStamperCertificate -or
            $sig.SignerCertificate.Thumbprint -ne $WindowsPublisherThumbprint) { throw "Windows signature validation failed: $Path" }
    } elseif ($sig.Status -ne 'NotSigned') { throw "Unexpected Windows signature in unsigned build: $Path" }
}
function Invoke-InnoPublisherSigning {
    param([string]$Tool,[string]$Thumbprint,[string]$Timestamp,[string]$Evidence,[string]$Target)
    $ErrorActionPreference = 'Stop'
    & $Tool sign /s My /sha1 $Thumbprint /fd SHA256 /tr $Timestamp /td SHA256 $Target
    if ($LASTEXITCODE -ne 0) {throw 'SignTool did not successfully sign and timestamp the Inno executable.'}
    # Inno can discard the temporary uninstaller immediately after the callback.
    $copy = Join-Path $Evidence ('signed-'+[guid]::NewGuid().ToString('N')+'.exe')
    Copy-Item -LiteralPath $Target -Destination $copy
    & $Tool verify /pa /all /tw $copy
    $sig = Get-AuthenticodeSignature -LiteralPath $copy
    if ($LASTEXITCODE -ne 0 -or $sig.Status -ne 'Valid' -or !$sig.TimeStamperCertificate -or $sig.SignerCertificate.Thumbprint -ne $Thumbprint) {
        throw 'Inno publisher signature or timestamp validation failed.'
    }
}

$build = Join-Path $BuildRoot ([guid]::NewGuid().ToString('N'))
$staging = Join-Path $build 'input'
$signed = Join-Path $build 'signed'
$service = Join-Path $build 'service'
$runtime = Join-Path $service 'runtime'
New-Item -ItemType Directory -Path $staging,$runtime,$signed -Force | Out-Null
$manual = Join-Path $build '安装与测试说明.txt'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot '安装与测试说明.txt') -Destination $manual

function Copy-PackageTree([string]$Source, [string]$Destination, [string[]]$Extensions, [string[]]$Exclude = @()) {
    if (-not (Test-Path -LiteralPath $Source -PathType Container)) { throw "Missing source tree: $Source" }
    foreach ($file in (Get-ChildItem -LiteralPath $Source -Recurse -File -Force)) {
        if ($Extensions -notcontains $file.Extension.ToLowerInvariant()) { throw "Unlisted release input: $($file.FullName)" }
        $relative = $file.FullName.Substring($Source.Length + 1)
        if ($Exclude -contains $relative) { continue }
        $target = Join-Path $Destination $relative
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $target
    }
}

Copy-PackageTree $panel $staging @('.html','.xml','.css','.js','.mjs','.jsx','.vbs','.svg','.png')
Move-Item -LiteralPath (Join-Path $staging 'start-service.mjs') -Destination $service
Copy-PackageTree (Join-Path $root 'ui') (Join-Path $runtime 'ui') @('.html','.css','.js','.svg','.png')
if ($platformBuild) {
    # The local WD trial uses its own port and signed-in session. Keep its
    # existing panel switch in the private build, sourced from the trial entry.
    $trialEntry = [IO.File]::ReadAllText((Join-Path $root 'platform-gateway\deploy\native-trial-entry.js'))
    [IO.File]::AppendAllText((Join-Path $runtime 'ui\panel.js'), [Environment]::NewLine + $trialEntry, [Text.UTF8Encoding]::new($false))
}
$lib = Join-Path $runtime 'lib'
$excluded = @()
if (-not $platformBuild) { $excluded = @('platform-panel.mjs','panel-channel.mjs') }
Copy-PackageTree (Join-Path $root 'lib') $lib @('.mjs','.jsx') $excluded
if (-not $platformBuild) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'public-panel-channel.mjs') -Destination (Join-Path $lib 'panel-channel.mjs')
}
foreach ($file in 'panel-server.mjs','server.mjs','account-server.mjs','package.json') {
    Copy-Item -LiteralPath (Join-Path $root $file) -Destination (Join-Path $runtime $file)
}
foreach ($file in 'node.exe','node-LICENSE.txt') {
    Copy-Item -LiteralPath (Join-Path $RuntimeDirectory $file) -Destination (Join-Path $runtime $file)
}
$node = Join-Path $runtime 'node.exe'
& $node -e "if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) < 22) process.exit(1)"
if ($LASTEXITCODE -ne 0) { throw 'The panel requires the Windows x64 Node.js 22+ runtime' }
& $node (Join-Path $PSScriptRoot 'verify-bundled-mcp.mjs') $runtime
if ($LASTEXITCODE -ne 0) { throw 'Bundled Photoshop MCP failed its standalone check' }

# This prototype signer is reused between builds on this developer account.
# Adobe's CLI accepts a PKCS#12 password as an argument. Do not log the command.
if (-not (Test-Path -LiteralPath $SigningDirectory -PathType Container)) {
    New-Item -ItemType Directory -Path $SigningDirectory | Out-Null
}
$certificate = Join-Path $SigningDirectory 'panel-prototype.p12'
$protectedPassword = Join-Path $SigningDirectory 'panel-prototype.dpapi'
if ((Test-Path -LiteralPath $certificate) -ne (Test-Path -LiteralPath $protectedPassword)) {
    throw 'Incomplete prototype signing identity; restore both original signing files'
}
if (Test-Path -LiteralPath $certificate) {
    $secret = (Get-Content -LiteralPath $protectedPassword -Raw).Trim() | ConvertTo-SecureString
    $password = [Net.NetworkCredential]::new('', $secret).Password
} else {
    $randomBytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($randomBytes) } finally { $rng.Dispose() }
    $password = [Convert]::ToBase64String($randomBytes)
    $secret = ConvertTo-SecureString $password -AsPlainText -Force
    & $SignerPath -selfSignedCert CN Prototype 'PSWB Project' 'PSWB ImagePanel Prototype' $password $certificate -validityDays 1095
    if ($LASTEXITCODE -ne 0) { throw 'Adobe certificate generation failed' }
    $secret | ConvertFrom-SecureString | Set-Content -LiteralPath $protectedPassword -Encoding ASCII
}
$zxp = Join-Path $build 'com.pswb.imagepanel.zxp'
$staging27 = Join-Path $build 'input-ps27'
$signed27 = Join-Path $build 'signed-ps27'
$zxp27 = Join-Path $build 'com.pswb.imagepanel.ps27ime.zxp'
Copy-Item -LiteralPath $staging -Destination $staging27 -Recurse
$variantPath = Join-Path $staging27 'CSXS\manifest.xml'
$variant = [xml]::new()
$variant.PreserveWhitespace = $true
$variant.Load($variantPath)
$variant.DocumentElement.SetAttribute('ExtensionBundleVersion', "$version.1")
foreach ($hostNode in $variant.SelectNodes('/ExtensionManifest/ExecutionEnvironment/HostList/Host')) {
    $hostNode.SetAttribute('Version','[27.0,28.0)')
}
$resources = $variant.SelectSingleNode('/ExtensionManifest/DispatchInfoList/Extension/DispatchInfo/Resources')
if ($resources.SelectSingleNode('CEFCommandLine')) {throw 'Review existing base CEF parameters before building the host-specific panel'}
$cef = $resources.AppendChild($variant.CreateElement('CEFCommandLine'))
$parameter = $cef.AppendChild($variant.CreateElement('Parameter'))
$parameter.InnerText = '--disable-features=TSFImeSupport'
$variant.Save($variantPath)
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
    foreach ($shell in @(@{input=$staging;archive=$zxp;output=$signed},@{input=$staging27;archive=$zxp27;output=$signed27})) {
        & $SignerPath -sign $shell.input $shell.archive $certificate $password
        if ($LASTEXITCODE -ne 0) { throw 'Adobe ZXP signing failed' }
        & $SignerPath -verify $shell.archive
        if ($LASTEXITCODE -ne 0) { throw 'Signed ZXP verification failed' }
        [IO.Compression.ZipFile]::ExtractToDirectory($shell.archive, $shell.output)
        & $SignerPath -verify $shell.output
        if ($LASTEXITCODE -ne 0) { throw 'Signed extension directory verification failed' }
    }
} finally {
    $password = $null
    if ($secret) { $secret.Dispose() }
}
$compilerOptions = @("/DPanelVersion=$version", "/DSignedExtension=$signed", "/DSignedPs27Extension=$signed27", "/DServiceDirectory=$service", "/DReleaseManual=$manual", "/O$build", '/Qp')
if ($windowsSigning) {
    $innoEvidence = (New-Item -ItemType Directory -Path (Join-Path $build 'windows-signing')).FullName
    $signScript = Join-Path $innoEvidence 'sign-inno.ps1'
    ${function:Invoke-InnoPublisherSigning}.ToString() | Set-Content -Encoding UTF8 -LiteralPath $signScript
    function Quote-InnoArgument([string]$Value) { '$q' + $Value.Replace('$','$$') + '$q' }
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $signCommand = (Quote-InnoArgument $powershell) + ' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' +
        (Quote-InnoArgument $signScript) + ' -Tool ' + (Quote-InnoArgument $SignToolPath) +
        ' -Thumbprint ' + $WindowsPublisherThumbprint + ' -Timestamp ' + (Quote-InnoArgument $TimestampUrl) +
        ' -Evidence ' + (Quote-InnoArgument $innoEvidence) + ' -Target $f'
    $compilerOptions += @('/DWindowsPublisherSigning=1',('/Spswbpublisher=' + $signCommand))
}
& $CompilerPath @compilerOptions (Join-Path $PSScriptRoot 'image-panel.iss')
if ($LASTEXITCODE -ne 0) { throw "Inno compilation failed ($LASTEXITCODE)" }
$base = "PSWB-ImagePanel-$version"
$setup = Join-Path $build "$base-Setup.exe"
if (-not (Test-Path -LiteralPath $setup -PathType Leaf)) { throw 'Missing installer' }
Confirm-WindowsArtifact $setup
if ($windowsSigning) {
    $signedCopies = @(Get-ChildItem -LiteralPath $innoEvidence -File -Filter 'signed-*.exe' | Get-FileHash | ForEach-Object Hash | Sort-Object -Unique)
    if ($signedCopies.Count -lt 2 -or $signedCopies -notcontains (Get-FileHash -LiteralPath $setup).Hash) {
        throw 'Inno must sign both the inner uninstaller and the final Setup executable.'
    }
}
$upgradeName = "$base-Public-Upgrade.exe"
if (-not $platformBuild) {
    $metadataSource = Join-Path $build 'PublicRelease.cs'
    $setupHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $setup).Hash
    function Get-ManagedHashes([string]$Folder) {
        foreach ($file in (Get-ChildItem -LiteralPath $Folder -Recurse -File | Sort-Object FullName)) {
            $relative = $file.FullName.Substring($Folder.Length + 1)
            $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash
            '        { @"' + $relative.Replace('"','""') + '", "' + $hash + '" },'
        }
    }
    @"
[assembly: System.Reflection.AssemblyFileVersion("$version.0")]
[assembly: System.Reflection.AssemblyProduct("PSWB ImagePanel")]
public static partial class SwitchPublic {
    const string Release = "$version";
    const string InstallerHash = "$setupHash";
    static readonly System.Collections.Generic.Dictionary<string, string> ServiceFiles =
        new System.Collections.Generic.Dictionary<string, string> {
$((Get-ManagedHashes $service) -join [Environment]::NewLine)
        { @"安装与测试说明.txt", "$((Get-FileHash -LiteralPath $manual).Hash)" },
    };
    static readonly System.Collections.Generic.Dictionary<string, string> ExtensionFiles =
        new System.Collections.Generic.Dictionary<string, string> {
$((Get-ManagedHashes $signed) -join [Environment]::NewLine)
    };
    static readonly System.Collections.Generic.Dictionary<string, string> Ps27ExtensionFiles =
        new System.Collections.Generic.Dictionary<string, string> {
$((Get-ManagedHashes $signed27) -join [Environment]::NewLine)
    };
}
"@ | Set-Content -Encoding UTF8 -LiteralPath $metadataSource
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $upgrade = Join-Path $build $upgradeName
    $sources = @('SwitchPublic.cs', 'PublicSwitchRuntime.cs', 'PublicSwitchStart.cs') | ForEach-Object { Join-Path $PSScriptRoot $_ }
    & $csc /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll "/resource:$setup,public-setup" "/out:$upgrade" $metadataSource @sources
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $upgrade -PathType Leaf)) { throw 'Public upgrade compilation failed' }
    if ($windowsSigning) {
        & $SignToolPath sign /s My /sha1 $WindowsPublisherThumbprint /fd SHA256 /tr $TimestampUrl /td SHA256 $upgrade
        if ($LASTEXITCODE -ne 0) { throw 'Windows wrapper signing failed' }
    }
    Confirm-WindowsArtifact $upgrade
}
$release = if ($ReleaseDirectory) { $ReleaseDirectory } elseif ($platformBuild) { Join-Path $build 'release' } else { Join-Path $root 'release' }
[IO.Directory]::CreateDirectory($release) | Out-Null
if (-not $PanelOnly) {
    $archive = Join-Path $build 'Account-Server.zip'
    & (Join-Path $root 'packaging\New-AccountServerArchive.ps1') -ArchivePath $archive
    $releaseArchive = Join-Path $release 'Account-Server.zip'
    Copy-Item -LiteralPath $archive -Destination $releaseArchive -Force
    Get-FileHash -LiteralPath $releaseArchive -Algorithm SHA256 | Format-List Path,Hash
}
Copy-Item -LiteralPath $setup -Destination (Join-Path $release "$base-Setup.exe") -Force
Copy-Item -LiteralPath $manual -Destination (Join-Path $release "$base-安装与测试说明.txt") -Force
Write-Output "Verified signed payload: $signed"
Write-Output "Companion service: $service"
Get-FileHash -LiteralPath (Join-Path $release "$base-Setup.exe") -Algorithm SHA256 | Format-List Path,Hash
if (-not $platformBuild) {
    $releaseUpgrade = Join-Path $release $upgradeName
    Copy-Item -LiteralPath $upgrade -Destination $releaseUpgrade -Force
    Get-FileHash -LiteralPath $releaseUpgrade -Algorithm SHA256 | Format-List Path,Hash
}

[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ArchivePath
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$files = [ordered]@{
    'account-server.mjs' = 'account-server.mjs'
    'lib/accounts.mjs' = 'lib\accounts.mjs'
    'lib/membership.mjs' = 'lib\membership.mjs'
    'lib/model-catalog.mjs' = 'lib\model-catalog.mjs'
    'lib/service-utils.mjs' = 'lib\service-utils.mjs'
    'tools/membership-admin.mjs' = 'tools\membership-admin.mjs'
    '账号服务部署.md' = 'packaging\账号服务部署.md'
}
foreach ($source in $files.Values) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $source) -PathType Leaf)) {
        throw "Missing account server input: $source"
    }
}

Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::Open($ArchivePath, [IO.Compression.ZipArchiveMode]::Create, [Text.Encoding]::UTF8)
try {
    foreach ($entry in $files.GetEnumerator()) {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive, (Join-Path $root $entry.Value), $entry.Key, [IO.Compression.CompressionLevel]::Optimal
        )
    }
} finally {
    $archive.Dispose()
}

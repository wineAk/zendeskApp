$ErrorActionPreference = 'Stop'
$taskAppRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$taskOutputDirectory = Join-Path $taskAppRoot 'dist'
$taskManifest = Get-Content (Join-Path $taskAppRoot 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$taskZipPath = Join-Path $taskOutputDirectory ('zendesk-requester-switcher-' + $taskManifest.version + '.zip')
& node (Join-Path $PSScriptRoot 'check.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Local validation failed.' }
New-Item -ItemType Directory -Force -Path $taskOutputDirectory | Out-Null
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$taskFiles = @('manifest.json', 'translations/ja.json', 'assets/iframe.html', 'assets/style.css', 'assets/main.js', 'assets/core.js', 'assets/logo.png', 'assets/logo-small.png')
$taskStream = [IO.File]::Open($taskZipPath, [IO.FileMode]::Create)
$taskArchive = [IO.Compression.ZipArchive]::new($taskStream, [IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($taskFile in $taskFiles) {
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($taskArchive, (Join-Path $taskAppRoot $taskFile), $taskFile, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally {
  $taskArchive.Dispose()
  $taskStream.Dispose()
}
$taskArchive = [IO.Compression.ZipFile]::OpenRead($taskZipPath)
try {
  $taskEntries = @($taskArchive.Entries | ForEach-Object { $_.FullName })
  if (@(Compare-Object ($taskFiles | Sort-Object) ($taskEntries | Sort-Object)).Count -ne 0) { throw 'ZIP contents mismatch.' }
} finally { $taskArchive.Dispose() }
Write-Output "ZIP created and checked: $taskZipPath"

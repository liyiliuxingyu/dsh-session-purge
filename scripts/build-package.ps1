#Requires -Version 5.1
<#
  生成可分发 ZIP：dist\dsh-session-purge-<version>.zip
  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-package.ps1
    powershell ... -Version 0.1.1
#>
[CmdletBinding()]
param(
  [string]$Version = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$packagePath = Join-Path $root 'package.json'
if (-not (Test-Path -LiteralPath $packagePath)) { throw ('找不到 package.json：' + $packagePath) }

$packageText = [IO.File]::ReadAllText($packagePath, [Text.Encoding]::UTF8)
$package = $packageText | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($Version)) { $Version = $package.version }
if ([string]::IsNullOrWhiteSpace($Version)) { throw '无法确定版本号，请用 -Version 指定。' }

$dist = Join-Path $root 'dist'
$stage = Join-Path $dist 'stage'
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
$plugin = Join-Path $stage 'plugin'
New-Item -ItemType Directory -Force -Path $plugin | Out-Null

foreach ($item in @('package.json', 'cordis.patch.yml', 'README.md', 'DESIGN.md', 'lib')) {
  Copy-Item -LiteralPath (Join-Path $root $item) -Destination (Join-Path $plugin $item) -Recurse -Force
}
foreach ($item in @('install.cmd', 'install.ps1', 'uninstall.cmd', 'uninstall.ps1', 'README.txt')) {
  Copy-Item -LiteralPath (Join-Path $root ('packaging\' + $item)) -Destination (Join-Path $stage $item) -Force
}

$zip = Join-Path $dist ('dsh-session-purge-' + $Version + '.zip')
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal -Force
Remove-Item -LiteralPath $stage -Recurse -Force

Write-Host ('已生成：' + $zip) -ForegroundColor Green
Write-Host ('大小：' + (Get-Item -LiteralPath $zip).Length + ' 字节')

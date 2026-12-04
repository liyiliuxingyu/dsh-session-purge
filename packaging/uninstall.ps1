#Requires -Version 5.1
<#
  从本机 DeepSeek Harness profile 中移除 dsh-session-purge。
    -DshHome <目录>   默认取 DSH_HOME，否则 %USERPROFILE%\.dsh
    -Profile <名称>   默认优先 desktop，否则唯一的 profile
    -KeepFiles        保留 %DSH_HOME%\plugins\dsh-session-purge
#>
[CmdletBinding()]
param(
  [string]$DshHome = '',
  [string]$Profile = '',
  [switch]$KeepFiles
)

$ErrorActionPreference = 'Stop'
$PluginName = 'dsh-session-purge'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Stop-Uninstall([string]$Message) {
  Write-Host ''
  Write-Host ('卸载失败：' + $Message) -ForegroundColor Red
  exit 1
}

function Remove-LinkPath([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if ($null -eq $item) { return }
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    $item.Delete()
  } else {
    Remove-Item -LiteralPath $Path -Recurse -Force
  }
}

function Resolve-Profile([string]$ProfilesRoot, [string]$Requested) {
  $all = @(Get-ChildItem -LiteralPath $ProfilesRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { Test-Path (Join-Path $_.FullName 'package.json') })
  if ($all.Count -eq 0) { Stop-Uninstall '找不到任何 DSH profile。' }
  if (-not [string]::IsNullOrWhiteSpace($Requested)) {
    if (-not (Test-Path (Join-Path (Join-Path $ProfilesRoot $Requested) 'package.json'))) {
      Stop-Uninstall ('profile 不存在：' + $Requested + '。可用：' + (($all | ForEach-Object { $_.Name }) -join ', '))
    }
    return $Requested
  }
  $desktop = @($all | Where-Object { $_.Name -eq 'desktop' })
  if ($desktop.Count -gt 0) { return 'desktop' }
  if ($all.Count -eq 1) { return $all[0].Name }
  Stop-Uninstall ('存在多个 profile，请用 -Profile 指定：' + (($all | ForEach-Object { $_.Name }) -join ', '))
}

if ([string]::IsNullOrWhiteSpace($DshHome)) {
  if (-not [string]::IsNullOrWhiteSpace($env:DSH_HOME)) { $DshHome = $env:DSH_HOME }
  elseif (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
}
if ([string]::IsNullOrWhiteSpace($DshHome)) { Stop-Uninstall '无法确定 DSH 数据目录，请用 -DshHome 指定。' }
$DshHome = [IO.Path]::GetFullPath($DshHome)
$profilesRoot = Join-Path $DshHome 'profiles'
if (-not (Test-Path -LiteralPath $profilesRoot)) { Stop-Uninstall ('找不到 profiles 目录：' + $profilesRoot) }

$Profile = Resolve-Profile $profilesRoot $Profile
$profileDir = Join-Path $profilesRoot $Profile
$manifestPath = Join-Path $profileDir 'package.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { Stop-Uninstall ('profile 不存在：' + $Profile) }

Write-Host ''
Write-Host ('DSH 数据目录：' + $DshHome)
Write-Host ('目标 profile：' + $Profile)

$backupPath = $manifestPath + '.' + $PluginName + '.bak'
Copy-Item -LiteralPath $manifestPath -Destination $backupPath -Force
$text = [IO.File]::ReadAllText($manifestPath, [Text.Encoding]::UTF8)
$manifest = $text | ConvertFrom-Json

if ($null -ne $manifest.PSObject.Properties['dependencies']) {
  $dependencies = $manifest.dependencies
  if ($null -ne $dependencies.PSObject.Properties[$PluginName]) {
    $dependencies.PSObject.Properties.Remove($PluginName)
  }
  $remaining = @($dependencies.PSObject.Properties | ForEach-Object { $_.Name })
  if ($remaining.Count -eq 0) {
    $manifest.PSObject.Properties.Remove('dependencies')
  }
}
if ($null -ne $manifest.PSObject.Properties['dsh']) {
  if ($null -ne $manifest.dsh.PSObject.Properties['profile']) {
    if ($null -ne $manifest.dsh.profile.PSObject.Properties['bundles']) {
      $bundles = @($manifest.dsh.profile.bundles) | Where-Object { $_ -ne $PluginName }
      $manifest.dsh.profile.bundles = @($bundles)
    }
  }
}

$json = $manifest | ConvertTo-Json -Depth 100
[IO.File]::WriteAllText($manifestPath, $json + [Environment]::NewLine, $Utf8NoBom)
Write-Host ('已更新 profile 清单，备份：' + $backupPath)

Remove-LinkPath (Join-Path (Join-Path $profileDir 'node_modules') $PluginName)
Write-Host '已移除 node_modules 中的插件链接。'

if (-not $KeepFiles) {
  $installDir = Join-Path (Join-Path $DshHome 'plugins') $PluginName
  if (Test-Path -LiteralPath $installDir) {
    Remove-Item -LiteralPath $installDir -Recurse -Force
    Write-Host ('已删除插件文件：' + $installDir)
  }
}

Write-Host ''
Write-Host '卸载完成。请完全退出并重新启动 DeepSeek Harness。' -ForegroundColor Green
exit 0

#Requires -Version 5.1
<#
  安装 dsh-session-purge 到本机 DeepSeek Harness 的 profile。
  可双击 install.cmd 运行，也可手动执行：
    powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
  参数：
    -DshHome <目录>   默认取 DSH_HOME，否则 %USERPROFILE%\.dsh
    -Profile <名称>   默认优先 desktop，否则唯一的 profile
    -Force            应用正在运行时不再询问
#>
[CmdletBinding()]
param(
  [string]$DshHome = '',
  [string]$Profile = '',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$PluginName = 'dsh-session-purge'
$SourceDir = Join-Path $PSScriptRoot 'plugin'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Stop-Install([string]$Message) {
  Write-Host ''
  Write-Host ('安装失败：' + $Message) -ForegroundColor Red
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
  if ($all.Count -eq 0) { Stop-Install '找不到任何 DSH profile。请先启动一次 DeepSeek Harness。' }
  if (-not [string]::IsNullOrWhiteSpace($Requested)) {
    if (-not (Test-Path (Join-Path (Join-Path $ProfilesRoot $Requested) 'package.json'))) {
      Stop-Install ('profile 不存在：' + $Requested + '。可用：' + (($all | ForEach-Object { $_.Name }) -join ', '))
    }
    return $Requested
  }
  $desktop = @($all | Where-Object { $_.Name -eq 'desktop' })
  if ($desktop.Count -gt 0) { return 'desktop' }
  if ($all.Count -eq 1) { return $all[0].Name }
  Stop-Install ('存在多个 profile，请用 -Profile 指定：' + (($all | ForEach-Object { $_.Name }) -join ', '))
}

if (-not (Test-Path (Join-Path $SourceDir 'package.json'))) {
  Stop-Install '安装包不完整：缺少 plugin\package.json。请先完整解压 ZIP，不要直接在压缩包里运行。'
}
if (-not (Test-Path (Join-Path $SourceDir 'lib\client.js'))) {
  Stop-Install '安装包不完整：缺少 plugin\lib\client.js。请重新解压。'
}

if ([string]::IsNullOrWhiteSpace($DshHome)) {
  if (-not [string]::IsNullOrWhiteSpace($env:DSH_HOME)) { $DshHome = $env:DSH_HOME }
  elseif (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
}
if ([string]::IsNullOrWhiteSpace($DshHome)) {
  Stop-Install '无法确定 DSH 数据目录，请用 -DshHome 指定。'
}
$DshHome = [IO.Path]::GetFullPath($DshHome)
if (-not (Test-Path -LiteralPath $DshHome)) {
  Stop-Install ('找不到 DSH 数据目录：' + $DshHome + '。请先启动一次 DeepSeek Harness，或用 -DshHome 指定。')
}
$profilesRoot = Join-Path $DshHome 'profiles'
if (-not (Test-Path -LiteralPath $profilesRoot)) {
  Stop-Install ('找不到 profiles 目录：' + $profilesRoot)
}

$running = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($running.Count -gt 0 -and -not $Force) {
  Write-Host '检测到 DeepSeek Harness 正在运行。' -ForegroundColor Yellow
  Write-Host '安装会在下次启动时生效，但建议先完全退出应用。'
  $answer = Read-Host '仍要继续吗？(y/N)'
  if ($answer -notmatch '^[Yy]') { Write-Host '已取消。'; exit 1 }
}

$Profile = Resolve-Profile $profilesRoot $Profile
$profileDir = Join-Path $profilesRoot $Profile

Write-Host ''
Write-Host ('DSH 数据目录：' + $DshHome)
Write-Host ('目标 profile：' + $Profile)

$installDir = Join-Path (Join-Path $DshHome 'plugins') $PluginName
New-Item -ItemType Directory -Force -Path (Split-Path $installDir -Parent) | Out-Null
if (Test-Path -LiteralPath $installDir) {
  Remove-Item -LiteralPath $installDir -Recurse -Force
}
Copy-Item -LiteralPath $SourceDir -Destination $installDir -Recurse -Force
Write-Host ('插件文件：' + $installDir)

$manifestPath = Join-Path $profileDir 'package.json'
$backupPath = $manifestPath + '.' + $PluginName + '.bak'
Copy-Item -LiteralPath $manifestPath -Destination $backupPath -Force

$text = [IO.File]::ReadAllText($manifestPath, [Text.Encoding]::UTF8)
$manifest = $text | ConvertFrom-Json
if ($null -eq $manifest.PSObject.Properties['dependencies']) {
  $manifest | Add-Member -NotePropertyName dependencies -NotePropertyValue (New-Object psobject)
}
if ($null -eq $manifest.dependencies) {
  $manifest.dependencies = New-Object psobject
}
$manifest.dependencies | Add-Member -NotePropertyName $PluginName -NotePropertyValue ('link:' + $installDir) -Force

if ($null -eq $manifest.PSObject.Properties['dsh']) {
  Stop-Install '该 profile 的 package.json 缺少 dsh 字段，不是有效的 DSH profile。'
}
if ($null -eq $manifest.dsh.PSObject.Properties['profile']) {
  Stop-Install '该 profile 的 package.json 缺少 dsh.profile 字段。'
}
if ($null -eq $manifest.dsh.profile.PSObject.Properties['bundles']) {
  $manifest.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @()
}
$bundles = @($manifest.dsh.profile.bundles)
if ($bundles -notcontains $PluginName) { $bundles = @($bundles) + $PluginName }
$manifest.dsh.profile.bundles = @($bundles)

$json = $manifest | ConvertTo-Json -Depth 100
[IO.File]::WriteAllText($manifestPath, $json + [Environment]::NewLine, $Utf8NoBom)
Write-Host ('profile 清单：' + $manifestPath)
Write-Host ('清单备份：' + $backupPath)

$nodeModules = Join-Path $profileDir 'node_modules'
New-Item -ItemType Directory -Force -Path $nodeModules | Out-Null
$linkPath = Join-Path $nodeModules $PluginName
Remove-LinkPath $linkPath
$linked = $false
try {
  New-Item -ItemType Junction -Path $linkPath -Target $installDir -ErrorAction Stop | Out-Null
  $linked = $true
} catch {
  $linked = $false
}
if (-not $linked) {
  Copy-Item -LiteralPath $installDir -Destination $linkPath -Recurse -Force
  Write-Host '已把插件复制进 node_modules（当前系统不支持目录联接）。'
} else {
  Write-Host '已在 node_modules 创建目录联接。'
}

$checkText = [IO.File]::ReadAllText($manifestPath, [Text.Encoding]::UTF8)
$check = $checkText | ConvertFrom-Json
if (@($check.dsh.profile.bundles) -notcontains $PluginName) {
  Stop-Install '写入后校验失败：bundle 未登记到 profile。'
}
if (-not (Test-Path (Join-Path $linkPath 'package.json'))) {
  Stop-Install '写入后校验失败：node_modules 链接无效。'
}

Write-Host ''
Write-Host '安装完成。' -ForegroundColor Green
Write-Host '请完全退出并重新启动 DeepSeek Harness（浏览器刷新不够）。'
Write-Host '重启后：左侧会话上右键，或会话标题“更多操作”，选择“永久删除会话…”。'
Write-Host ''
Write-Host ('卸载：双击 uninstall.cmd，或执行 uninstall.ps1 -Profile ' + $Profile)
exit 0

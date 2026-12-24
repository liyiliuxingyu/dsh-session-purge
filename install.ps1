<#
.SYNOPSIS
Install dsh-session-purge into a DeepSeek Harness profile.

.EXAMPLE
./install.ps1
./install.ps1 -Profile desktop
./install.ps1 -DshCli 'D:\apps\DeepSeek_Harness\resources\runtime\cli\bin\dsh.cmd'
#>
param(
  [string]$Profile = 'desktop',
  [string]$DshCli = ''
)

$ErrorActionPreference = 'Stop'
$package = $PSScriptRoot
if (-not (Test-Path (Join-Path $package 'package.json'))) {
  throw "当前目录不是插件包：$package"
}

$candidates = @()
if ($DshCli -ne '') { $candidates += $DshCli }
$command = Get-Command dsh -ErrorAction SilentlyContinue
if ($command -ne $null) { $candidates += $command.Source }
if (-not [string]::IsNullOrWhiteSpace($env:DSH_INSTALL_DIR)) {
  $installMarker = '\resources\app.asar\'
  $markerIndex = $env:DSH_INSTALL_DIR.IndexOf($installMarker, [StringComparison]::OrdinalIgnoreCase)
  if ($markerIndex -gt 0) {
    $candidates += (Join-Path $env:DSH_INSTALL_DIR.Substring(0, $markerIndex) 'resources\runtime\cli\bin\dsh.cmd')
  }
}
$candidates += 'C:\apps\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
$candidates += 'D:\apps\DeepSeek_Harness\resources\runtime\cli\bin\dsh.cmd'

$cli = $candidates | Where-Object { $_ -ne '' -and (Test-Path $_) } | Select-Object -First 1
if ($cli -eq $null) {
  throw "找不到 dsh CLI。请用 -DshCli 指向 dsh.cmd，例如安装目录的 resources\runtime\cli\bin\dsh.cmd。"
}

Write-Host "使用 CLI: $cli"
& $cli plugin --profile $Profile add $package
if ($LASTEXITCODE -ne 0) { throw "安装失败（exit $LASTEXITCODE）" }

Write-Host ""
Write-Host "已安装到 profile '$Profile'。"
Write-Host "请完全退出并重新启动 DeepSeek Harness；浏览器刷新不会加载新插件。"
Write-Host "重启后可在会话列表或会话标题上右键使用「永久删除会话…」。"

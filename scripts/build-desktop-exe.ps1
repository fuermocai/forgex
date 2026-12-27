# Build a Windows x64 ForgeX installer into a fresh, timestamped output folder.
# Run from any directory:
#   powershell -ExecutionPolicy Bypass -File scripts\build-desktop-exe.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\build-desktop-exe.ps1 -OutputName preview-1

[CmdletBinding()]
param(
  [string]$OutputName = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$desktopRoot = Join-Path $repoRoot 'apps\desktop'

if (-not $OutputName) {
  $OutputName = 'build-{0}' -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
}
if ($OutputName -notmatch '^[A-Za-z0-9._-]+$') {
  throw 'OutputName 只能包含英文字母、数字、点、下划线和连字符。'
}

$outputRelative = "release/$OutputName"
$outputPath = Join-Path $desktopRoot "release\$OutputName"
if (Test-Path -LiteralPath $outputPath) {
  throw "输出目录已存在，为避免覆盖请换一个名称：$outputPath"
}

$pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
if (-not $pnpm) { throw '未找到 pnpm.cmd，请先安装 pnpm。' }

function Invoke-Native {
  param([string]$FilePath, [string[]]$NativeArgs, [string]$What)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $FilePath @NativeArgs
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  if ($exitCode -ne 0) { throw "$What 失败（退出码 $exitCode）" }
}

$manifest = Get-Content -LiteralPath (Join-Path $desktopRoot 'package.json') -Raw | ConvertFrom-Json
Push-Location $desktopRoot
try {
  Write-Host '==> 构建桌面端（类型检查、Electron 输出和 Windows SRT helper）' -ForegroundColor Cyan
  Invoke-Native -FilePath $pnpm.Source -NativeArgs @('build') -What '桌面端构建'

  Write-Host "==> 生成 Windows x64 安装包：$outputPath" -ForegroundColor Cyan
  Invoke-Native -FilePath $pnpm.Source -NativeArgs @('exec', 'electron-builder', '--win', 'nsis', "-c.directories.output=$outputRelative") -What 'Electron 安装包打包'
} finally {
  Pop-Location
}

$installerPath = Join-Path $outputPath "ForgeX-$($manifest.version)-win-x64.exe"
if (-not (Test-Path -LiteralPath $installerPath)) {
  throw "打包命令已结束，但未找到预期安装包：$installerPath"
}
Write-Host "[OK] EXE 已生成：$installerPath" -ForegroundColor Green

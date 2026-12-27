# Build the CLI npm tarballs into a fresh, timestamped output folder.
# Run from any directory:
#   powershell -ExecutionPolicy Bypass -File scripts\build-cli-package.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\build-cli-package.ps1 -OutputName preview-1

[CmdletBinding()]
param(
  [string]$OutputName = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

if (-not $OutputName) {
  $OutputName = 'build-{0}' -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
}
if ($OutputName -notmatch '^[A-Za-z0-9._-]+$') {
  throw 'OutputName 只能包含英文字母、数字、点、下划线和连字符。'
}

$outputRelative = "release/cli/$OutputName"
$outputPath = Join-Path $repoRoot "release\cli\$OutputName"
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

Push-Location $repoRoot
try {
  Write-Host '==> 构建 CLI npm 内容' -ForegroundColor Cyan
  Invoke-Native -FilePath $pnpm.Source -NativeArgs @('build:npm') -What 'CLI npm 构建'

  Write-Host "==> 生成 tarball：$outputPath" -ForegroundColor Cyan
  Invoke-Native -FilePath 'node' -NativeArgs @('scripts/pack-npm.mjs', '--output-dir', $outputRelative) -What 'CLI npm 打包'
} finally {
  Pop-Location
}

$packages = @(Get-ChildItem -LiteralPath $outputPath -Filter '*.tgz' -File -ErrorAction SilentlyContinue)
if ($packages.Count -eq 0) {
  throw "打包命令已结束，但输出目录中没有 .tgz：$outputPath"
}
Write-Host '[OK] CLI 包已生成：' -ForegroundColor Green
foreach ($package in $packages) {
  Write-Host "  $($package.FullName)"
}

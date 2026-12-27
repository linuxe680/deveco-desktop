# DevEco Code Desktop · Windows 10/11 构建脚本
# 用法: powershell -ExecutionPolicy Bypass -File .\build.ps1 [-Target x86_64-pc-windows-msvc]
param(
  [string]$Target = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location (Join-Path $Root "src-tauri")

Write-Host "==> 检查 Node.js 与 Rust 工具链" -ForegroundColor Cyan
node --version
cargo --version

if ($Target) {
  Write-Host "==> 构建目标: $Target" -ForegroundColor Cyan
  cargo tauri build --target $Target --bundles all
  $Out = Join-Path $Root "src-tauri\target\$Target\release\bundle"
} else {
  Write-Host "==> 构建本机目标" -ForegroundColor Cyan
  cargo tauri build --bundles all
  $Out = Join-Path $Root "src-tauri\target\release\bundle"
}

Write-Host "==> 产物目录: $Out" -ForegroundColor Green
Get-ChildItem -Path $Out -Recurse -File -Include *.exe,*.msi | ForEach-Object { Write-Host ("  " + $_.FullName) }

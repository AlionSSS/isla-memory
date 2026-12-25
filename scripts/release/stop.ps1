# Isla Memory 便携版优雅停止脚本（Windows PowerShell 5.1+）
# 校验进程身份后优先调用本机鉴权停机接口 POST /__internal/shutdown，超时后再兜底强杀。
param(
  [int]$TimeoutSeconds = 15
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false

$root = $PSScriptRoot
$envFile = Join-Path $root 'core.env'

function Import-CoreEnv([string]$path) {
  if (-not (Test-Path $path)) { return }
  foreach ($line in (Get-Content -Path $path -Encoding UTF8)) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
    $idx = $trimmed.IndexOf('=')
    if ($idx -le 0) { continue }
    $key = $trimmed.Substring(0, $idx).Trim()
    $val = $trimmed.Substring($idx + 1).Trim()
    if ($val.Length -ge 2) {
      if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
        $val = $val.Substring(1, $val.Length - 2)
      }
    }
    if (-not $key) { continue }
    $existing = [Environment]::GetEnvironmentVariable($key, 'Process')
    if ($null -eq $existing -or $existing -eq '') {
      [Environment]::SetEnvironmentVariable($key, $val, 'Process')
    }
  }
}

function Normalize-BasePath([string]$raw) {
  if ($null -eq $raw -or $raw.Trim() -eq '' -or $raw.Trim() -eq '/') { return '' }
  $clean = $raw.Trim()
  if (-not $clean.StartsWith('/')) { $clean = '/' + $clean }
  return $clean.TrimEnd('/')
}

function Invoke-Healthz([string]$url) {
  try {
    $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2
    if ($resp.StatusCode -ne 200) { return $null }
    $json = $resp.Content | ConvertFrom-Json
    if ($json.ok -eq $true -and $json.service -eq 'isla-memory') { return $json }
    return $null
  } catch {
    return $null
  }
}

function Find-MatchingNodeProcesses([string]$targetDataDir, [int]$expectedPid) {
  $escapedDir = [regex]::Escape($targetDataDir)
  $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'webui-cli\.js' -and $_.CommandLine -match $escapedDir })
  if ($expectedPid -gt 0) {
    $byPid = @($procs | Where-Object { [int]$_.ProcessId -eq $expectedPid })
    if ($byPid.Count -gt 0) { return $byPid }
  }
  return $procs
}

Import-CoreEnv $envFile

$dataDirRaw = if ($env:ISLA_MEMORY_DATA_DIR) { $env:ISLA_MEMORY_DATA_DIR.Trim() } else { '.\data' }
if ([IO.Path]::IsPathRooted($dataDirRaw)) {
  $dataDir = [IO.Path]::GetFullPath($dataDirRaw)
} else {
  $dataDir = [IO.Path]::GetFullPath((Join-Path $root $dataDirRaw))
}

$pidFile = Join-Path $dataDir 'core.pid'
$listenHost = if ($env:ISLA_MEMORY_HOST) { $env:ISLA_MEMORY_HOST.Trim() } else { '127.0.0.1' }
$port = if ($env:ISLA_MEMORY_PORT) { [int]$env:ISLA_MEMORY_PORT.Trim() } else { 17422 }
$basePath = Normalize-BasePath $env:ISLA_MEMORY_BASE_PATH
$targetPid = 0

if (Test-Path $pidFile) {
  try {
    $pidInfo = Get-Content -Path $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($pidInfo.pid) { $targetPid = [int]$pidInfo.pid }
    if ($pidInfo.host) { $listenHost = [string]$pidInfo.host }
    if ($pidInfo.port) { $port = [int]$pidInfo.port }
    if ($null -ne $pidInfo.basePath) { $basePath = Normalize-BasePath ([string]$pidInfo.basePath) }
    if ($pidInfo.dataDir) { $dataDir = [string]$pidInfo.dataDir }
  } catch {
    Write-Host "提示：无法解析 $pidFile，将尝试按数据目录匹配进程。" -ForegroundColor Yellow
  }
}

$displayHost = if ($listenHost -eq '0.0.0.0' -or $listenHost -eq '::') { '127.0.0.1' } else { $listenHost }
$healthUrl = "http://${displayHost}:${port}${basePath}/healthz"
$shutdownUrl = "http://${displayHost}:${port}${basePath}/__internal/shutdown"
$shutdownTokenFile = Join-Path $dataDir '.shutdown-token'

$targets = @(Find-MatchingNodeProcesses $dataDir $targetPid)
$health = Invoke-Healthz $healthUrl

if ($targets.Count -eq 0 -and $null -eq $health) {
  if (Test-Path $pidFile) { Remove-Item -Path $pidFile -Force -ErrorAction SilentlyContinue }
  Write-Host '没有运行中的 Isla Memory 服务。' -ForegroundColor Yellow
  exit 0
}

$gracefulSent = $false
if ($null -ne $health -and (Test-Path $shutdownTokenFile)) {
  try {
    $token = (Get-Content -Path $shutdownTokenFile -Raw -Encoding UTF8).Trim()
    if ($token) {
      Write-Host "正在请求 Isla Memory 优雅停止（$shutdownUrl）..."
      $null = Invoke-WebRequest -Uri $shutdownUrl -Method Post -UseBasicParsing -TimeoutSec 5 `
        -Headers @{ Authorization = "Bearer $token" }
      $gracefulSent = $true
    }
  } catch {
    Write-Host "优雅停机请求失败：$($_.Exception.Message)" -ForegroundColor Yellow
  }
}

if ($gracefulSent) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    $left = @(Find-MatchingNodeProcesses $dataDir $targetPid)
    $stillUp = Invoke-Healthz $healthUrl
    if ($left.Count -eq 0 -and $null -eq $stillUp) {
      if (Test-Path $pidFile) { Remove-Item -Path $pidFile -Force -ErrorAction SilentlyContinue }
      Write-Host 'Isla Memory 已优雅停止。' -ForegroundColor Green
      exit 0
    }
    Start-Sleep -Milliseconds 300
  }
  Write-Host "警告：等待 ${TimeoutSeconds} 秒后进程仍未退出，准备兜底强杀。" -ForegroundColor Yellow
}

$left = @(Find-MatchingNodeProcesses $dataDir $targetPid)
if ($left.Count -gt 0) {
  $ids = ($left | ForEach-Object { $_.ProcessId }) -join ', '
  Write-Host "正在强制停止进程（PID $ids）..." -ForegroundColor Yellow
  foreach ($proc in $left) {
    Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction SilentlyContinue
  }
  $killDeadline = (Get-Date).AddSeconds(5)
  do {
    Start-Sleep -Milliseconds 300
    $left = @(Find-MatchingNodeProcesses $dataDir $targetPid)
  } while ($left.Count -gt 0 -and (Get-Date) -lt $killDeadline)
}

if ($left.Count -gt 0) {
  Write-Host "停止失败：仍有 $($left.Count) 个进程未退出，请在任务管理器中检查。" -ForegroundColor Red
  exit 1
}

if (Test-Path $pidFile) { Remove-Item -Path $pidFile -Force -ErrorAction SilentlyContinue }
Write-Host 'Isla Memory 已停止。' -ForegroundColor Green
exit 0

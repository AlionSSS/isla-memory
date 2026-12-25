# Isla Memory 便携版状态查询脚本（Windows PowerShell 5.1+）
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

Import-CoreEnv $envFile

$listenHost = if ($env:ISLA_MEMORY_HOST) { $env:ISLA_MEMORY_HOST.Trim() } else { '127.0.0.1' }
$port = if ($env:ISLA_MEMORY_PORT) { [int]$env:ISLA_MEMORY_PORT.Trim() } else { 17422 }
$basePath = Normalize-BasePath $env:ISLA_MEMORY_BASE_PATH
$dataDirRaw = if ($env:ISLA_MEMORY_DATA_DIR) { $env:ISLA_MEMORY_DATA_DIR.Trim() } else { '.\data' }
if ([IO.Path]::IsPathRooted($dataDirRaw)) {
  $dataDir = [IO.Path]::GetFullPath($dataDirRaw)
} else {
  $dataDir = [IO.Path]::GetFullPath((Join-Path $root $dataDirRaw))
}

$pidFile = Join-Path $dataDir 'core.pid'
$recordedPid = 0
if (Test-Path $pidFile) {
  try {
    $pidInfo = Get-Content -Path $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($pidInfo.pid) { $recordedPid = [int]$pidInfo.pid }
    if ($pidInfo.host) { $listenHost = [string]$pidInfo.host }
    if ($pidInfo.port) { $port = [int]$pidInfo.port }
    if ($null -ne $pidInfo.basePath) { $basePath = Normalize-BasePath ([string]$pidInfo.basePath) }
    if ($pidInfo.dataDir) { $dataDir = [string]$pidInfo.dataDir }
  } catch {
    Write-Host "警告：PID 文件损坏 ($pidFile)" -ForegroundColor Yellow
  }
}

$displayHost = if ($listenHost -eq '0.0.0.0' -or $listenHost -eq '::') { '127.0.0.1' } else { $listenHost }
$baseUrl = "http://${displayHost}:${port}${basePath}/"
$healthUrl = "http://${displayHost}:${port}${basePath}/healthz"
$logDir = Join-Path $root 'logs'

Write-Host '=== Isla Memory 状态 ===' -ForegroundColor Cyan
Write-Host "控制台地址：$baseUrl"
Write-Host "数据目录  ：$dataDir"

$escapedDir = [regex]::Escape($dataDir)
$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'webui-cli\.js' -and $_.CommandLine -match $escapedDir })

if ($procs.Count -eq 0) {
  Write-Host '进程状态  ：未运行' -ForegroundColor Yellow
} else {
  foreach ($entry in $procs) {
    $proc = Get-Process -Id ([int]$entry.ProcessId) -ErrorAction SilentlyContinue
    if ($null -ne $proc) {
      Write-Host ("进程状态  ：运行中（PID {0}，内存 {1} MiB，启动于 {2}）" -f `
        $proc.Id, [math]::Round($proc.WorkingSet64 / 1MB, 1), $proc.StartTime.ToString('yyyy-MM-dd HH:mm:ss')) -ForegroundColor Green
    } else {
      Write-Host "进程状态  ：PID $($entry.ProcessId)（无法读取进程详情）"
    }
  }
}

try {
  $resp = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 2
  $json = $resp.Content | ConvertFrom-Json
  if ($resp.StatusCode -eq 200 -and $json.ok -eq $true -and $json.service -eq 'isla-memory') {
    Write-Host "健康检查  ：正常（版本 $($json.version)）" -ForegroundColor Green
  } else {
    Write-Host "健康检查  ：响应异常（HTTP $($resp.StatusCode)）" -ForegroundColor Yellow
  }
} catch {
  Write-Host "健康检查  ：不可达（$healthUrl）" -ForegroundColor Yellow
}

$authFile = Join-Path $dataDir '.webui-auth.json'
if (Test-Path $authFile) {
  Write-Host '管理员鉴权：已初始化（.webui-auth.json）'
} elseif ($env:ISLA_MEMORY_ADMIN_TOKEN) {
  Write-Host '管理员鉴权：由环境变量 ISLA_MEMORY_ADMIN_TOKEN 提供'
} else {
  Write-Host '管理员鉴权：未初始化（首次打开本机控制台进行设置）' -ForegroundColor Cyan
}

if (Test-Path $logDir) {
  $latestErr = Get-ChildItem -Path $logDir -Filter 'core-*.err.log' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime | Select-Object -Last 1
  if ($null -ne $latestErr) {
    Write-Host ("最新错误日志：{0}（{1}）" -f $latestErr.Name, $latestErr.LastWriteTime.ToString('MM-dd HH:mm:ss'))
    if ($latestErr.Length -gt 0) {
      Get-Content -Path $latestErr.FullName -Encoding UTF8 -Tail 10 | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkYellow }
    } else {
      Write-Host '  （空）' -ForegroundColor DarkGray
    }
  } else {
    Write-Host '最新错误日志：无'
  }
}
exit 0

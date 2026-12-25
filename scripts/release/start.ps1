# Isla Memory 便携版启动脚本（Windows PowerShell 5.1+）
# 读取可选 core.env，校验运行时与端口占用，后台启动并等待 /healthz 就绪。
param(
  [switch]$NoBrowser,
  [int]$TimeoutSeconds = 20
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false

$root = $PSScriptRoot
$appDir = Join-Path $root 'app'
$coreCli = Join-Path $appDir 'dist\webui-cli.js'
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
    # 已有进程环境变量优先于 core.env
    $existing = [Environment]::GetEnvironmentVariable($key, 'Process')
    if ($null -eq $existing -or $existing -eq '') {
      [Environment]::SetEnvironmentVariable($key, $val, 'Process')
    }
  }
}

function Parse-EnvBool([string]$raw, [bool]$defaultValue) {
  if ($null -eq $raw -or $raw.Trim() -eq '') { return $defaultValue }
  $norm = $raw.Trim().ToLowerInvariant()
  if ($norm -in @('1', 'true', 'yes', 'on')) { return $true }
  if ($norm -in @('0', 'false', 'no', 'off')) { return $false }
  return $defaultValue
}

function Test-NodeVersionSupported([string]$nodeExe) {
  try {
    $raw = (& $nodeExe -p 'process.versions.node' 2>$null).Trim()
    if ($raw -notmatch '^(\d+)\.(\d+)\.(\d+)') { return @{ Ok = $false; Version = $raw } }
    $major = [int]$matches[1]
    $minor = [int]$matches[2]
    $ok = (($major -eq 22 -and $minor -ge 19) -or ($major -ge 24))
    return @{ Ok = $ok; Version = $raw }
  } catch {
    return @{ Ok = $false; Version = 'unknown' }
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
    if ($json.ok -eq $true -and $json.service -eq 'isla-memory') {
      return $json
    }
    return $null
  } catch {
    return $null
  }
}

function Test-TcpPortInUse([string]$targetHost, [int]$targetPort) {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect($targetHost, $targetPort, $null, $null)
    $connected = $iar.AsyncWaitHandle.WaitOne(500, $false)
    if ($connected -and $client.Connected) {
      $client.EndConnect($iar)
      return $true
    }
    return $false
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

Import-CoreEnv $envFile

$listenHost = if ($env:ISLA_MEMORY_HOST) { $env:ISLA_MEMORY_HOST.Trim() } else { '127.0.0.1' }
$portRaw = if ($env:ISLA_MEMORY_PORT) { $env:ISLA_MEMORY_PORT.Trim() } else { '17422' }
$port = 0
if (-not [int]::TryParse($portRaw, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
  Write-Host "启动失败：无效端口 ISLA_MEMORY_PORT=$portRaw" -ForegroundColor Red
  exit 1
}

$dataDirRaw = if ($env:ISLA_MEMORY_DATA_DIR) { $env:ISLA_MEMORY_DATA_DIR.Trim() } else { '.\data' }
if ([IO.Path]::IsPathRooted($dataDirRaw)) {
  $dataDir = [IO.Path]::GetFullPath($dataDirRaw)
} else {
  $dataDir = [IO.Path]::GetFullPath((Join-Path $root $dataDirRaw))
}

$basePath = Normalize-BasePath $env:ISLA_MEMORY_BASE_PATH
$trustProxy = Parse-EnvBool $env:ISLA_MEMORY_TRUST_PROXY $false
$openBrowser = Parse-EnvBool $env:ISLA_MEMORY_OPEN_BROWSER $true
$displayHost = if ($listenHost -eq '0.0.0.0' -or $listenHost -eq '::') { '127.0.0.1' } else { $listenHost }
$baseUrl = "http://${displayHost}:${port}${basePath}/"
$healthUrl = "http://${displayHost}:${port}${basePath}/healthz"

if (-not (Test-Path $coreCli)) {
  Write-Host "启动失败：找不到主程序 $coreCli" -ForegroundColor Red
  Write-Host '请确认压缩包已完整解压，勿只复制单个脚本。' -ForegroundColor Yellow
  exit 1
}

$bundledNode = Join-Path $root 'runtime\node.exe'
if (Test-Path $bundledNode) {
  $nodeExe = $bundledNode
} else {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($null -eq $nodeCmd) {
    Write-Host '启动失败：未找到内置 runtime\node.exe，且系统 PATH 中也没有 node.exe。' -ForegroundColor Red
    exit 1
  }
  $nodeExe = $nodeCmd.Source
}

$nodeCheck = Test-NodeVersionSupported $nodeExe
if (-not $nodeCheck.Ok) {
  Write-Host "启动失败：Node.js 版本 $($nodeCheck.Version) 不受支持（需要 ^22.19.0 或 >=24.0.0）。" -ForegroundColor Red
  exit 1
}

$logDir = Join-Path $root 'logs'
$null = New-Item -ItemType Directory -Path $dataDir -Force
$null = New-Item -ItemType Directory -Path $logDir -Force
$pidFile = Join-Path $dataDir 'core.pid'

# 检查是否已有运行中的本实例
if (Test-Path $pidFile) {
  try {
    $pidInfo = Get-Content -Path $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $oldPid = [int]$pidInfo.pid
    $oldProc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
    if ($null -ne $oldProc) {
      $oldHost = if ($pidInfo.host -and $pidInfo.host -ne '0.0.0.0' -and $pidInfo.host -ne '::') { $pidInfo.host } else { '127.0.0.1' }
      $oldBasePath = Normalize-BasePath $pidInfo.basePath
      $oldHealthUrl = "http://${oldHost}:$($pidInfo.port)${oldBasePath}/healthz"
      $existingHealth = Invoke-Healthz $oldHealthUrl
      if ($null -ne $existingHealth) {
        Write-Host "Isla Memory 已在运行（PID $oldPid，版本 $($existingHealth.version)）：http://${oldHost}:$($pidInfo.port)${oldBasePath}/" -ForegroundColor Cyan
        if ($openBrowser -and -not $NoBrowser) {
          Start-Process "http://${oldHost}:$($pidInfo.port)${oldBasePath}/"
        }
        exit 0
      }
    }
  } catch {
    # PID 文件损坏或陈旧，后续覆盖
  }
}

# 探测端口是否已被其他程序占用
if (Test-TcpPortInUse $displayHost $port) {
  $probe = Invoke-Healthz $healthUrl
  if ($null -ne $probe) {
    Write-Host "提示：端口 $port 上已有 Isla Memory（版本 $($probe.version)）在运行：$baseUrl" -ForegroundColor Cyan
    exit 0
  }
  Write-Host "启动失败：端口 ${displayHost}:${port} 已被其他程序占用。" -ForegroundColor Red
  Write-Host '请在根目录创建 core.env 并设置 ISLA_MEMORY_PORT=其他端口 后重试。' -ForegroundColor Yellow
  exit 1
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$outLog = Join-Path $logDir "core-$stamp.out.log"
$errLog = Join-Path $logDir "core-$stamp.err.log"

$extraArgs = ''
if ($basePath) { $extraArgs += " --base-path `"$basePath`"" }
if ($trustProxy) { $extraArgs += ' --trust-proxy' }

# 通过 cmd.exe 文件重定向拉起独立 node 进程，关闭启动窗口不会终止服务。
$cmdLine = '""{0}" "{1}" --data-dir "{2}" --host {3} --port {4}{5} 1>>"{6}" 2>>"{7}""' -f `
  $nodeExe, $coreCli, $dataDir, $listenHost, $port, $extraArgs, $outLog, $errLog

$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = $env:ComSpec
$info.Arguments = "/d /c $cmdLine"
$info.WorkingDirectory = $appDir
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$null = [Diagnostics.Process]::Start($info)

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$health = $null
while ((Get-Date) -lt $deadline) {
  $health = Invoke-Healthz $healthUrl
  if ($null -ne $health) { break }
  Start-Sleep -Milliseconds 300
}

if ($null -eq $health) {
  Write-Host "启动失败：Isla Memory 在 ${TimeoutSeconds} 秒内未通过健康检查 ($healthUrl)。" -ForegroundColor Red
  foreach ($logPath in @($errLog, $outLog)) {
    if ((Test-Path $logPath) -and (Get-Item $logPath).Length -gt 0) {
      Write-Host "`n--- 最新日志：$(Split-Path $logPath -Leaf) ---" -ForegroundColor Yellow
      Get-Content -Path $logPath -Encoding UTF8 -Tail 30 | ForEach-Object { Write-Host "  $_" }
    }
  }
  exit 1
}

# 定位实际的 node.exe 子进程 PID（cmd /c 退出后仅保留匹配 dataDir 与 webui-cli.js 的 node 进程）
$escapedDataDir = [regex]::Escape($dataDir)
$nodeProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'webui-cli\.js' -and $_.CommandLine -match $escapedDataDir } |
  Sort-Object CreationDate -Descending)
$serverPid = if ($nodeProcs.Count -gt 0) { [int]$nodeProcs[0].ProcessId } else { 0 }

$pidRecord = [ordered]@{
  pid = $serverPid
  host = $listenHost
  port = $port
  basePath = $basePath
  dataDir = $dataDir
  startedAt = (Get-Date).ToString('o')
  outLog = $outLog
  errLog = $errLog
}
$utf8NoBom = New-Object Text.UTF8Encoding $false
[IO.File]::WriteAllText($pidFile, ($pidRecord | ConvertTo-Json -Depth 4) + "`n", $utf8NoBom)

Write-Host "Isla Memory 已启动（PID $serverPid，版本 $($health.version)）" -ForegroundColor Green
Write-Host "控制台地址：$baseUrl"
Write-Host "数据目录  ：$dataDir"
Write-Host "日志目录  ：$logDir"

$authFile = Join-Path $dataDir '.webui-auth.json'
if (-not (Test-Path $authFile) -and (-not $env:ISLA_MEMORY_ADMIN_TOKEN)) {
  Write-Host '首次启动提示：请在浏览器中打开控制台，在本机完成管理员访问令牌初始化。' -ForegroundColor Cyan
}

if ($openBrowser -and -not $NoBrowser) {
  Start-Process $baseUrl
}
exit 0

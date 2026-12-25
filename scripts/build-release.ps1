# 构建 Isla Memory 独立便携完整包（首期 win-x64，内置 Node 运行时、ONNX 运行时与默认离线模型）。
# 用法：
#   .\scripts\build-release.ps1
#   .\scripts\build-release.ps1 -ModelSourceDir 'D:\isla-memory\data\models\bge-small-zh-v1.5'
param(
  [ValidateSet('win-x64')][string]$Platform = 'win-x64',
  [string]$NodePath = '',
  [string]$OutputDir = '',
  [string]$OnnxRuntimeVersion = '1.31.1',
  [string]$ModelId = 'bge-small-zh-v1.5',
  [string]$ModelSourceDir = '',
  [switch]$SkipInstall,
  [switch]$KeepStaging
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false

$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) { $OutputDir = Join-Path $repoRoot 'release' }
$OutputDir = [IO.Path]::GetFullPath($OutputDir)

function Fail([string]$message) {
  Write-Host "打包中止：$message" -ForegroundColor Red
  exit 1
}

function Assert-Ps1HasBom([string]$path) {
  $bytes = [IO.File]::ReadAllBytes($path)
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  if (-not $hasBom) {
    Fail "脚本缺少 UTF-8 BOM：$path（PS 5.1 解析含中文的 .ps1 需要 BOM）"
  }
}

function Test-ModelFile([string]$path, [long]$expectedBytes, [string]$expectedSha256) {
  if (-not (Test-Path -Path $path -PathType Leaf)) { return $false }
  if ((Get-Item -Path $path).Length -ne $expectedBytes) { return $false }
  $actualHash = (Get-FileHash -Path $path -Algorithm SHA256).Hash.ToLowerInvariant()
  return ($actualHash -eq $expectedSha256.ToLowerInvariant())
}

function Get-FreeTcpPort {
  $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
  try {
    $listener.Start()
    return ([Net.IPEndPoint]$listener.LocalEndpoint).Port
  } finally {
    $listener.Stop()
  }
}

function New-PosixZipFromDirectory([string]$sourceDir, [string]$rootEntryName, [string]$zipPath) {
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $baseFull = [IO.Path]::GetFullPath($sourceDir).TrimEnd('\', '/')
  $archive = [IO.Compression.ZipFile]::Open($zipPath, [IO.Compression.ZipArchiveMode]::Create)
  try {
    # 保留空目录（如 logs/），并统一使用 POSIX '/' 分隔符以兼容跨平台解压工具。
    foreach ($dir in (Get-ChildItem -Path $baseFull -Directory -Recurse | Sort-Object FullName)) {
      $children = @(Get-ChildItem -Path $dir.FullName -Force)
      if ($children.Count -eq 0) {
        $rel = $dir.FullName.Substring($baseFull.Length).TrimStart('\', '/').Replace('\', '/')
        $null = $archive.CreateEntry("$rootEntryName/$rel/")
      }
    }
    foreach ($file in (Get-ChildItem -Path $baseFull -File -Recurse | Sort-Object FullName)) {
      $rel = $file.FullName.Substring($baseFull.Length).TrimStart('\', '/').Replace('\', '/')
      $entryName = "$rootEntryName/$rel"
      $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $archive,
        $file.FullName,
        $entryName,
        [IO.Compression.CompressionLevel]::Optimal
      )
    }
  } finally {
    $archive.Dispose()
  }
}

if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
  Fail '找不到 npm.cmd，请确认 Node.js 在 PATH 里。'
}

if (-not $NodePath) {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($null -eq $nodeCmd) { Fail '找不到 node.exe，请传入 -NodePath。' }
  $NodePath = $nodeCmd.Source
}
$NodePath = [IO.Path]::GetFullPath($NodePath)
if (-not (Test-Path $NodePath)) { Fail "找不到指定的 Node.js 可执行文件：$NodePath" }

$nodeVersion = (& $NodePath -p 'process.versions.node').Trim()
if ($nodeVersion -notmatch '^(\d+)\.(\d+)\.(\d+)') {
  Fail "无法解析 Node.js 版本：$nodeVersion"
}
$major = [int]$matches[1]
$minor = [int]$matches[2]
if (-not (($major -eq 22 -and $minor -ge 19) -or ($major -ge 24))) {
  Fail "Node.js 版本 $nodeVersion 不满足 engines.node（需要 ^22.19.0 || >=24.0.0）。"
}

$manifestPath = Join-Path $repoRoot 'package.json'
$manifest = Get-Content -Path $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [string]$manifest.version
$bundleName = "isla-memory-v${version}-${Platform}"

$releaseTemplates = Join-Path $repoRoot 'scripts\release'
foreach ($ps1 in @('start.ps1', 'stop.ps1', 'status.ps1')) {
  Assert-Ps1HasBom (Join-Path $releaseTemplates $ps1)
}

Write-Host "=== 构建完整版 $bundleName ===" -ForegroundColor Cyan
Write-Host "Node 运行时：$NodePath (v$nodeVersion)"
Write-Host "默认模型   ：$ModelId"
Write-Host "输出目录   ：$OutputDir"

# 1. 安装依赖并清理后构建
Push-Location $repoRoot
try {
  if (-not $SkipInstall) {
    Write-Host "`n[1/5] 执行 npm ci --ignore-scripts（使用自带预编译二进制）..." -ForegroundColor Cyan
    & npm.cmd ci --ignore-scripts
    if ($LASTEXITCODE -ne 0) { Fail "npm ci --ignore-scripts 失败（exit $LASTEXITCODE）" }
  } else {
    Write-Host "`n[1/5] 跳过 npm ci（-SkipInstall）" -ForegroundColor DarkGray
  }

  Write-Host "`n[2/5] 清理旧 dist 并构建主程序与 @isla-memory/embedding-onnx..." -ForegroundColor Cyan
  $rootDist = Join-Path $repoRoot 'dist'
  $onnxDist = Join-Path $repoRoot 'packages\embedding-onnx\dist'
  if (Test-Path $rootDist) { Remove-Item -Path $rootDist -Recurse -Force }
  if (Test-Path $onnxDist) { Remove-Item -Path $onnxDist -Recurse -Force }

  & npm.cmd run build
  if ($LASTEXITCODE -ne 0) { Fail "npm run build 失败（exit $LASTEXITCODE）" }
  & npm.cmd --prefix packages/embedding-onnx run build
  if ($LASTEXITCODE -ne 0) { Fail "@isla-memory/embedding-onnx 构建失败（exit $LASTEXITCODE）" }
} finally {
  Pop-Location
}

# 2. 准备暂存目录
$stagingRoot = Join-Path $OutputDir "_staging_${bundleName}"
$packageRoot = Join-Path $stagingRoot 'isla-memory'
$appDir = Join-Path $packageRoot 'app'
$runtimeDir = Join-Path $packageRoot 'runtime'
$dataDir = Join-Path $packageRoot 'data'
$modelsRootDir = Join-Path $dataDir 'models'
$modelDestDir = Join-Path $modelsRootDir $ModelId
$logsDir = Join-Path $packageRoot 'logs'

if (Test-Path $stagingRoot) { Remove-Item -Path $stagingRoot -Recurse -Force }
$null = New-Item -ItemType Directory -Path $appDir -Force
$null = New-Item -ItemType Directory -Path $runtimeDir -Force
$null = New-Item -ItemType Directory -Path $modelDestDir -Force
$null = New-Item -ItemType Directory -Path $logsDir -Force

# 3. 拷贝 app/ 并安装生产依赖 + 内置本地 ONNX 运行时（仅保留目标平台二进制）
Write-Host "`n[3/5] 准备 app/、生产依赖、ONNX 运行时与预置模型..." -ForegroundColor Cyan
Copy-Item -Path (Join-Path $repoRoot 'dist') -Destination (Join-Path $appDir 'dist') -Recurse -Force
# 生产便携包不携带 source map 文件
Get-ChildItem -Path (Join-Path $appDir 'dist') -Filter '*.map' -File -Recurse | Remove-Item -Force

Copy-Item -Path (Join-Path $repoRoot 'package.json') -Destination (Join-Path $appDir 'package.json') -Force
Copy-Item -Path (Join-Path $repoRoot 'package-lock.json') -Destination (Join-Path $appDir 'package-lock.json') -Force
if (Test-Path (Join-Path $repoRoot 'LICENSE')) {
  Copy-Item -Path (Join-Path $repoRoot 'LICENSE') -Destination (Join-Path $appDir 'LICENSE') -Force
}
if (Test-Path (Join-Path $repoRoot 'README.md')) {
  Copy-Item -Path (Join-Path $repoRoot 'README.md') -Destination (Join-Path $appDir 'README.md') -Force
}
$configTemplate = Join-Path $repoRoot 'docs\rollout\core-config.template.json'
if (Test-Path $configTemplate) {
  Copy-Item -Path $configTemplate -Destination (Join-Path $appDir 'config-example.json') -Force
}

Push-Location $appDir
try {
  & npm.cmd ci --omit=dev --ignore-scripts
  if ($LASTEXITCODE -ne 0) { Fail "app/ 生产依赖安装失败（exit $LASTEXITCODE）" }

  Write-Host "安装 onnxruntime-node@$OnnxRuntimeVersion（--omit=dev --ignore-scripts）..." -ForegroundColor Cyan
  & npm.cmd install --no-save --no-package-lock --ignore-scripts --omit=dev "onnxruntime-node@$OnnxRuntimeVersion"
  if ($LASTEXITCODE -ne 0) { Fail "onnxruntime-node@$OnnxRuntimeVersion 安装失败（exit $LASTEXITCODE）" }
} finally {
  Pop-Location
}

# 防止 devDependencies 再次混入便携包
foreach ($devOnly in @('typescript', '@types\node', '@types\better-sqlite3', '@types\ws', '@biomejs\biome')) {
  $devPath = Join-Path $appDir "node_modules\$devOnly"
  if (Test-Path $devPath) {
    Fail "检测到开发依赖混入生产包：$devPath"
  }
}

# 拷贝已构建的 @isla-memory/embedding-onnx（不修改 Core package.json，保持 SDK 零 ONNX 依赖）
$onnxPkgSrc = Join-Path $repoRoot 'packages\embedding-onnx'
$onnxPkgDest = Join-Path $appDir 'node_modules\@isla-memory\embedding-onnx'
if (Test-Path $onnxPkgDest) { Remove-Item -Path $onnxPkgDest -Recurse -Force }
$null = New-Item -ItemType Directory -Path $onnxPkgDest -Force
Copy-Item -Path (Join-Path $onnxPkgSrc 'package.json') -Destination (Join-Path $onnxPkgDest 'package.json') -Force
Copy-Item -Path (Join-Path $onnxPkgSrc 'dist') -Destination (Join-Path $onnxPkgDest 'dist') -Recurse -Force
if (Test-Path (Join-Path $onnxPkgSrc 'README.md')) {
  Copy-Item -Path (Join-Path $onnxPkgSrc 'README.md') -Destination (Join-Path $onnxPkgDest 'README.md') -Force
}

# 裁剪三大原生模块的非目标平台预编译二进制，减小便携包体积
$targetOs = 'win32'
$targetArch = 'x64'
$targetPrebuild = "${targetOs}-${targetArch}"

$ortBinRoot = Join-Path $appDir 'node_modules\onnxruntime-node\bin'
if (Test-Path $ortBinRoot) {
  foreach ($napiDir in (Get-ChildItem -Path $ortBinRoot -Directory)) {
    foreach ($osDir in (Get-ChildItem -Path $napiDir.FullName -Directory)) {
      if ($osDir.Name -ne $targetOs) {
        Remove-Item -Path $osDir.FullName -Recurse -Force
        continue
      }
      foreach ($archDir in (Get-ChildItem -Path $osDir.FullName -Directory)) {
        if ($archDir.Name -ne $targetArch) {
          Remove-Item -Path $archDir.FullName -Recurse -Force
        }
      }
    }
  }
}

$bsPrebuilds = Join-Path $appDir 'node_modules\better-sqlite3\prebuilds'
if (Test-Path $bsPrebuilds) {
  foreach ($item in (Get-ChildItem -Path $bsPrebuilds)) {
    if ($item.Name -ne "${targetPrebuild}.node") {
      Remove-Item -Path $item.FullName -Recurse -Force
    }
  }
}

$usearchPrebuilds = Join-Path $appDir 'node_modules\usearch\prebuilds'
if (Test-Path $usearchPrebuilds) {
  foreach ($item in (Get-ChildItem -Path $usearchPrebuilds)) {
    if ($item.Name -ne $targetPrebuild) {
      Remove-Item -Path $item.FullName -Recurse -Force
    }
  }
}

# 读取模型清单并预置到 data\models\<ModelId>\（优先复用本地已校验文件，否则走 models:fetch 下载）
Push-Location $repoRoot
try {
  $modelManifestJson = (& $NodePath --input-type=module -e "import { embeddingModel } from './dist/llm/model-fetch.js'; console.log(JSON.stringify(embeddingModel(process.argv[1])));" $ModelId)
  if ($LASTEXITCODE -ne 0 -or -not $modelManifestJson) {
    Fail "无法读取模型清单：$ModelId"
  }
} finally {
  Pop-Location
}
$modelManifest = $modelManifestJson | ConvertFrom-Json

$modelCandidateRoots = @()
if ($ModelSourceDir) { $modelCandidateRoots += [IO.Path]::GetFullPath($ModelSourceDir) }
if ($env:LOCALAPPDATA) { $modelCandidateRoots += (Join-Path $env:LOCALAPPDATA "isla-memory\models\$ModelId") }

$needFetch = $false
foreach ($file in $modelManifest.files) {
  $relWin = ([string]$file.path).Replace('/', '\')
  $destFile = Join-Path $modelDestDir $relWin
  $destParent = Split-Path -Parent $destFile
  if (-not (Test-Path $destParent)) { $null = New-Item -ItemType Directory -Path $destParent -Force }
  $copied = $false
  foreach ($srcRoot in $modelCandidateRoots) {
    $srcFile = Join-Path $srcRoot $relWin
    if (Test-ModelFile -path $srcFile -expectedBytes ([long]$file.bytes) -expectedSha256 ([string]$file.sha256)) {
      Copy-Item -Path $srcFile -Destination $destFile -Force
      Write-Host "已复用本地模型文件：$srcFile" -ForegroundColor DarkGray
      $copied = $true
      break
    }
  }
  if (-not $copied) { $needFetch = $true }
}

if ($needFetch) {
  Write-Host "本地缓存未命中或校验不符，调用 scripts/models/fetch.mjs 下载 $ModelId..." -ForegroundColor Cyan
  & $NodePath (Join-Path $repoRoot 'scripts\models\fetch.mjs') $ModelId --dir $modelDestDir
  if ($LASTEXITCODE -ne 0) { Fail "下载模型 $ModelId 失败（exit $LASTEXITCODE）" }
}

foreach ($file in $modelManifest.files) {
  $relWin = ([string]$file.path).Replace('/', '\')
  $destFile = Join-Path $modelDestDir $relWin
  if (-not (Test-ModelFile -path $destFile -expectedBytes ([long]$file.bytes) -expectedSha256 ([string]$file.sha256))) {
    Fail "预置模型文件校验失败：$destFile"
  }
}
Write-Host "预置模型校验通过：$ModelId -> data\models\$ModelId\" -ForegroundColor Green

$requiredPaths = @(
  (Join-Path $appDir 'dist\webui-cli.js'),
  (Join-Path $appDir 'dist\webui-assets\index.html'),
  (Join-Path $appDir 'dist\vectors\ann-worker.js'),
  (Join-Path $appDir 'node_modules\better-sqlite3\prebuilds\win32-x64.node'),
  (Join-Path $appDir 'node_modules\usearch\prebuilds\win32-x64\usearch.node'),
  (Join-Path $appDir 'node_modules\@isla-memory\embedding-onnx\dist\index.js'),
  (Join-Path $appDir 'node_modules\onnxruntime-node\bin\napi-v6\win32\x64\onnxruntime_binding.node')
)
foreach ($file in $modelManifest.files) {
  $requiredPaths += (Join-Path $modelDestDir ([string]$file.path).Replace('/', '\'))
}
foreach ($required in $requiredPaths) {
  if (-not (Test-Path $required)) {
    Fail "构建产物缺少必要文件或模块：$required"
  }
}

# 4. 内置便携 Node.js、端到端冒烟校验与启停脚本
Write-Host "`n[4/5] 拷贝便携 Node.js 运行时、执行冒烟校验并拷贝启停脚本..." -ForegroundColor Cyan
Copy-Item -Path $NodePath -Destination (Join-Path $runtimeDir 'node.exe') -Force
$bundledNode = Join-Path $runtimeDir 'node.exe'
$bundledVer = (& $bundledNode -p 'process.versions.node').Trim()
if ($bundledVer -ne $nodeVersion) {
  Fail "内置 runtime\node.exe 版本校验不一致：$bundledVer != $nodeVersion"
}

$expectedDims = [int]$modelManifest.dimensions
$probeFile = Join-Path $appDir '_native-probe.mjs'
$probeScript = @"
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { loadUsearch } from './dist/vectors/index.js';
const db = new Database(':memory:');
if (db.prepare('SELECT 1 AS ok').get().ok !== 1) throw new Error('better-sqlite3 probe failed');
db.close();
const u = await loadUsearch();
if (typeof u.exactSearch !== 'function') throw new Error('usearch exactSearch missing');
const { createOnnxEmbeddingProvider } = await import('@isla-memory/embedding-onnx');
const modelDir = resolve('../data/models/$ModelId');
const provider = createOnnxEmbeddingProvider({
  modelDir,
  dimensions: $expectedDims,
  pooling: '$($modelManifest.pooling)',
});
try {
  const vectors = await provider.embedBatch(['isla-memory smoke test']);
  if (vectors.length !== 1 || vectors[0].length !== $expectedDims) {
    throw new Error('ONNX inference dimension mismatch');
  }
  if (!vectors[0].every((v) => Number.isFinite(v))) {
    throw new Error('ONNX inference returned non-finite vector');
  }
} finally {
  await provider.dispose?.();
}
console.log('native-ok');
"@
$utf8NoBom = New-Object Text.UTF8Encoding $false
[IO.File]::WriteAllText($probeFile, $probeScript, $utf8NoBom)
try {
  Push-Location $appDir
  try {
    $probeOut = (& $bundledNode $probeFile 2>&1) -join "`n"
    if ($LASTEXITCODE -ne 0 -or $probeOut -notmatch 'native-ok') {
      Fail "内置 runtime\node.exe 原生模块或 ONNX 推理冒烟校验失败：`n$probeOut"
    }
    Write-Host "原生模块与 ONNX 推理冒烟校验通过（better-sqlite3 + usearch + $ModelId ${expectedDims}d）。" -ForegroundColor Green
  } finally {
    Pop-Location
  }
} finally {
  if (Test-Path $probeFile) { Remove-Item -Path $probeFile -Force -ErrorAction SilentlyContinue }
}

# 用临时数据目录真实启动一次 webui-cli.js，验证 /healthz 与默认 ONNX 配置自动写入
$smokeDataDir = Join-Path $stagingRoot '_smoke-data'
$smokeModelDest = Join-Path $smokeDataDir "models\$ModelId"
$null = New-Item -ItemType Directory -Path $smokeModelDest -Force
Copy-Item -Path (Join-Path $modelDestDir '*') -Destination $smokeModelDest -Recurse -Force
$smokePort = Get-FreeTcpPort
$smokeProc = $null
try {
  $smokeProc = Start-Process -FilePath $bundledNode `
    -ArgumentList @('dist\webui-cli.js', '--data-dir', "`"$smokeDataDir`"", '--host', '127.0.0.1', '--port', "$smokePort") `
    -WorkingDirectory $appDir `
    -PassThru `
    -WindowStyle Hidden
  $smokeDeadline = (Get-Date).AddSeconds(15)
  $smokeHealth = $null
  while ((Get-Date) -lt $smokeDeadline) {
    try {
      $resp = Invoke-WebRequest -Uri "http://127.0.0.1:${smokePort}/healthz" -UseBasicParsing -TimeoutSec 2
      if ($resp.StatusCode -eq 200) {
        $parsed = $resp.Content | ConvertFrom-Json
        if ($parsed.ok -eq $true -and $parsed.service -eq 'isla-memory') {
          $smokeHealth = $parsed
          break
        }
      }
    } catch { }
    Start-Sleep -Milliseconds 250
  }
  if ($null -eq $smokeHealth) {
    Fail "便携包 webui-cli.js 冒烟启动未通过 /healthz 检查。"
  }
  $smokeCfgPath = Join-Path $smokeDataDir 'isla-memory.config.json'
  if (-not (Test-Path $smokeCfgPath)) {
    Fail "便携包首次启动未自动生成 isla-memory.config.json 默认 ONNX 配置。"
  }
  $smokeCfg = Get-Content -Path $smokeCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $expectedRelModelDir = "models/$ModelId"
  if ($smokeCfg.embedding.mode -ne 'onnx' -or $smokeCfg.embedding.modelDir -ne $expectedRelModelDir -or [int]$smokeCfg.embedding.dimensions -ne $expectedDims) {
    Fail "默认 embedding 配置不符合预期：$($smokeCfg.embedding | ConvertTo-Json -Compress)"
  }
  $shutdownTokenFile = Join-Path $smokeDataDir '.shutdown-token'
  if (Test-Path $shutdownTokenFile) {
    $tok = (Get-Content -Path $shutdownTokenFile -Raw -Encoding UTF8).Trim()
    try {
      $null = Invoke-WebRequest -Uri "http://127.0.0.1:${smokePort}/__internal/shutdown" `
        -Method Post -UseBasicParsing -TimeoutSec 5 -Headers @{ Authorization = "Bearer $tok" }
    } catch { }
    if ($null -ne $smokeProc -and -not $smokeProc.WaitForExit(5000)) {
      $smokeProc.Kill()
    }
  }
  Write-Host "webui-cli.js 首启冒烟校验通过（/healthz 正常，默认启用 onnx $ModelId ${expectedDims}d）。" -ForegroundColor Green
} finally {
  if ($null -ne $smokeProc -and -not $smokeProc.HasExited) {
    Stop-Process -Id $smokeProc.Id -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $smokeDataDir) {
    Remove-Item -Path $smokeDataDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

foreach ($file in @('start.cmd', 'start.ps1', 'stop.cmd', 'stop.ps1', 'status.cmd', 'status.ps1', 'core.env.example', 'README.txt')) {
  Copy-Item -Path (Join-Path $releaseTemplates $file) -Destination (Join-Path $packageRoot $file) -Force
}
$quickstartPath = Join-Path $repoRoot 'QUICKSTART.md'
if (Test-Path $quickstartPath) {
  Copy-Item -Path $quickstartPath -Destination (Join-Path $packageRoot 'QUICKSTART.md') -Force
}

# 5. 生成 POSIX 路径 zip 与 sha256 校验文件
Write-Host "`n[5/5] 打包压缩包与 sha256 校验文件（POSIX / 路径）..." -ForegroundColor Cyan
$zipPath = Join-Path $OutputDir "${bundleName}.zip"
$shaPath = "${zipPath}.sha256"
if (Test-Path $zipPath) { Remove-Item -Path $zipPath -Force }
if (Test-Path $shaPath) { Remove-Item -Path $shaPath -Force }

New-PosixZipFromDirectory -sourceDir $packageRoot -rootEntryName $bundleName -zipPath $zipPath

$hash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText($shaPath, "$hash  ${bundleName}.zip`n", $utf8NoBom)

$sizeMb = [math]::Round((Get-Item $zipPath).Length / 1MB, 1)
if (-not $KeepStaging) {
  Remove-Item -Path $stagingRoot -Recurse -Force
}

Write-Host "`n打包完成！" -ForegroundColor Green
Write-Host "压缩包：$zipPath (${sizeMb} MiB)"
Write-Host "校验值：$shaPath"
Write-Host "SHA256：$hash"
exit 0

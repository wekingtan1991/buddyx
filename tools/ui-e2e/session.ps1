#Requires -Version 5.1
<#
.SYNOPSIS
    BuddyX UI smoke 的会话前置：锁屏守卫 + 孤儿清理 + 启动带 CDP 调试口的应用。

.DESCRIPTION
    票 #171：把 .scratch 里的一次性 CDP 探针升格为常驻 harness 的可复用前置。
    与 tools/perf/perf-check.ps1 同口径：

      - LogonUI 在场直接判测量失败（exit 2），锁屏下 WebView2 不加载页面、数字/截图无效；
      - 启动前按 com.buddyx.app 标识清孤儿 WebView2（#163 协调：single-instance
        插件落地后依然先清再启，harness 永远不连用户正在用的实例）；
      - exe 路径尊重全局 CARGO_TARGET_DIR；
      - 调试口由 build-cdp-bin.mjs 在构建期用 tauri --config 注入
        additionalBrowserArgs 烘焙进「测试专用」二进制；发布二进制默认不开。
      - 端口被占用即明确拒绝（exit 2），并在就绪后校验监听进程属于本应用，
        绝不盲连 buddy-edge-test 等其他实例的调试口。

    成功时把会话信息写进 -SessionJsonPath（stdout 只留人读日志，避免 JSON 被日志污染）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/ui-e2e/session.ps1 -SessionJsonPath .scratch/ui-e2e/session.json

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/ui-e2e/session.ps1 -StopOnly
#>
[CmdletBinding()]
param(
    [string]$ExePath,

    [string]$FixturePath,

    [int]$Port = 9333,

    [ValidateSet("release", "debug")]
    [string]$Configuration = "release",

    [string]$SessionJsonPath,

    # 仅清理，不启动；harness 在 finally 里调用，保证异常路径也不留孤儿。
    [switch]$StopOnly
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$identifier = "com.buddyx.app"
$exeName = if ($ExePath) { [System.IO.Path]::GetFileNameWithoutExtension($ExePath) } else { "buddyx" }

function Write-SessionJson {
    param([hashtable]$Payload)

    if (-not $SessionJsonPath) { return }
    $dir = Split-Path $SessionJsonPath -Parent
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    # 必须写无 BOM 的 UTF-8：PowerShell 5.1 的 -Encoding UTF8 会带 BOM，Node 的 JSON.parse 会拒收。
    $json = $Payload | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($SessionJsonPath, $json, (New-Object System.Text.UTF8Encoding($false)))
}

function Fail-Session {
    param(
        [int]$Code,
        [string]$Message
    )

    Write-Output "ERROR: $Message"
    exit $Code
}

function Stop-BuddyXSession {
    # 与 perf-check.ps1 同口径：先杀本应用主进程，再按 user-data 标识清 WebView2 孤儿。
    # #163 协调：single-instance 插件若先落地，本函数仍在每次启动前做独占清理，
    # 因此 harness 不会连到用户正在使用的实例。
    Get-Process -Name $exeName -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

    # 有上限轮询：最多 20 × 250ms = 5s，等主进程退出；仅用于清理，不用于断言。
    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Get-Process -Name $exeName -ErrorAction SilentlyContinue)) { break }
        # 有上限轮询：本次等待计入上面的 20 × 250ms 上限。
        Start-Sleep -Milliseconds 250
    }

    $orphans = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$identifier*" })
    foreach ($orphan in $orphans) {
        Stop-Process -Id $orphan.ProcessId -Force -ErrorAction SilentlyContinue
    }

    # 有上限轮询：最多 8 × 250ms = 2s，等孤儿退出，避免残留调试口被下一次误连。
    for ($i = 0; $i -lt 8; $i++) {
        $left = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine -like "*$identifier*" })
        if ($left.Count -eq 0) { break }
        # 有上限轮询：本次等待计入上面的 8 × 250ms 上限。
        Start-Sleep -Milliseconds 250
    }
}

if ($StopOnly) {
    Stop-BuddyXSession
    Write-Output "STOPPED"
    exit 0
}

# 锁屏下 WebView2 不完成页面加载、工作集被裁剪，真机 smoke 的结论无效（ADR-0006）。
if (@(Get-Process -Name LogonUI -ErrorAction SilentlyContinue).Count -gt 0) {
    Fail-Session -Code 2 -Message "当前会话锁屏（LogonUI 在运行），UI smoke 无效；请解锁到前台会话后重跑。"
}

Stop-BuddyXSession

if (-not $ExePath) {
    # 尊重全局 CARGO_TARGET_DIR（本机把它指到独立盘）；CI 上不存在该变量，走默认 target。
    $targetRoot = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $repoRoot "src-tauri/target" }
    $ExePath = Join-Path $targetRoot "$Configuration/buddyx.exe"
}
if (-not (Test-Path -LiteralPath $ExePath)) {
    Fail-Session -Code 2 -Message "找不到可执行文件 $ExePath；先跑 pnpm tauri build --no-bundle（release）。"
}

if (-not $FixturePath) {
    $fromEnv = [Environment]::GetEnvironmentVariable("BUDDYX_PERF_TYPICAL_DIR")
    if ($fromEnv) {
        $FixturePath = $fromEnv
    }
    else {
        $base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { $env:TEMP }
        $FixturePath = Join-Path $base "BuddyX\perf-fixtures\typical-1000"
        if (-not (Test-Path -LiteralPath $FixturePath)) {
            Write-Output "NOTE: 典型夹具不存在，就地生成：$FixturePath"
            $LASTEXITCODE = 0
            & (Join-Path $repoRoot "tools/perf/new-fixture.ps1") -Profile typical -Path $FixturePath -Images 20 -Executables 5 | Out-Host
            if ($LASTEXITCODE -ne 0) { Fail-Session -Code 3 -Message "典型夹具生成失败" }
        }
    }
}
if (-not (Test-Path -LiteralPath $FixturePath)) {
    Fail-Session -Code 3 -Message "夹具目录不存在：$FixturePath"
}
$entryCount = @(Get-ChildItem -LiteralPath $FixturePath -Force -ErrorAction SilentlyContinue).Count
if ($entryCount -lt 100) {
    Fail-Session -Code 3 -Message "夹具只有 $entryCount 项（下限 100），UI smoke 无意义。"
}

# 端口占用护栏（与 #163 同源）：启动前若端口已 LISTEN，说明有别的实例（如 buddy-edge-test）
# 占着调试口；明确拒绝，绝不盲连别人的实例、也不抢占其端口。
$preExisting = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
if ($preExisting.Count -gt 0) {
    $owners = ($preExisting | ForEach-Object { $_.OwningProcess } | Sort-Object -Unique) -join ","
    Fail-Session -Code 2 -Message "端口 $Port 已被占用（LISTEN pid=$owners）；拒绝盲连他人实例。请让 harness 另挑空闲端口。"
}

# 调试口已在构建期由 build-cdp-bin.mjs 通过 tauri --config 烘焙进本测试二进制，
# 运行时不再依赖 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS（wry 会覆盖该 env）；发布二进制默认不开。
$launchArgs = @("--open", ('"{0}"' -f $FixturePath))
$proc = Start-Process -FilePath $ExePath -ArgumentList $launchArgs -PassThru

$ready = $false
# 有上限轮询：最多 80 × 250ms = 20s，等 /json/version 就绪。WebView2 冷启动可能超过 10s；
# 进程早退或超时即判测量失败（exit 2），绝不把半启动的页面当就绪（与 perf-check 的 20s 一致）。
for ($i = 0; $i -lt 80; $i++) {
    try { $proc.Refresh() } catch { }
    if ($proc.HasExited) {
        Stop-BuddyXSession
        Fail-Session -Code 2 -Message "应用启动后立即退出（缺 WebView2 运行时或崩溃）。"
    }
    try {
        $version = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 1 -ErrorAction Stop
        if ($version -and $version.Browser) { $ready = $true; break }
    }
    catch {
        # 调试口尚未监听，继续按上限轮询。
    }
    # 有上限轮询：本次等待计入上面的 80 × 250ms = 20s 上限。
    Start-Sleep -Milliseconds 250
}
if (-not $ready) {
    Stop-BuddyXSession
    Fail-Session -Code 2 -Message "20s 内 CDP /json/version 未就绪。"
}

# 二次身份校验：端口 LISTEN 进程必须是本应用 WebView2（命令行带 com.buddyx.app 标识），
# 防止 /json/version 恰好是别人实例在答、我们盲连过去（buddy-edge-test 用的是 buddy-edge-test 目录）。
$listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
if ($listeners.Count -eq 0) {
    Stop-BuddyXSession
    Fail-Session -Code 2 -Message "CDP 就绪但端口 $Port 无 LISTEN 进程，状态不一致，拒绝连接。"
}
$listeningPids = @($listeners | ForEach-Object { $_.OwningProcess } | Sort-Object -Unique)
$ownedByBuddyX = $false
foreach ($lpid in $listeningPids) {
    $lp = Get-CimInstance Win32_Process -Filter "ProcessId=$lpid" -ErrorAction SilentlyContinue
    if ($lp -and $lp.CommandLine -and $lp.CommandLine -like "*$identifier*") { $ownedByBuddyX = $true; break }
}
if (-not $ownedByBuddyX) {
    Stop-BuddyXSession
    Fail-Session -Code 2 -Message "端口 $Port 的监听进程不属于 $identifier（pid=$($listeningPids -join ',')），拒绝盲连他人实例。"
}

Write-SessionJson @{
    exePath       = $ExePath
    fixture       = $FixturePath
    pid           = [int]$proc.Id
    port          = $Port
    configuration = $Configuration
    entryCount    = $entryCount
}
Write-Output "READY pid=$($proc.Id) port=$Port fixture=$FixturePath"

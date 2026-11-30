#Requires -Version 5.1
<#
.SYNOPSIS
    BuddyX 性能门禁：冷启动 + 空闲内存（进程树专用工作集合计）。

.DESCRIPTION
    口径按 ADR-0005：空闲内存 = 前台窗口打开后静置 N 秒的「主进程 + 全部 WebView2 子进程
    WorkingSetPrivate 之和」（任务管理器口径，WMI 取值与系统语言无关）。

    三种模式：
      local   —— 本地固定环境硬门禁：空闲 ≤110MB、冷启动 ≤1500ms（release 构建）
      ci      —— 共享 runner 宽松冒烟：只防大幅回归，不替代本地硬门禁
      nightly —— 同 runner 相对基线比较：不设绝对阈值，回归超过 -MaxRegressionPercent 即失败

    退出码：0 通过 / 1 超阈值 / 2 测量失败（多实例、窗口超时、进程找不到）/ 3 场景未支持。

.PARAMETER Scenario
    idle（默认）= 当前窗口的典型目录；large = 10 万项目录（尚未实现，需应用支持启动参数打开指定目录）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/perf-check.ps1 -Mode local
#>
[CmdletBinding()]
param(
    [ValidateSet("local", "ci", "nightly")]
    [string]$Mode = "local",

    [string]$ExePath,

    [int]$IdleSeconds = 10,

    [ValidateSet("idle", "large")]
    [string]$Scenario = "idle",

    [string]$BaselinePath,

    [double]$MaxRegressionPercent = 80,

    # 冷启动单次测量噪声大（本机实测 397–565ms 波动），且预算有 3–4 倍余量，
    # 相对比较只适合抓灾难性回退，默认放到 2 倍。
    [double]$MaxColdStartRegressionPercent = 200,

    [string]$ResultJsonPath,

    [switch]$WriteBaseline
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$identifier = "com.buddyx.app"

if ($Scenario -eq "large") {
    Write-Output "SKIP: large 场景尚未实现——票 #6 已落地目录枚举，但应用还没有「启动参数打开指定目录」的入口。"
    Write-Output "      实现时先用 tools/perf/new-fixture.ps1 造 10 万项数据，再在此处实现 Get-LargeDirMetrics。"
    exit 3
}

if (-not $ExePath) {
    # 尊重全局 CARGO_TARGET_DIR（本机把它指到了独立盘）；CI 上不存在该变量，走默认 target
    $targetRoot = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $repoRoot "src-tauri/target" }
    $ExePath = Join-Path $targetRoot "release/buddyx.exe"
}
if (-not (Test-Path $ExePath)) {
    Write-Output "ERROR: 找不到可执行文件 $ExePath"
    Write-Output "       先构建：pnpm tauri build --no-bundle（release；local/ci/nightly 都用它，debug 构建不代表发布形态）"
    exit 2
}

if (-not $BaselinePath) {
    $BaselinePath = Join-Path $PSScriptRoot "baseline.ci.json"
}

$exeName = [System.IO.Path]::GetFileNameWithoutExtension($ExePath)
# 只记录"环境类别"而不是具体 runner 名：GitHub 托管 runner 的名字每次都不同，
# 拿来做相等判断等于永远不等。镜像升级时基线本来就该重测（文档已写明）。
$currentRunner = if ($env:GITHUB_ACTIONS -eq "true") { "ci/$($env:RUNNER_OS)" } else { "local" }
$thresholds = @{
    # 本地固定环境硬门禁（ADR-0005）
    local   = @{ IdleMb = 110.0; ColdStartMs = 1500 }
    # 共享 runner 宽松冒烟：只防大幅回归，硬门禁永远以 local 为准
    ci      = @{ IdleMb = 200.0; ColdStartMs = 5000 }
    # 夜间基准不做绝对判定，只跟同 runner 的基线比
    nightly = @{ IdleMb = $null; ColdStartMs = $null }
}[$Mode]

function Get-DescendantIds {
    param([int[]]$RootIds, $AllProcesses)

    $byParent = @{}
    foreach ($p in $AllProcesses) {
        $ppid = [int]$p.ParentProcessId
        if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = New-Object System.Collections.ArrayList }
        [void]$byParent[$ppid].Add([int]$p.ProcessId)
    }

    $result = New-Object System.Collections.ArrayList
    $queue = New-Object System.Collections.Queue
    foreach ($id in $RootIds) { $queue.Enqueue($id); [void]$result.Add($id) }

    while ($queue.Count -gt 0) {
        $current = [int]$queue.Dequeue()
        if (-not $byParent.ContainsKey($current)) { continue }
        foreach ($child in $byParent[$current]) {
            if (-not $result.Contains($child)) { $queue.Enqueue($child); [void]$result.Add($child) }
        }
    }
    return , $result.ToArray()
}

function Stop-BuddyX {
    Get-Process -Name $exeName -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Get-Process -Name $exeName -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 250
    }

    # 清掉本应用遗留的 WebView2 进程（按 user-data 目录标识识别），否则内存会被算进下一次测量
    Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$identifier*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

    Start-Sleep -Milliseconds 800
}

function Measure-TreePrivateWorkingSetMb {
    param([int[]]$Ids)

    $perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue
    $sum = 0.0
    $details = New-Object System.Collections.ArrayList
    foreach ($row in $perf) {
        if ($Ids -contains [int]$row.IDProcess) {
            $rawMb = [double]$row.WorkingSetPrivate / 1MB
            $sum += $rawMb
            [void]$details.Add([pscustomobject]@{ Name = "$($row.Name)"; Pid = [int]$row.IDProcess; Mb = [math]::Round($rawMb, 1) })
        }
    }

    if ($details.Count -eq 0) { throw "进程树已消失，无法采样" }

    return [pscustomobject]@{
        SumMb        = [math]::Round($sum, 1)
        ProcessCount = $details.Count
        Processes    = @($details | Sort-Object -Property Mb -Descending)
    }
}

function Get-PercentChange {
    param([double]$Current, [double]$BaseValue)
    if ($BaseValue -le 0) { return $null }
    return [math]::Round((($Current - $BaseValue) / $BaseValue) * 100, 1)
}

# ---- 测量 ----
Stop-BuddyX

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$proc = Start-Process -FilePath $ExePath -PassThru
$coldStartMs = $null
while ($sw.ElapsedMilliseconds -lt 20000) {
    try { $proc.Refresh() } catch { break }
    if ($proc.HasExited) {
        Stop-BuddyX
        Write-Output "ERROR: 应用启动后立即退出（缺少 WebView2 运行时或崩溃），无法测量"
        exit 2
    }
    if ($proc.MainWindowHandle -ne 0) { $coldStartMs = [int]$sw.ElapsedMilliseconds; break }
    Start-Sleep -Milliseconds 50
}

if ($null -eq $coldStartMs) {
    Stop-BuddyX
    Write-Output "ERROR: 20s 内未出现主窗口，测量中止"
    exit 2
}

Start-Sleep -Milliseconds 1000
$mainCount = @(Get-Process -Name $exeName -ErrorAction SilentlyContinue).Count
if ($mainCount -ne 1) {
    Stop-BuddyX
    Write-Output "ERROR: 主进程数 = $mainCount（应为 1），测量不可信，中止"
    exit 2
}

Start-Sleep -Seconds $IdleSeconds

$samples = New-Object System.Collections.ArrayList
$procCount = 0
$lastProcesses = @()
try {
    for ($i = 0; $i -lt 3; $i++) {
        $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
        $rootIds = @($all | Where-Object { $_.Name -eq "$exeName.exe" } | ForEach-Object { [int]$_.ProcessId })
        if ($rootIds.Count -eq 0) { throw "找不到主进程" }
        $treeIds = Get-DescendantIds -RootIds $rootIds -AllProcesses $all
        $m = Measure-TreePrivateWorkingSetMb -Ids $treeIds
        [void]$samples.Add($m.SumMb)
        $procCount = $m.ProcessCount
        $lastProcesses = $m.Processes
        if ($i -lt 2) { Start-Sleep -Seconds 1 }
    }
}
finally {
    Stop-BuddyX
}

$sorted = $samples | Sort-Object
$idleMb = [double]$sorted[[int][math]::Floor($sorted.Count / 2)]

# ---- 判定 ----
$failures = New-Object System.Collections.ArrayList
if ($null -ne $thresholds.IdleMb -and $idleMb -gt $thresholds.IdleMb) {
    [void]$failures.Add("空闲内存 ${idleMb}MB 超过阈值 $($thresholds.IdleMb)MB")
}
if ($null -ne $thresholds.ColdStartMs -and $coldStartMs -gt $thresholds.ColdStartMs) {
    [void]$failures.Add("冷启动 ${coldStartMs}ms 超过阈值 $($thresholds.ColdStartMs)ms")
}

# ---- 基线对比（nightly）----
$comparison = $null
$baseline = $null
if ($Mode -eq "nightly") {
    if (Test-Path $BaselinePath) {
        try {
            # 必须显式按 UTF-8 读：PS 5.1 的 Get-Content 对无 BOM 文件按 ANSI 解码，
            # 中文 note 会被读坏导致 ConvertFrom-Json 抛错，基线就被静默当成"缺失"。
            $raw = [System.IO.File]::ReadAllText((Resolve-Path $BaselinePath).Path, [System.Text.Encoding]::UTF8)
            $baseline = $raw | ConvertFrom-Json
        }
        catch {
            Write-Output "WARN: 基线文件无法解析（$BaselinePath）：$($_.Exception.Message)"
            $baseline = $null
        }
    }

    $hasBaselineMetrics = $false
    if ($null -ne $baseline -and $null -ne $baseline.PSObject.Properties["metrics"] -and $null -ne $baseline.metrics) {
        $hasBaselineMetrics = $true
    }

    if ($hasBaselineMetrics) {
        if ($baseline.runner -and $baseline.runner -ne $currentRunner) {
            Write-Output "WARN: 基线与当前环境不同（baseline: $($baseline.runner) / 当前: $currentRunner），相对比较只能当参考。"
        }
        $idleDelta = Get-PercentChange -Current $idleMb -BaseValue ([double]$baseline.metrics.idlePrivateWorkingSetMb)
        $coldDelta = Get-PercentChange -Current $coldStartMs -BaseValue ([double]$baseline.metrics.coldStartMs)
        $sameRunner = ($baseline.runner -eq $currentRunner)
        $comparison = [pscustomobject]@{
            baselineCommit   = $baseline.commit
            baselineMeasured = $baseline.measuredAt
            baselineRunner   = $baseline.runner
            comparable       = $sameRunner
            idleDeltaPercent = $idleDelta
            coldDeltaPercent = $coldDelta
        }
        # 跨环境比较不做判定：本地 553ms vs CI 123ms 这种差异是环境，不是回归
        if ($sameRunner) {
            if ($null -ne $idleDelta -and $idleDelta -gt $MaxRegressionPercent) {
                [void]$failures.Add("空闲内存相对基线回退 $idleDelta%（上限 $MaxRegressionPercent%）")
            }
            if ($null -ne $coldDelta -and $coldDelta -gt $MaxColdStartRegressionPercent) {
                [void]$failures.Add("冷启动相对基线回退 $coldDelta%（上限 $MaxColdStartRegressionPercent%）")
            }
        }
    }
    else {
        Write-Output "NOTE: 基线文件缺失或为空（$BaselinePath），本次只记录数据。用 -WriteBaseline 建立基线。"
    }

    if ($WriteBaseline) {
        if ($null -ne $baseline -and $baseline.runner -and $baseline.runner -ne $currentRunner) {
            Write-Output "NOTE: 现有基线属于其他环境（$($baseline.runner)），拒绝用当前环境数据覆盖。"
        }
        elseif ($failures.Count -gt 0) {
            Write-Output "NOTE: 本次未通过阈值，跳过基线写入，避免把退化的数据固化成基线。"
        }
        else {
            $commit = (& git -C $repoRoot rev-parse --short HEAD 2>$null)
            $payload = [ordered]@{
                schemaVersion = 1
                runner        = $currentRunner
                measuredAt    = (Get-Date).ToString("yyyy-MM-dd")
                commit        = "$commit"
                scenario      = "idle-scaffold"
                metrics       = [ordered]@{
                    idlePrivateWorkingSetMb = $idleMb
                    coldStartMs             = $coldStartMs
                }
                note          = "由 perf-check.ps1 -Mode nightly -WriteBaseline 生成；跨 runner 不可比。"
            }
            $json = $payload | ConvertTo-Json -Depth 6
            [System.IO.File]::WriteAllText($BaselinePath, $json + "`n")
            Write-Output "BASELINE: 已写入 $BaselinePath"
        }
    }
}

$verdict = if ($failures.Count -eq 0) { "pass" } else { "fail" }

$result = [ordered]@{
    mode                     = $Mode
    scenario                 = "idle-scaffold"
    exePath                  = $ExePath
    coldStartMs              = $coldStartMs
    idlePrivateWorkingSetMb  = $idleMb
    samplesMb                = @($samples)
    processCount             = $procCount
    processes                = @($lastProcesses)
    thresholds               = [ordered]@{ idleMb = $thresholds.IdleMb; coldStartMs = $thresholds.ColdStartMs }
    comparison               = $comparison
    failures                 = @($failures)
    verdict                  = $verdict
}

Write-Output ""
Write-Output "===== BuddyX perf ($Mode / $Scenario) ====="
Write-Output ("冷启动            : {0} ms" -f $coldStartMs)
Write-Output ("空闲专用工作集    : {0} MB  (采样: {1})" -f $idleMb, ($samples -join " / "))
Write-Output ("进程数            : {0}" -f $procCount)
if ($null -ne $thresholds.IdleMb) {
    Write-Output ("阈值              : 空闲 ≤{0}MB / 冷启动 ≤{1}ms" -f $thresholds.IdleMb, $thresholds.ColdStartMs)
}
if ($null -ne $comparison) {
    $suffix = if ($comparison.comparable) { "" } else { "（跨环境，仅供参考）" }
    Write-Output ("相对基线          : 空闲 {0}% / 冷启动 {1}%{2}" -f $comparison.idleDeltaPercent, $comparison.coldDeltaPercent, $suffix)
}
if ($failures.Count -gt 0) {
    foreach ($f in $failures) { Write-Output "FAIL: $f" }
}
Write-Output ("VERDICT           : {0}" -f $verdict)

if ($ResultJsonPath) {
    $json = $result | ConvertTo-Json -Depth 6
    $outPath = if ([System.IO.Path]::IsPathRooted($ResultJsonPath)) { $ResultJsonPath } else { Join-Path (Get-Location).Path $ResultJsonPath }
    # PS 5.1 的 Set-Content -Encoding UTF8 会写 BOM，用无 BOM 写法喂给下游解析
    [System.IO.File]::WriteAllText($outPath, $json + "`n", (New-Object System.Text.UTF8Encoding $false))
    Write-Output ("JSON              : {0}" -f $ResultJsonPath)
}

if ($failures.Count -gt 0) { exit 1 }
exit 0

#Requires -Version 5.1
<#
.SYNOPSIS
    BuddyX 性能门禁：指定夹具目录上的冷启动 + 空闲内存（进程树专用工作集合计）。

.DESCRIPTION
    口径按 ADR-0005 / ADR-0006 / ADR-0007：空闲内存 = 前台窗口打开后静置 N 秒的
    「主进程 + 全部 WebView2 子进程 WorkingSetPrivate 之和」（任务管理器口径，WMI 取值
    与系统语言无关）。

    应用用 `--open <夹具目录>` 启动（票 #72）——量的是真实目录，不是空窗口。

    两个场景：
      idle  —— 典型目录（1000 项，≤130MB，预警 120MB）；夹具缺失时就地生成到 LOCALAPPDATA
      large —— 10 万项目录（≤150MB 架构硬上限）；夹具必须显式给（生成要 1–3 分钟）

    两套口径（票 #129）：
      core-paginated —— 核心分页架构，带 `--no-entry-icons`，图标/缩略图取图关闭。
                        local / nightly 的 large 场景用它守 150MB、拦全量过 IPC 形态。
      full-functional —— 图标开启。typical 场景与 ci 模式保持原样；large 的实测数字
                         只作观测/预警，不作为 required check 判据。

    三种模式：
      local   —— 本地固定环境硬门禁（release 构建）
      ci      —— 共享 runner 宽松冒烟：只防大幅回归，不替代本地硬门禁
      nightly —— 同 runner + 同口径相对基线比较：不设绝对阈值

    采样：静置后连采 5 次取中位；任一采样偏离中位 >30% 补采 3 次，补完仍离散则判测量
    失败。树内必须恰好 1 个 browser、至少各 1 个 gpu-process / renderer、总数 ≤9，否则
    判测量失败——以上两条只在 local 模式强制，CI/夜间只记录不判失败（runner 常见软栈
    渲染，组成天然不同）。同时记录提交内存（PrivateBytes）：工作集会被系统裁剪，提交
    内存不会，两者对不上就说明数字被裁过。

    采样可观测性（#131）：每次采样逐条记录 root/tree 数、进程组成、口径、序号、时间戳、
    工作集/提交内存与窗口状态，按原始顺序落盘。任一采样 root≠1 立即 exit 2 并指出第几次
    采样（双峰样本当场定性，不再笼统报离散度）；组成相对首采样变化在 local 立即 exit 2，
    CI/夜间只标可疑并出数。窗口最小化/不可见只标可疑，不改阈值。

    退出码：0 通过 / 1 超阈值 / 2 测量失败（多实例、窗口超时、进程找不到、锁屏、
            进程树组成异常、采样不稳定）/ 3 场景或夹具不可用。

.PARAMETER Scenario
    idle（默认）= 典型目录；large = 10 万项目录。

.PARAMETER FixturePath
    本次要打开的夹具目录。缺省按场景取环境变量 BUDDYX_PERF_TYPICAL_DIR /
    BUDDYX_PERF_LARGE_DIR；idle 两者都没有时就地生成 1000 项夹具（CI 免准备）。

.PARAMETER MinEntries
    夹具条目数下限，防止误指一个空目录把预算「测」过去。缺省 idle=100 / large=50000。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/perf-check.ps1 -Mode local

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/perf-check.ps1 -Mode local -Scenario large -FixturePath D:\perf-fixture-100k
#>
[CmdletBinding()]
param(
    [ValidateSet("local", "ci", "nightly")]
    [string]$Mode = "local",

    [string]$ExePath,

    [int]$IdleSeconds = 10,

    [ValidateSet("idle", "large")]
    [string]$Scenario = "idle",

    [string]$FixturePath,

    # -1 表示按场景取缺省下限
    [int]$MinEntries = -1,

    [string]$BaselinePath,

    [double]$MaxRegressionPercent = 80,

    # nightly 基线新鲜度上限（天）：超过即视为不可比、判测量失败（#135）。
    [int]$BaselineMaxAgeDays = 30,

    # 冷启动单次测量噪声大（本机实测 397–565ms 波动），且预算有 3–4 倍余量，
    # 相对比较只适合抓灾难性回退，默认放到 2 倍。
    [double]$MaxColdStartRegressionPercent = 200,

    [string]$ResultJsonPath,

    # 锁屏状态下 WebView2 不加载页面、工作集被裁剪，数字无意义；默认拒绝测量。
    # 只在排查「为什么数字突然变小」时打开，其结果不得作为门禁结论。
    [switch]$IgnoreSessionLock,

    [switch]$WriteBaseline
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$identifier = "com.buddyx.app"

# 场景名进结果 JSON 与基线：夹具/口径一变，旧基线就不能再用来判回归。
$scenarioName = if ($Scenario -eq "large") { "large-100k" } else { "idle-typical" }
# 只有 large 的 local / nightly 走核心分页口径；typical 与 ci 的启动参数保持原样。
$usesCoreScope = ($Scenario -eq "large" -and ($Mode -eq "local" -or $Mode -eq "nightly"))
$metricScope = if ($usesCoreScope) { "core-paginated" } else { "full-functional" }
$defaultMinEntries = if ($Scenario -eq "large") { 50000 } else { 100 }
if ($MinEntries -lt 0) { $MinEntries = $defaultMinEntries }

function Resolve-FixturePath {
    # #135：本函数的返回流只允许出现「一个字符串路径」。Write-Output 的进度文本、
    # 以及 & new-fixture.ps1 的全部 stdout 都会混进返回流，调用方一旦拿到数组，
    # 后面 ('"{0}"' -f $fixture) 只取首元素 → --open 收到 NOTE 文本 → 应用静默回退
    # 默认首页（runner 主目录），典型门禁从此量的是错目录。
    [OutputType([string])]
    param([string]$CurrentScenario)

    if ($FixturePath) { return $FixturePath }

    $envName = if ($CurrentScenario -eq "large") { "BUDDYX_PERF_LARGE_DIR" } else { "BUDDYX_PERF_TYPICAL_DIR" }
    $fromEnv = [Environment]::GetEnvironmentVariable($envName)
    if ($fromEnv) { return $fromEnv }

    if ($CurrentScenario -eq "large") {
        Write-Output "ERROR: large 场景需要 10 万项夹具，脚本不替你造（1–3 分钟、几百 MB 磁盘）。"
        Write-Output "       指定 -FixturePath <目录>，或设环境变量 $envName"
        Write-Output "       造夹具：powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 -Profile large -Path <目录>"
        exit 3
    }

    # 典型夹具只有 1000 项：缺省就地生成并复用，CI 上不必额外准备。
    # 掺少量图片与 exe，避免「缩略图/图标」类预算在纯空文件上测（#54 口径）。
    $base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { $env:TEMP }
    $cache = Join-Path $base "BuddyX\perf-fixtures\typical-1000"
    if (-not (Test-Path -LiteralPath $cache)) {
        # Write-Host / Write-Warning 走信息流，不进返回值（#122 同类修法）。
        Write-Host "NOTE: 典型夹具不存在，就地生成：$cache"
        # StrictMode 下 $LASTEXITCODE 在被调脚本正常结束时可能是未定义变量，
        # 先归零再判断：失败路径会 exit 非零，成功路径保持 0。
        $LASTEXITCODE = 0
        # 被调脚本的 stdout 必须 Out-Host：否则夹具生成的进度文本也会污染返回流。
        & (Join-Path $PSScriptRoot "new-fixture.ps1") -Profile typical -Path $cache -Images 20 -Executables 5 | Out-Host
        if ($LASTEXITCODE -ne 0) {
            Write-Output "ERROR: 典型夹具生成失败"
            exit 3
        }
    }
    return $cache
}

# #135：调用方必须拿到单个字符串。就算上面某天又冒出新的 stdout 污染，
# 这里也直接判测量失败（exit 2），绝不拿数组去拼 --open 静默降级。
function Assert-FixturePathString {
    param([object]$Value)
    if ($Value -isnot [string]) { return $null }
    if ([string]::IsNullOrWhiteSpace([string]$Value)) { return $null }
    return [string]$Value
}

# #135：从进程命令行里取回 --open 的值。必须是纯函数，自测脚本按 AST 抽取它，
# 确保「参数真的进了进程」这一守卫不靠复制粘贴漂移。
function Get-OpenArgumentFromCommandLine {
    param([AllowNull()][string]$CommandLine)
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return $null }
    # 兼顾 --open "path" / --open path / --open=path 三种写法。
    $m = [regex]::Match($CommandLine, '--open(?:=|\s+)(?:"([^"]*)"|(\S+))')
    if (-not $m.Success) { return $null }
    if ($m.Groups[1].Success) { return $m.Groups[1].Value }
    return $m.Groups[2].Value
}

# ---- 夹具：路径与规模都得可信，否则「测过了」只是自欺 ----
$fixture = Assert-FixturePathString -Value (Resolve-FixturePath -CurrentScenario $Scenario)
if ($null -eq $fixture) {
    Write-Output "ERROR: 夹具路径解析未返回单个字符串（测量失败，exit 2）。"
    Write-Output "       这是 #135 的返回流污染守卫：宁可判测量失败，也不把 NOTE 文本当 --open 参数。"
    exit 2
}
if (-not (Test-Path -LiteralPath $fixture)) {
    Write-Output "ERROR: 夹具目录不存在：$fixture"
    exit 3
}
$fixtureEntries = @(Get-ChildItem -LiteralPath $fixture -Force -ErrorAction SilentlyContinue).Count
if ($fixtureEntries -lt $MinEntries) {
    Write-Output "ERROR: 夹具只有 $fixtureEntries 项，低于 $Scenario 场景下限 $MinEntries，测出来的数字没有意义。"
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

# 本地固定环境硬门禁（ADR-0005 / ADR-0006）；CI 只做宽松冒烟，硬门禁永远以 local 为准
# 典型目录 130MB：实测 121.2 / 115.6 / 114.8，最大 121.2 + 7% 余量（ADR-0006 重设，原 110MB
# 从未在真实目录上量过）。10 万项仍是 150MB 架构硬上限，两者不共用数字。
$idleThreshold = switch ($Mode) {
    "local" { if ($Scenario -eq "large") { 150.0 } else { 130.0 } }
    "ci" { if ($Scenario -eq "large") { 260.0 } else { 200.0 } }
    default { $null }
}
# 预警线：只打 WARN、不判失败，防止贴着阈值的缓慢长胖长期隐形（ADR-0006）。
# 只给典型目录设：10 万项那 4–7MB 余量已经由 #62 盯着，再叠一层预警只会变噪声。
$idleWarnThreshold = if ($Mode -eq "local" -and $Scenario -ne "large") { 120.0 } else { $null }
$coldThreshold = switch ($Mode) {
    "local" { 1500 }
    "ci" { 5000 }
    default { $null }
}
$thresholds = @{ IdleMb = $idleThreshold; IdleWarnMb = $idleWarnThreshold; ColdStartMs = $coldThreshold }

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
    # 提交内存（PrivateBytes）和工作集一起采：工作集会被系统裁剪，提交内存不会，
    # 两者对不上时能一眼看出「这次偏小是裁出来的，还是真省了」（#89）。
    $sumCommit = 0.0
    $details = New-Object System.Collections.ArrayList
    foreach ($row in $perf) {
        if ($Ids -contains [int]$row.IDProcess) {
            $rawMb = [double]$row.WorkingSetPrivate / 1MB
            $sum += $rawMb
            $sumCommit += [double]$row.PrivateBytes / 1MB
            [void]$details.Add([pscustomobject]@{ Name = "$($row.Name)"; Pid = [int]$row.IDProcess; Mb = [math]::Round($rawMb, 1) })
        }
    }

    if ($details.Count -eq 0) { throw "进程树已消失，无法采样" }

    return [pscustomobject]@{
        SumMb        = [math]::Round($sum, 1)
        CommitMb     = [math]::Round($sumCommit, 1)
        ProcessCount = $details.Count
        Processes    = @($details | Sort-Object -Property Mb -Descending)
    }
}

function Get-Median {
    param([object]$Values)

    $sorted = @($Values | Sort-Object)
    if ($sorted.Count -eq 0) { return $null }
    return [double]$sorted[[int][math]::Floor($sorted.Count / 2)]
}

# 逐采样识别「量的到底是谁」。返回 $null 表示本次采样可信；否则返回带 fatal 标记的原因，
# 由调用方决定 exit 2（fatal）还是只标可疑（非 fatal）。抽成纯函数便于 AST 抽取自测。
function Get-SampleAnomaly {
    param(
        [int]$Index,
        [int[]]$RootIds,
        $Composition,
        $BaselineComposition,
        [bool]$EnforceComposition
    )

    if ($RootIds.Count -eq 0) {
        return [pscustomobject]@{
            kind = "root-missing"; fatal = $true
            reason = "第 $Index 次采样 root=0，主进程已退出，测量作废"
        }
    }
    if ($RootIds.Count -ne 1) {
        return [pscustomobject]@{
            kind = "root-multiple"; fatal = $true
            reason = "第 $Index 次采样 root=$($RootIds.Count)（pid: $($RootIds -join ',')），疑似第二个 BuddyX 实例"
        }
    }
    if ($null -ne $BaselineComposition) {
        $key = "browser=$($Composition.Browser)/gpu=$($Composition.Gpu)/renderer=$($Composition.Renderer)/total=$($Composition.Total)"
        $baseKey = "browser=$($BaselineComposition.Browser)/gpu=$($BaselineComposition.Gpu)/renderer=$($BaselineComposition.Renderer)/total=$($BaselineComposition.Total)"
        if ($key -ne $baseKey) {
            return [pscustomobject]@{
                kind = "composition-change"; fatal = $EnforceComposition
                reason = "第 $Index 次采样进程组成 $key 与首采样 $baseKey 不同，疑似混入别的实例或换了渲染路径"
            }
        }
    }
    return $null
}

# 窗口可见/最小化状态：ADR-0006 只守锁屏，守不住「窗口被最小化导致 WebView2 节流」这种
# 双峰样本。拿主进程窗口句柄问 user32；拿不到句柄或查询失败时记为 unknown 并标可疑，
# 绝不因为取不到状态就判测量失败（只加可观测性，不改判定口径）。
function Get-MainWindowState {
    param([IntPtr]$Handle, [int[]]$RootIds = @())

    $handle = $Handle
    $isVisible = $null
    $isMinimized = $null
    $isForeground = $null
    $nativeError = $null
    if ($handle -ne [IntPtr]::Zero) {
        try {
            if (-not ("BuddyX.Perf.WindowStateNative" -as [type])) {
                Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace BuddyX.Perf {
    public static class WindowStateNative {
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    }
}
'@ -ErrorAction Stop
            }
            $native = [BuddyX.Perf.WindowStateNative]
            $isVisible = $native::IsWindowVisible($handle)
            $isMinimized = $native::IsIconic($handle)
            [uint32]$foregroundPid = 0
            [void]$native::GetWindowThreadProcessId($native::GetForegroundWindow(), [ref]$foregroundPid)
            $isForeground = (@($RootIds) -contains [int]$foregroundPid)
        }
        catch { $nativeError = $_.Exception.Message }
    }

    $reasons = New-Object System.Collections.ArrayList
    if ($handle -eq [IntPtr]::Zero) {
        $status = "no-window"
        [void]$reasons.Add("主窗口句柄不可用")
    }
    elseif ($null -ne $nativeError) {
        $status = "unknown"
        [void]$reasons.Add("窗口状态查询失败：$nativeError")
    }
    elseif ($isMinimized) {
        $status = "minimized"
        [void]$reasons.Add("窗口最小化，WebView2 可能被节流")
    }
    elseif (-not $isVisible) {
        $status = "hidden"
        [void]$reasons.Add("窗口不可见，WebView2 可能被节流")
    }
    else {
        $status = "visible"
    }

    # 遮挡（被别的窗口盖住）无法用 Win32 可靠判定，只能覆盖最小化/隐藏/前台这三项；
    # 文档里如实写明限制，不把「看起来在前面」当成已证明的可见性。
    return [pscustomobject][ordered]@{
        handle       = if ($handle -eq [IntPtr]::Zero) { $null } else { [int64]$handle.ToInt64() }
        isVisible    = $isVisible
        isMinimized  = $isMinimized
        isForeground = $isForeground
        status       = $status
        suspicious   = ($reasons.Count -gt 0)
        reasons      = @($reasons)
        nativeError  = $nativeError
    }
}

# 进程树组成断言：这套口径的前提是「主进程 + 它自己的那套 WebView2」。
# 少了 gpu-process 说明渲染走了软栈（内存完全不同量级），多了拿不到 command line 的
# 进程说明树里混进了别人——两种情况下总和都不是「单窗口真实占用」，直接判测量失败。
function Assert-TreeComposition {
    param($All, [int[]]$TreeIds, [switch]$Enforce, [switch]$Quiet)

    $engines = @($All | Where-Object { ($TreeIds -contains [int]$_.ProcessId) -and $_.Name -eq "msedgewebview2.exe" })
    $browser = @($engines | Where-Object { $_.CommandLine -notmatch "--type=" }).Count
    $gpu = @($engines | Where-Object { $_.CommandLine -match "--type=gpu-process" }).Count
    $renderer = @($engines | Where-Object { $_.CommandLine -match "--type=renderer" }).Count
    $total = $TreeIds.Count

    $problems = New-Object System.Collections.ArrayList
    if ($browser -ne 1) { [void]$problems.Add("browser=$browser（应 1）") }
    if ($gpu -lt 1) { [void]$problems.Add("缺 gpu-process（渲染走软栈，口径不可比）") }
    if ($renderer -lt 1) { [void]$problems.Add("缺 renderer") }
    if ($total -gt 9) { [void]$problems.Add("进程树 $total 个（应 ≤9，疑似混入其他实例）") }

    if ($problems.Count -gt 0) {
        # CI runner 常见软栈渲染，组成天然不同；那边只记录不判失败，本地硬门禁才强制。
        if ($Enforce) {
            Write-Output ("ERROR: WebView2 进程树组成异常：" + ($problems -join "；"))
            Write-Output "       此时的内存总和不等于单窗口真实占用，测量作废。"
            exit 2
        }
        # NOTE 必须走警告流：Write-Output 会把字符串混进本函数的返回值，
        # StrictMode 下 $composition.Browser 撞到数组里的字符串元素就抛错（#122）。
        # 首采样后才查组成变化时用 -Quiet 抑制重复告警，异常由 Get-SampleAnomaly 逐次报。
        if (-not $Quiet) {
            Write-Warning ("进程树组成与本地口径不同（" + ($problems -join "；") + "），本次只记录、不判失败。")
        }
    }

    return [pscustomobject]@{ Browser = $browser; Gpu = $gpu; Renderer = $renderer; Total = $total }
}

function Get-PercentChange {
    param([double]$Current, [double]$BaseValue)
    if ($BaseValue -le 0) { return $null }
    return [math]::Round((($Current - $BaseValue) / $BaseValue) * 100, 1)
}

# #135：基线可比性判定抽成纯函数，自测脚本按 AST 抽取它。旧基线「只记 NOTE 不判失败」
# 让相对判定自建基线以来从未生效：这里明确返回一组不可比原因，nightly 据此判失败。
function Get-BaselineIncomparableReasons {
    param(
        $Baseline,
        [string]$CurrentRunner,
        [string]$CurrentScenario,
        [string]$CurrentScope,
        [string]$MeasuredAt,
        [datetime]$Now,
        [int]$MaxAgeDays
    )

    $reasons = New-Object System.Collections.ArrayList
    if ($null -eq $Baseline) {
        [void]$reasons.Add("基线文件缺失或无法解析")
        return @($reasons)
    }
    $hasMetrics = ($null -ne $Baseline.PSObject.Properties["metrics"] -and $null -ne $Baseline.metrics)
    if (-not $hasMetrics) { [void]$reasons.Add("基线缺少 metrics 字段") }

    $bScenario = if ($null -ne $Baseline.PSObject.Properties["scenario"]) { [string]$Baseline.scenario } else { "" }
    $bScope = if ($null -ne $Baseline.PSObject.Properties["metricScope"]) { [string]$Baseline.metricScope } else { "" }
    $bRunner = if ($null -ne $Baseline.PSObject.Properties["runner"]) { [string]$Baseline.runner } else { "" }
    if ($bScenario -ne $CurrentScenario) { [void]$reasons.Add("scenario 不符（基线 $bScenario / 当前 $CurrentScenario）") }
    if ($bScope -ne $CurrentScope) { [void]$reasons.Add("口径不符（基线 $bScope / 当前 $CurrentScope）") }
    if ($bRunner -ne $CurrentRunner) { [void]$reasons.Add("runner 不符（基线 $bRunner / 当前 $CurrentRunner）") }

    # 超期检查：measuredAt 只有日期，按当天零点算；缺字段 / 无法解析同样不可比。
    $ageDays = $null
    if ([string]::IsNullOrWhiteSpace($MeasuredAt)) {
        [void]$reasons.Add("基线缺少 measuredAt，无法判断新鲜度")
    }
    else {
        try {
            $measuredDate = [datetime]::ParseExact($MeasuredAt, "yyyy-MM-dd", [cultureinfo]::InvariantCulture)
            $ageDays = [int](($Now.Date - $measuredDate.Date).TotalDays)
            if ($ageDays -gt $MaxAgeDays) { [void]$reasons.Add("基线超期（$MeasuredAt，距今 $ageDays 天 > $MaxAgeDays 天）") }
        }
        catch {
            [void]$reasons.Add("基线 measuredAt 无法解析（$MeasuredAt）")
        }
    }
    return @($reasons)
}

# ---- 测量 ----
# 锁屏 / 无可见前台会话时取不到有意义的数字：WebView2 不会完成页面加载，工作集也会被
# 系统裁剪。实测同夹具同 exe：解锁时 143.4MB（主进程提交 18.8MB，快照在内存里），
# 锁屏后 95.7MB（主进程 4.3MB，连目录都没打开）——差 48MB 全是页面被裁掉的部分。
# 这种数字只会给出假通过，所以本地硬门禁直接判测量失败（退出码 2），不给可疑数字。
if ($Mode -eq "local" -and -not $IgnoreSessionLock) {
    $logonCount = @(Get-Process -Name LogonUI -ErrorAction SilentlyContinue).Count
    if ($logonCount -gt 0) {
        Write-Output "ERROR: 当前会话处于锁屏状态（LogonUI 在运行），WebView2 不完成页面加载、工作集被裁剪。"
        Write-Output "       此时的内存数字不可信（同夹具实测可差 48MB，且越锁越'省内存'）。请解锁后重测。"
        Write-Output "       确认要在锁屏下取数（仅用于排查，不可作为门禁结论）：加 -IgnoreSessionLock。"
        exit 2
    }
}

Stop-BuddyX

# 参数是用户输入，和地址栏同一性质：应用自己解析与校验，脚本只负责把它传进去。
# 路径可能含空格，必须带引号；Start-Process 会把数组按空格拼接。
# core-paginated 口径额外关掉图标请求（票 #129），不触碰 IPC 命令或 DTO。
$launchArgs = @("--open", ('"{0}"' -f $fixture))
if ($usesCoreScope) { $launchArgs += "--no-entry-icons" }

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$proc = Start-Process -FilePath $ExePath -ArgumentList $launchArgs -PassThru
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
    Write-Output "ERROR: 启动后 root=$mainCount（应为 1；>1 疑似第二个 BuddyX 实例），测量不可信，中止"
    exit 2
}

# #135：参数「传进脚本」不等于「传进进程」。回读进程命令行，确认 --open 真的带着
# 目标夹具路径；否则应用会按 lib.rs 的降级路径回默认首页（runner 主目录），
# 量出来的数字看似合理却完全不是典型目录。取不到命令行 / 值不一致 → 测量失败。
$launchedCmdLine = $null
try {
    $launchedCmdLine = (Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.Id)" -ErrorAction Stop).CommandLine
}
catch { $launchedCmdLine = $null }
$openArgValue = Get-OpenArgumentFromCommandLine -CommandLine $launchedCmdLine
$fixtureNorm = ([string]$fixture).TrimEnd('\', '/')
$openArgNorm = if ($null -eq $openArgValue) { $null } else { ([string]$openArgValue).TrimEnd('\', '/') }
if ($null -eq $openArgNorm -or -not [string]::Equals($fixtureNorm, $openArgNorm, [StringComparison]::OrdinalIgnoreCase)) {
    Stop-BuddyX
    Write-Output "ERROR: --open 未带着夹具路径进入进程（期望 '$fixtureNorm'，实际 '$openArgNorm'），测量作废（exit 2）。"
    Write-Output "       进程命令行：$launchedCmdLine"
    Write-Output "       这是 #135 的参数落地守卫：宁可判失败，也不把回退默认首页的数字当典型目录。"
    exit 2
}

Start-Sleep -Seconds $IdleSeconds

$samples = New-Object System.Collections.ArrayList
$commitSamples = New-Object System.Collections.ArrayList
$sampleDetails = New-Object System.Collections.ArrayList
$warnings = New-Object System.Collections.ArrayList
$windowSuspicious = New-Object System.Collections.ArrayList
$compositionSuspicious = New-Object System.Collections.ArrayList
$procCount = 0
$lastProcesses = @()
$composition = $null
$plan = 5
$extraRounds = 0
try {
    while ($true) {
        for ($i = 0; $i -lt $plan; $i++) {
            $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
            $rootIds = @($all | Where-Object { $_.Name -eq "$exeName.exe" } | ForEach-Object { [int]$_.ProcessId })
            $treeIds = Get-DescendantIds -RootIds $rootIds -AllProcesses $all
            $sampleNo = $sampleDetails.Count + 1
            $isFirstSample = ($null -eq $composition)

            # 每采样都核组成：首采样沿用原断言的强制语义，后续用 -Quiet 免得重复告警。
            $currentComposition = Assert-TreeComposition -All $all -TreeIds $treeIds -Enforce:($Mode -eq "local" -and $isFirstSample) -Quiet:(-not $isFirstSample)
            $baselineForCheck = if ($isFirstSample) { $null } else { $composition }
            if ($isFirstSample) { $composition = $currentComposition }

            $anomaly = Get-SampleAnomaly -Index $sampleNo -RootIds $rootIds -Composition $currentComposition -BaselineComposition $baselineForCheck -EnforceComposition:($Mode -eq "local")
            if ($null -ne $anomaly) {
                if ($anomaly.fatal) {
                    Write-Output ("ERROR: " + $anomaly.reason)
                    Write-Output "       这不是内存抖动，是采样对象变了；测量作废（退出码 2）。"
                    exit 2
                }
                [void]$compositionSuspicious.Add([string]$sampleNo)
                [void]$warnings.Add($anomaly.reason + "；$Mode 模式只记录、不判失败")
            }

            $mainHandle = [IntPtr]::Zero
            try { $mainHandle = (Get-Process -Id $rootIds[0] -ErrorAction Stop).MainWindowHandle }
            catch { $mainHandle = [IntPtr]::Zero }
            $windowState = Get-MainWindowState -Handle $mainHandle -RootIds $rootIds
            $sampleReasons = New-Object System.Collections.ArrayList
            if ($null -ne $anomaly -and -not $anomaly.fatal) { [void]$sampleReasons.Add($anomaly.reason) }
            foreach ($reason in $windowState.reasons) { [void]$sampleReasons.Add($reason) }
            if ($windowState.suspicious) { [void]$windowSuspicious.Add(("{0}[{1}]" -f $sampleNo, $windowState.status)) }

            $m = Measure-TreePrivateWorkingSetMb -Ids $treeIds
            [void]$samples.Add($m.SumMb)
            [void]$commitSamples.Add($m.CommitMb)
            [void]$sampleDetails.Add([pscustomobject][ordered]@{
                index                = $sampleNo
                timestamp            = (Get-Date).ToString("o")
                metricScope          = $metricScope
                rootIds              = @($rootIds)
                rootCount            = $rootIds.Count
                treeIds              = @($treeIds)
                treeCount            = $treeIds.Count
                composition          = [ordered]@{ browser = $currentComposition.Browser; gpu = $currentComposition.Gpu; renderer = $currentComposition.Renderer; total = $currentComposition.Total }
                workingSetPrivateMb  = $m.SumMb
                commitPrivateBytesMb = $m.CommitMb
                processCount         = $m.ProcessCount
                windowState          = $windowState
                suspicious           = ($sampleReasons.Count -gt 0)
                reasons              = @($sampleReasons)
            })
            $procCount = $m.ProcessCount
            $lastProcesses = $m.Processes
            if ($i -lt $plan - 1) { Start-Sleep -Seconds 1 }
        }

        # 3 次取中位太脆：实测遇到过一次 254.8 / 255.6 / 161.6，两次被同一波瞬时膨胀
        # 污染，中位直接被拖到 255 并给出假红（#89）。改成 5 次 + 离群补采。
        $medianSoFar = Get-Median $samples
        $worstDeviation = 0.0
        foreach ($s in $samples) {
            if ($medianSoFar -gt 0) {
                $deviation = [math]::Abs($s - $medianSoFar) / $medianSoFar
                if ($deviation -gt $worstDeviation) { $worstDeviation = $deviation }
            }
        }

        if ($worstDeviation -le 0.3) { break }

        if ($extraRounds -ge 1) {
            # 本地硬门禁不给可疑数字；CI/夜间本来就只防大幅回归，离散也照常出数（打 WARN）。
            if ($Mode -eq "local") {
                Write-Output ("ERROR: 采样离散度 {0:P0}（原始顺序: {1}），补采后仍不稳定，不给结论" -f $worstDeviation, (@($samples) -join " / "))
                Write-Output "       工作集在这种状态下不是可比较的量：先确认没有别的程序在抢内存/渲染，再重测。"
                exit 2
            }
            Write-Output ("WARN: 采样离散度 {0:P0}（原始顺序: {1}），按中位出数（{2} 模式不判失败）" -f $worstDeviation, (@($samples) -join " / "), $Mode)
            break
        }

        $extraRounds++
        $plan = 3
        Write-Output ("NOTE: 采样离散度 {0:P0}（原始顺序: {1}），补采 3 次" -f $worstDeviation, (@($samples) -join " / "))
    }
}
finally {
    Stop-BuddyX
}

$idleMb = Get-Median $samples
$commitMb = Get-Median $commitSamples

if ($windowSuspicious.Count -gt 0) {
    [void]$warnings.Add("窗口最小化/不可见/无句柄的采样共 $($windowSuspicious.Count) 次（序号与状态: $($windowSuspicious -join ', ')），WebView2 可能被节流，样本可疑")
}
if ($compositionSuspicious.Count -gt 0) {
    [void]$warnings.Add("进程组成相对首采样变化的采样共 $($compositionSuspicious.Count) 次（序号: $($compositionSuspicious -join ', ')）")
}

# ---- 判定 ----
$failures = New-Object System.Collections.ArrayList
if ($null -ne $thresholds.IdleMb -and $idleMb -gt $thresholds.IdleMb) {
    [void]$failures.Add("空闲内存 ${idleMb}MB 超过阈值 $($thresholds.IdleMb)MB")
}
elseif ($null -ne $thresholds.IdleWarnMb -and $idleMb -gt $thresholds.IdleWarnMb) {
    [void]$warnings.Add("空闲内存 ${idleMb}MB 已越过预警线 $($thresholds.IdleWarnMb)MB（阈值 $($thresholds.IdleMb)MB，余量不足 8%）")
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

    $baselineScenario = if ($null -ne $baseline -and $null -ne $baseline.PSObject.Properties["scenario"]) { [string]$baseline.scenario } else { "" }
    $baselineScope = if ($null -ne $baseline -and $null -ne $baseline.PSObject.Properties["metricScope"]) { [string]$baseline.metricScope } else { "" }
    $baselineRunner = if ($null -ne $baseline -and $null -ne $baseline.PSObject.Properties["runner"]) { [string]$baseline.runner } else { "" }
    $baselineMeasuredAt = if ($null -ne $baseline -and $null -ne $baseline.PSObject.Properties["measuredAt"]) { [string]$baseline.measuredAt } else { "" }
    $hasBaselineMetrics = ($null -ne $baseline -and $null -ne $baseline.PSObject.Properties["metrics"] -and $null -ne $baseline.metrics)

    # #135：旧逻辑对口径不符 / 基线缺失只记 NOTE，导致相对判定自建基线日起从未生效。
    # 现在把不可比原因显式收集：nightly 判失败（job 红），逼基线保持可比。
    # 口径定义（同 runner / scenario / metricScope 才可比）仍按 ADR-0007，不改。
    $incomparable = @(Get-BaselineIncomparableReasons -Baseline $baseline `
        -CurrentRunner $currentRunner -CurrentScenario $scenarioName -CurrentScope $metricScope `
        -MeasuredAt $baselineMeasuredAt -Now (Get-Date) -MaxAgeDays $BaselineMaxAgeDays)
    $comparable = ($incomparable.Count -eq 0 -and $hasBaselineMetrics)

    $idleDelta = $null
    $coldDelta = $null
    if ($comparable) {
        $idleDelta = Get-PercentChange -Current $idleMb -BaseValue ([double]$baseline.metrics.idlePrivateWorkingSetMb)
        $coldDelta = Get-PercentChange -Current $coldStartMs -BaseValue ([double]$baseline.metrics.coldStartMs)
    }

    $comparison = [pscustomobject]@{
        baselineCommit   = if ($null -ne $baseline -and $null -ne $baseline.PSObject.Properties["commit"]) { $baseline.commit } else { $null }
        baselineMeasured = $baselineMeasuredAt
        baselineRunner   = $baselineRunner
        baselineScenario = $baselineScenario
        baselineScope    = $baselineScope
        comparable       = $comparable
        reasons          = @($incomparable)
        idleDeltaPercent = $idleDelta
        coldDeltaPercent = $coldDelta
    }

    foreach ($reason in $incomparable) { Write-Output "FAIL: 基线不可比：$reason" }

    if ($comparable) {
        if ($null -ne $idleDelta -and $idleDelta -gt $MaxRegressionPercent) {
            [void]$failures.Add("空闲内存相对基线回退 $idleDelta%（上限 $MaxRegressionPercent%）")
        }
        if ($null -ne $coldDelta -and $coldDelta -gt $MaxColdStartRegressionPercent) {
            [void]$failures.Add("冷启动相对基线回退 $coldDelta%（上限 $MaxColdStartRegressionPercent%）")
        }
    }
    else {
        Write-Output "      重测基线：Actions → Perf Nightly → Run workflow → update_baseline = true，下载 artifact 后人工提交。"
        # 重刷基线（-WriteBaseline）时必须豁免不可比，否则永远刷不出第一条可比基线。
        if (-not $WriteBaseline) {
            [void]$failures.Add("nightly 基线不可比/缺失/超期（$($incomparable -join '；')），相对判定不成立")
        }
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
                scenario      = $scenarioName
                metricScope   = $metricScope
                fixture       = [ordered]@{
                    entries = $fixtureEntries
                }
                metrics       = [ordered]@{
                    idlePrivateWorkingSetMb = $idleMb
                    coldStartMs             = $coldStartMs
                }
                note          = "由 perf-check.ps1 -Mode nightly -WriteBaseline 生成；跨 runner / 跨 scenario / 跨 metricScope 均不可比。"
            }
            $json = $payload | ConvertTo-Json -Depth 6
            [System.IO.File]::WriteAllText($BaselinePath, $json + "`n")
            Write-Output "BASELINE: 已写入 $BaselinePath"
        }
    }
}

$verdict = if ($failures.Count -eq 0) { "pass" } else { "fail" }

$result = [ordered]@{
    mode                    = $Mode
    scenario                = $scenarioName
    metricScope             = $metricScope
    entryIconsEnabled       = (-not $usesCoreScope)
    launchArgs              = @($launchArgs)
    exePath                 = $ExePath
    fixture                 = $fixture
    fixtureEntries          = $fixtureEntries
    coldStartMs             = $coldStartMs
    idlePrivateWorkingSetMb = $idleMb
    commitPrivateBytesMb    = $commitMb
    samplesMb               = @($samples)
    samplesCommitMb         = @($commitSamples)
    samples                 = @($sampleDetails)
    processCount            = $procCount
    processes               = @($lastProcesses)
    treeComposition         = $composition
    thresholds              = [ordered]@{ idleMb = $thresholds.IdleMb; idleWarnMb = $thresholds.IdleWarnMb; coldStartMs = $thresholds.ColdStartMs }
    comparison              = $comparison
    warnings                = @($warnings)
    failures                = @($failures)
    verdict                 = $verdict
}

Write-Output ""
Write-Output "===== BuddyX perf ($Mode / $scenarioName / $metricScope) ====="
Write-Output ("图标              : {0}（口径 {1}）" -f $(if ($usesCoreScope) { "关闭" } else { "开启" }), $metricScope)
Write-Output ("夹具              : {0}（{1} 项）" -f $fixture, $fixtureEntries)
Write-Output ("冷启动            : {0} ms" -f $coldStartMs)
Write-Output ("空闲专用工作集    : {0} MB  (原始顺序采样: {1})" -f $idleMb, (@($samples) -join " / "))
Write-Output ("提交内存          : {0} MB  (工作集被裁剪时它不会跟着掉，可用来判断真假)" -f $commitMb)
Write-Output ("进程数            : {0}  (browser {1} / gpu {2} / renderer {3})" -f $procCount, $composition.Browser, $composition.Gpu, $composition.Renderer)
# 逐采样明细按原顺序打印：双峰样本能当场看出第几次是 root=2 / 窗口最小化，不必靠猜。
foreach ($s in $sampleDetails) {
    $c = $s.composition
    $w = $s.windowState
    $flag = if ($s.suspicious) { " [可疑: $($s.reasons -join '；')]" } else { "" }
    $line = "  采样 {0} {1} | {2} | root={3} tree={4} | browser/gpu/renderer={5}/{6}/{7} | {8}MB commit {9}MB | 窗口 {10}{11}"
    Write-Output ($line -f $s.index, $s.timestamp, $s.metricScope, $s.rootCount, $s.treeCount, $c.browser, $c.gpu, $c.renderer, $s.workingSetPrivateMb, $s.commitPrivateBytesMb, $w.status, $flag)
}
if ($null -ne $thresholds.IdleMb) {
    $warnPart = if ($null -ne $thresholds.IdleWarnMb) { "（预警 $($thresholds.IdleWarnMb)MB）" } else { "" }
    Write-Output ("阈值              : 空闲 ≤{0}MB{1} / 冷启动 ≤{2}ms" -f $thresholds.IdleMb, $warnPart, $thresholds.ColdStartMs)
}
if ($null -ne $comparison) {
    $suffix = if ($comparison.comparable) { "" } else { "（跨环境/跨口径，仅供参考）" }
    Write-Output ("相对基线          : 空闲 {0}% / 冷启动 {1}%{2}" -f $comparison.idleDeltaPercent, $comparison.coldDeltaPercent, $suffix)
}
foreach ($w in $warnings) { Write-Output "WARN: $w" }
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

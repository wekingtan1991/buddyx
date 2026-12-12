#Requires -Version 5.1
<#
.SYNOPSIS
    清理票 #218 定义的临时区：仓库内 .scratch 一次性产物、仓库外冒烟夹具、盘符根违规夹具、TEMP 项目残留。

.DESCRIPTION
    2026-12-08 人工盘点回收了 10.9 GB / 21 万文件节点，本工具负责让「产生了也一定被清掉」
    这条不再依赖人记得（AGENTS.md「临时文件纪律」）。

    清理范围（白名单，逐条列在分类表里）：
      - <repo>\.scratch\<一级子项>           一次性脚本 / payload / 日志
      - <repo>\.box-agent-scratch\<一级子项>   Agent 会话一次性脚本
      - <Temp>\buddyx-*                      CLI 临时 json / log
      - <UserProfile>\BuddyX-update-smoke、<各盘根>\BuddyX-update-smoke   更新冒烟夹具
      - <各盘根>\perf-fixture-*、buddyx-perf-fixtures、buddyx-perf-*      盘符根违规夹具
      - <LocalAppData>\BuddyX\perf-fixtures\<一级子项>                    按龄清（可重建）
      - <repo>\src-tauri\target                                          按龄清（可重建，票 #219）

    两级制（票 #218 第 3 条）：
      - 一次性产物：默认清（不受 -OlderThanDays 约束）。
      - 可重建缓存（.scratch\cargo-target*、src-tauri\target、perf-fixtures）：**默认不删**，
        只有显式给 -OlderThanDays 且目录确实够旧、且没有进程占用时才删。

    保护名单：
      - <repo>\.scratch\ui-e2e（整棵）—— 常驻 CDP 构建缓存，harness.mjs 直接复用，
        build-cdp-bin.mjs 靠它备份/还原 release exe；删了不致命但会打断真机验证。
      - perf-fixtures 根本身（脚本默认夹具路径，删了下次自动重建，但不是本工具的事）。

    护栏（沿用 #98 / #135 语义，不另发明第二套）：
      - 命名白名单：只认上面列出的名字，其余一律 other 跳过。
      - 拒盘符根 / UNC 根 / 系统目录 / 用户个人目录 / 仓库根本身 / 仓库内源码与配置目录。
      - 默认 dry-run，`-Apply` 才真删；`-Apply` 与 `-DryRun` 同时给视为用法错误。
      - 占用检测：进程命令行或可执行路径落在目标内即跳过并报告（buddyx.exe / msedge /
        cargo / rustc）；CIM 不可用时退化为「只清一次性、跳过可重建缓存」并 WARN，
        绝不当成「没占用」静默继续。

    退出码：0 正常；1 -Apply 有删除失败（需人工复核）；2 参数 / 环境错误；3 占用检测不可用。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/dev/clean-temp.ps1

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/dev/clean-temp.ps1 -Apply -OlderThanDays 14

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/dev/clean-temp.ps1 -SelfTest
#>
[CmdletBinding()]
param(
    # 真删；缺省 dry-run。
    [switch]$Apply,

    # 显式声明 dry-run（与缺省等价，方便脚本里写清楚意图）。
    [switch]$DryRun,

    # 只清最后写入时间早于 N 天的目标；0 = 不看龄。
    # 可重建缓存（cargo-target / perf-fixtures）必须给非 0 值才会被纳入删除。
    [int]$OlderThanDays = 0,

    # 仓库根；缺省按脚本位置推（tools\dev\ -> 仓库根）。
    [string]$RepoRoot,

    # 仓库根散落文件默认只报告不删（护栏：仓库根不该由清理工具下手）。
    # 确需清理时显式给本开关。
    [switch]$IncludeRepoRootLitter,

    # 只跑分类自检（不读盘、不删），验证白名单与护栏规则本身。
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

# 输出统一 UTF-8：脚本被 `powershell -File` 起成子进程时，默认按控制台代码页（中文机器是 936）
# 编码 stdout，调用方按 UTF-8 解就会把中文读成「½«É¾³ý」。只影响本进程的输出流。
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Write-Fail {
    param([Parameter(Mandatory)][string]$Message)
    Write-Output "ERROR: $Message"
    exit 2
}

if ($Apply -and $DryRun) {
    Write-Fail '-Apply 与 -DryRun 互斥：dry-run 是缺省行为，-Apply 才是真删。'
}
if ($OlderThanDays -lt 0) {
    Write-Fail '-OlderThanDays 不能为负数。'
}

# ---------------------------------------------------------------------------
# 路径归一与包含判定：所有比较统一走这里，避免各分支各写一套 StartsWith。
# ---------------------------------------------------------------------------
function ConvertTo-NormalizedPath {
    param([Parameter(Mandatory)][string]$Path)
    # 去掉尾部全部分隔符（盘符根 D:\ 保留成 D:，供后续根判定识别）。
    return $Path.TrimEnd('\', '/')
}

function Test-PathWithin {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Root
    )
    $p = ConvertTo-NormalizedPath -Path $Path
    $r = ConvertTo-NormalizedPath -Path $Root
    if ([string]::IsNullOrEmpty($r)) { return $false }
    if ($p.Equals($r, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $p.StartsWith($r + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Get-SystemGuardRoots {
    param([Parameter(Mandatory)][string]$UserProfile)

    $roots = @()
    foreach ($value in @($env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData)) {
        if (-not [string]::IsNullOrWhiteSpace($value)) { $roots += $value }
    }
    # 个人目录：清理工具永远不碰用户数据（不是「临时物」，是不是垃圾由用户判断）。
    foreach ($name in @('Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive', 'AppData')) {
        $roots += (Join-Path $UserProfile $name)
    }
    $roots += $UserProfile
    return @($roots)
}

# ---------------------------------------------------------------------------
# 分类：纯函数，无副作用、不读盘 —— 这样 -SelfTest 才能拿样本表验证规则。
# 返回字符串类别，含义见下方 $script:ClassTable。
# ---------------------------------------------------------------------------
function Get-TempPathClass {
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Path,
        [Parameter(Mandatory)][string]$RepoRoot,
        [Parameter(Mandatory)][string]$TempRoot,
        [Parameter(Mandatory)][string]$LocalAppDataRoot,
        [Parameter(Mandatory)][string]$UserProfile
    )

    if ([string]::IsNullOrWhiteSpace($Path)) { return 'refused-invalid' }
    $p = ConvertTo-NormalizedPath -Path $Path

    # 1. 根：盘符根 / UNC 共享根 / 非绝对路径一律拒（#135 教训：-Path D:\ 曾能删整盘）。
    if ($p -match '^[A-Za-z]:$') { return 'refused-root' }
    if ($p -match '^\\\\[^\\]+\\[^\\]+$') { return 'refused-root' }
    if ($p -notmatch '^[A-Za-z]:\\') { return 'refused-invalid' }

    # 父路径也归一化：Split-Path 对盘符根的返回值是 'D:\'（带尾分隔符），不归一就匹配不上
    # ^[A-Za-z]:$，盘根白名单会静默失效（自检样本 D:\perf-fixture-100k 抓到的正是这条）。
    # 必须在上面排除根之后才算：Split-Path 'D:' -Parent 会直接抛参数异常。
    $parentOf = ConvertTo-NormalizedPath -Path (Split-Path -Path $p -Parent)

    # 2. 白名单先判，系统护栏后判：TEMP 与 perf-fixtures 都在 %LOCALAPPDATA% 下，
    #    若先走系统护栏（含 AppData），白名单目标会被自家护栏全部拦死。
    #    白名单本身很窄（一层子项 + 固定名），前置不削弱护栏强度。

    # 2.1 仓库内：只认 .scratch 与 .box-agent-scratch，其余（源码 / 配置 / .git / node_modules）拒。
    $repo = ConvertTo-NormalizedPath -Path $RepoRoot
    if (Test-PathWithin -Path $p -Root $repo) {
        if ($p.Equals($repo, [StringComparison]::OrdinalIgnoreCase)) { return 'refused-repo-root' }

        $scratch = Join-Path $repo '.scratch'
        $agentScratch = Join-Path $repo '.box-agent-scratch'

        # 容器本身不是清理目标（只清它们的一级子项）。
        if ($p.Equals($scratch, [StringComparison]::OrdinalIgnoreCase)) { return 'other' }
        if ($p.Equals($agentScratch, [StringComparison]::OrdinalIgnoreCase)) { return 'other' }

        # 常驻缓存整棵保护：ui-e2e 下 cdp-build 是 harness 的复用产物（票 #218 第 4 条）。
        $uiE2e = Join-Path $scratch 'ui-e2e'
        if (Test-PathWithin -Path $p -Root $uiE2e) { return 'protected-cache' }

        if (Test-PathWithin -Path $p -Root $scratch) {
            # 只处理 .scratch 的一级子项：更深的目标由一级子项整体带走，避免重复计入体积。
            if ($parentOf -eq $scratch) {
                $leaf = Split-Path -Path $p -Leaf
                if ($leaf -like 'cargo-target*') { return 'cache' }
                return 'repo-scratch'
            }
            return 'refused-nested'
        }

        if (Test-PathWithin -Path $p -Root $agentScratch) {
            if ($parentOf -eq $agentScratch) { return 'repo-agent-scratch' }
            return 'refused-nested'
        }

        # 默认 cargo target（票 #219）：不覆盖 CARGO_TARGET_DIR 时 cargo / IDE 往这里写。
        # 不归 refused-repo-source —— 那是给源码用的判定，套在构建产物上会让它一路长到 10 GB
        # 也没人管（#219 实测）。归 cache：只有 -OlderThanDays 才删，默认只报告。
        $cargoTarget = Join-Path $repo 'src-tauri\target'
        if (Test-PathWithin -Path $p -Root $cargoTarget) {
            if ($p.Equals($cargoTarget, [StringComparison]::OrdinalIgnoreCase)) { return 'cache' }
            return 'refused-nested'
        }

        return 'refused-repo-source'
    }

    # 4. TEMP 下一层的 buddyx-*（CLI 临时 json / log / 夹具）。
    $temp = ConvertTo-NormalizedPath -Path $TempRoot
    if ($parentOf -eq $temp) {
        if ((Split-Path -Path $p -Leaf) -like 'buddyx-*') { return 'temp-litter' }
        return 'other'
    }

    # 5. 性能夹具：根目录本身保护，一级子项按龄清（可重建）。
    $fixtures = Join-Path (ConvertTo-NormalizedPath -Path $LocalAppDataRoot) 'BuddyX\perf-fixtures'
    if ($p.Equals($fixtures, [StringComparison]::OrdinalIgnoreCase)) { return 'protected-cache' }
    if (Test-PathWithin -Path $p -Root $fixtures) {
        if ($parentOf -eq $fixtures) { return 'cache' }
        return 'refused-nested'
    }

    # 6. 仓库外固定名：更新冒烟夹具（用户目录 + 各盘根）。
    $leafName = Split-Path -Path $p -Leaf
    $parent = $parentOf
    $isDriveChild = ($parent -match '^[A-Za-z]:$')

    if ($leafName -eq 'BuddyX-update-smoke') {
        if ($isDriveChild -or $parent.Equals((ConvertTo-NormalizedPath -Path $UserProfile), [StringComparison]::OrdinalIgnoreCase)) {
            return 'external-smoke'
        }
    }

    # 7. 盘符根手建的夹具（票面明令禁止的形态，出现即属违规残留）。
    if ($isDriveChild -and $leafName -match '^(perf-fixture-.+|buddyx-perf-fixtures|buddyx-perf-.+)$') {
        return 'external-bad-fixture'
    }

    # 8. 系统目录与用户个人目录：白名单已经过完，这里剩下的都归护栏。
    foreach ($root in (Get-SystemGuardRoots -UserProfile $UserProfile)) {
        if (Test-PathWithin -Path $p -Root $root) { return 'refused-system' }
    }

    return 'other'
}

# 类别 → 处置策略。Default 列即「不给任何额外参数时」的行为。
$script:ClassTable = @{
    'repo-scratch'         = @{ Bucket = 'one-shot'; Label = '仓库 .scratch 一次性产物' }
    'repo-agent-scratch'   = @{ Bucket = 'one-shot'; Label = '仓库 .box-agent-scratch 一次性脚本' }
    'temp-litter'          = @{ Bucket = 'one-shot'; Label = 'TEMP 项目残留' }
    'external-smoke'       = @{ Bucket = 'one-shot'; Label = '更新冒烟夹具' }
    'external-bad-fixture' = @{ Bucket = 'one-shot'; Label = '盘符根违规夹具' }
    'cache'                = @{ Bucket = 'cache'; Label = '可重建缓存（需 -OlderThanDays）' }
    'protected-cache'      = @{ Bucket = 'protected'; Label = '常驻缓存（保护）' }
    'refused-root'         = @{ Bucket = 'refused'; Label = '护栏：盘符 / UNC 根' }
    'refused-system'       = @{ Bucket = 'refused'; Label = '护栏：系统或用户个人目录' }
    'refused-repo-root'    = @{ Bucket = 'refused'; Label = '护栏：仓库根本身' }
    'refused-repo-source'  = @{ Bucket = 'refused'; Label = '护栏：仓库内源码 / 配置目录' }
    'refused-nested'       = @{ Bucket = 'refused'; Label = '护栏：白名单区的深层路径' }
    'refused-invalid'      = @{ Bucket = 'refused'; Label = '护栏：非法路径' }
    'other'                = @{ Bucket = 'other'; Label = '非白名单（跳过）' }
}

# ---------------------------------------------------------------------------
# 自检：分类规则的正确性不该靠「磁盘上恰好有残留」来验证。
# 与 clean-test-trash.ps1 -SelfTest 同一思路：不读盘、不删，只测判定函数。
# ---------------------------------------------------------------------------
if ($SelfTest) {
    $repo = 'D:\wk-codings\ais\buddyx'
    $temp = 'C:\Users\39320\AppData\Local\Temp'
    $localAppData = 'C:\Users\39320\AppData\Local'
    $profile = 'C:\Users\39320'

    $cases = @(
        # 护栏
        @{ Path = 'D:\'; Want = 'refused-root' }
        @{ Path = 'D:'; Want = 'refused-root' }
        @{ Path = '\\server\share'; Want = 'refused-root' }
        @{ Path = 'relative\path'; Want = 'refused-invalid' }
        @{ Path = ''; Want = 'refused-invalid' }
        @{ Path = 'C:\Windows\System32'; Want = 'refused-system' }
        @{ Path = 'C:\Users\39320\Documents\季度报告.docx'; Want = 'refused-system' }
        @{ Path = 'D:\wk-codings\ais\buddyx'; Want = 'refused-repo-root' }
        @{ Path = 'D:\wk-codings\ais\buddyx\src\App.tsx'; Want = 'refused-repo-source' }
        @{ Path = 'D:\wk-codings\ais\buddyx\src-tauri\src\lib.rs'; Want = 'refused-repo-source' }
        @{ Path = 'D:\wk-codings\ais\buddyx\node_modules\vite\index.js'; Want = 'refused-repo-source' }
        @{ Path = 'D:\wk-codings\ais\buddyx\.git\config'; Want = 'refused-repo-source' }
        @{ Path = 'D:\wk-codings\ais\buddyx\.scratch\279-fps\deep\x\y.json'; Want = 'refused-nested' }
        # 保护
        @{ Path = 'D:\wk-codings\ais\buddyx\.scratch\ui-e2e'; Want = 'protected-cache' }
        @{ Path = 'D:\wk-codings\ais\buddyx\.scratch\ui-e2e\cdp-build\manifest.json'; Want = 'protected-cache' }
        @{ Path = 'D:\wk-codings\ais\buddyx\.scratch\ui-e2e\trace.zip'; Want = 'protected-cache' }
        @{ Path = 'C:\Users\39320\AppData\Local\BuddyX\perf-fixtures'; Want = 'protected-cache' }
        # 一次性
        @{ Path = 'D:\wk-codings\ais\buddyx\.scratch\218-temp-policy'; Want = 'repo-scratch' }
        @{ Path = 'D:\wk-codings\ais\buddyx\.scratch\_tickets'; Want = 'repo-scratch' }
        @{ Path = 'D:\wk-codings\ais\buddyx\.box-agent-scratch\cleanup.ps1'; Want = 'repo-agent-scratch' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\buddyx-218.json'; Want = 'temp-litter' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\buddyx-perf-3-1234'; Want = 'temp-litter' }
        @{ Path = 'C:\Users\39320\BuddyX-update-smoke'; Want = 'external-smoke' }
        @{ Path = 'D:\BuddyX-update-smoke'; Want = 'external-smoke' }
        @{ Path = 'E:\BuddyX-update-smoke'; Want = 'external-smoke' }
        @{ Path = 'D:\perf-fixture-100k'; Want = 'external-bad-fixture' }
        @{ Path = 'D:\buddyx-perf-fixtures'; Want = 'external-bad-fixture' }
        # 可重建缓存
        @{ Path = 'D:\wk-codings\ais\buddyx\.scratch\cargo-target'; Want = 'cache' }
        @{ Path = 'D:\wk-codings\ais\buddyx\.scratch\cargo-target-check'; Want = 'cache' }
        @{ Path = 'D:\wk-codings\ais\buddyx\src-tauri\target'; Want = 'cache' }
        @{ Path = 'D:\wk-codings\ais\buddyx\src-tauri\target\'; Want = 'cache' }
        @{ Path = 'D:\wk-codings\ais\buddyx\src-tauri\target\debug\buddyx.exe'; Want = 'refused-nested' }
        @{ Path = 'D:\wk-codings\ais\buddyx\src-tauri\targeted-elsewhere'; Want = 'refused-repo-source' }
        @{ Path = 'C:\Users\39320\AppData\Local\BuddyX\perf-fixtures\typical-1000'; Want = 'cache' }
        # 非白名单
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\other-app.log'; Want = 'other' }
        @{ Path = 'D:\Projects\someone-else'; Want = 'other' }
        @{ Path = 'D:\perf-fixture-looks-similar-sub\child'; Want = 'other' }
    )

    $failed = 0
    foreach ($case in $cases) {
        # 自检按 Windows 环境跑：env 里的 SystemRoot / ProgramFiles 取本机真值即可。
        $got = Get-TempPathClass -Path $case.Path -RepoRoot $repo -TempRoot $temp `
            -LocalAppDataRoot $localAppData -UserProfile $profile
        if ($got -ne $case.Want) {
            $failed++
            Write-Output ('  FAIL want={0} got={1}  {2}' -f $case.Want, $got, $case.Path)
        }
    }
    if ($failed -eq 0) {
        Write-Output ('分类自检通过：{0} 个样本全部符合预期。' -f @($cases).Count)
        exit 0
    }
    Write-Output ('分类自检失败 {0}/{1}。' -f $failed, @($cases).Count)
    exit 1
}

# ---------------------------------------------------------------------------
# 环境解析
# ---------------------------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $RepoRoot = Split-Path -Path (Split-Path -Path $PSScriptRoot -Parent) -Parent
}
if (-not (Test-Path -LiteralPath $RepoRoot -PathType Container)) {
    Write-Fail "仓库根不存在：$RepoRoot"
}
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path

$TempRoot = if ($env:TEMP) { $env:TEMP } else { [System.IO.Path]::GetTempPath() }
$LocalAppDataRoot = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
$UserProfile = $env:USERPROFILE

if (-not (Test-Path -LiteralPath $TempRoot -PathType Container)) {
    Write-Fail "TEMP 目录不存在：$TempRoot"
}

# ---------------------------------------------------------------------------
# 体积 + 新旧：目录递归求和，顺带取「树内最新写入」。
# NTFS 目录的 LastWriteTime 只随直接子项增删变化，子目录内部写入不更新它——
# 拿它算龄会把「昨天还在构建」的 target 报成「五天没动」，按龄判定随之失真。
# ---------------------------------------------------------------------------
function Measure-TreeStats {
    param([Parameter(Mandatory)][string]$Path)

    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { return [pscustomobject]@{ Bytes = [long]0; Newest = $null } }
    if (-not $item.PSIsContainer) {
        return [pscustomobject]@{ Bytes = [long]$item.Length; Newest = $item.LastWriteTime }
    }

    $total = [long]0
    $newest = $item.LastWriteTime
    $files = Get-ChildItem -LiteralPath $Path -Recurse -Force -File -ErrorAction SilentlyContinue
    foreach ($file in @($files)) {
        $total += [long]$file.Length
        if ($file.LastWriteTime -gt $newest) { $newest = $file.LastWriteTime }
    }
    return [pscustomobject]@{ Bytes = $total; Newest = $newest }
}

function Format-Bytes {
    param([AllowNull()][object]$Value)
    if ($null -eq $Value) { return '?' }
    $n = [long]$Value
    if ($n -ge 1GB) { return '{0:N2} GB' -f ($n / 1GB) }
    if ($n -ge 1MB) { return '{0:N2} MB' -f ($n / 1MB) }
    if ($n -ge 1KB) { return '{0:N2} KB' -f ($n / 1KB) }
    return '{0} B' -f $n
}

# ---------------------------------------------------------------------------
# 占用检测：一次 CIM 快照，之后对每个目标做包含匹配。
# 返回 $null 表示「测不了」——调用方必须区别对待，不能当成「没占用」。
# ---------------------------------------------------------------------------
function Get-ProcessSnapshot {
    $names = @('buddyx.exe', 'msedge.exe', 'cargo.exe', 'rustc.exe')
    $filter = ($names | ForEach-Object { "Name='$_'" }) -join ' OR '
    try {
        $procs = Get-CimInstance -ClassName Win32_Process -Filter $filter -ErrorAction Stop
    } catch {
        return $null
    }
    $snapshot = @()
    foreach ($proc in @($procs)) {
        $hints = @()
        if ($proc.CommandLine) { $hints += [string]$proc.CommandLine }
        if ($proc.ExecutablePath) { $hints += [string]$proc.ExecutablePath }
        if (@($hints).Count -eq 0) { continue }
        $snapshot += [pscustomobject]@{ Name = $proc.Name; Hints = $hints }
    }
    # 逗号运算符：没有目标进程时也必须返回空数组而不是 $null，否则调用方把「一个没跑」
    # 误判成「检测不可用」，干净机器上会永久跳过可重建缓存。
    return ,@($snapshot)
}

function Get-PathHolders {
    param(
        [Parameter(Mandatory)][AllowNull()][object]$Snapshot,
        [Parameter(Mandatory)][string]$Path
    )
    if ($null -eq $Snapshot) { return $null }
    $holders = @()
    foreach ($proc in $Snapshot) {
        foreach ($hint in $proc.Hints) {
            if ($hint.IndexOf($Path, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $holders += $proc.Name
                break
            }
        }
    }
    # 同上：$null 专指「测不了」，空数组专指「没人占用」。混成一个值等于让工具永远不动手。
    return ,@($holders | Sort-Object -Unique)
}

# ---------------------------------------------------------------------------
# 候选发现：只扫白名单可能出现的位置，不做全盘遍历。
# ---------------------------------------------------------------------------
function Add-Candidate {
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][System.Collections.ArrayList]$List,
        [AllowNull()][string]$Path,
        [Parameter(Mandatory)][string]$Source
    )
    if ([string]::IsNullOrWhiteSpace($Path)) { return }
    if (-not (Test-Path -LiteralPath $Path)) { return }
    [void]$List.Add([pscustomobject]@{ Path = $Path; Source = $Source })
}

$candidates = New-Object System.Collections.ArrayList

# 1) 仓库内临时区一级子项
foreach ($name in @('.scratch', '.box-agent-scratch')) {
    $root = Join-Path $RepoRoot $name
    if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
    foreach ($child in @(Get-ChildItem -LiteralPath $root -Force -ErrorAction SilentlyContinue)) {
        Add-Candidate -List $candidates -Path $child.FullName -Source $name
    }
}

# 1.5) 默认 cargo target（票 #219）：没被 CARGO_TARGET_DIR 接管时，cargo / IDE 都往这写。
Add-Candidate -List $candidates -Path (Join-Path $RepoRoot 'src-tauri\target') -Source 'cargo-target'

# 2) 仓库根散落：只认「未跟踪且未被 .gitignore 忽略」的根级普通文件。
#    用 --exclude-standard 而不是 ls-files：.eslintcache / perf-local.json 这类构建与测量
#    输出本来就在 .gitignore 里，报成「散落」是误报；真散落是 git 会问你「要不要 add」的东西。
#    根级目录不在此列（新目录可能是待提交的源码），只有根级文件算违规散落。
$repoRootLitter = @()
$gitLitterCheckFailed = $false
try {
    $untracked = & git -C $RepoRoot ls-files --others --exclude-standard 2>$null
    if ($LASTEXITCODE -ne 0) { $gitLitterCheckFailed = $true }
} catch {
    $gitLitterCheckFailed = $true
}
if (-not $gitLitterCheckFailed) {
    foreach ($relative in @($untracked)) {
        if ([string]::IsNullOrWhiteSpace($relative)) { continue }
        $relativeNorm = $relative.Replace('/', '\')
        # 只要根下一层：带分隔符的说明在子目录里，不是「散落在仓库根」。
        if ($relativeNorm -match '\\') { continue }
        $fullPath = Join-Path $RepoRoot $relativeNorm
        if (Test-Path -LiteralPath $fullPath -PathType Leaf) { $repoRootLitter += $fullPath }
    }
}

# 3) TEMP 一层 buddyx-*
foreach ($child in @(Get-ChildItem -LiteralPath $TempRoot -Force -ErrorAction SilentlyContinue -Filter 'buddyx-*')) {
    Add-Candidate -List $candidates -Path $child.FullName -Source 'TEMP'
}

# 4) 各固定盘根 + 用户目录：冒烟夹具 / 违规夹具
$drives = @([System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq [System.IO.DriveType]::Fixed -and $_.IsReady })
foreach ($drive in $drives) {
    $rootPath = $drive.RootDirectory.FullName
    foreach ($child in @(Get-ChildItem -LiteralPath $rootPath -Directory -Force -ErrorAction SilentlyContinue)) {
        if ($child.Name -eq 'BuddyX-update-smoke' -or $child.Name -match '^(perf-fixture-.+|buddyx-perf-fixtures|buddyx-perf-.+)$') {
            Add-Candidate -List $candidates -Path $child.FullName -Source '盘根'
        }
    }
}
Add-Candidate -List $candidates -Path (Join-Path $UserProfile 'BuddyX-update-smoke') -Source '用户目录'

# 5) perf-fixtures 一级子项（可重建）
$fixturesRoot = Join-Path $LocalAppDataRoot 'BuddyX\perf-fixtures'
if (Test-Path -LiteralPath $fixturesRoot -PathType Container) {
    foreach ($child in @(Get-ChildItem -LiteralPath $fixturesRoot -Force -ErrorAction SilentlyContinue)) {
        Add-Candidate -List $candidates -Path $child.FullName -Source 'perf-fixtures'
    }
}

# ---------------------------------------------------------------------------
# 分类 → 决策
# ---------------------------------------------------------------------------
$snapshot = Get-ProcessSnapshot
$occupyDetectionFailed = ($null -eq $snapshot)

$rows = @()
foreach ($candidate in $candidates) {
    $class = Get-TempPathClass -Path $candidate.Path -RepoRoot $RepoRoot -TempRoot $TempRoot `
        -LocalAppDataRoot $LocalAppDataRoot -UserProfile $UserProfile
    $meta = $script:ClassTable[$class]
    if ($null -eq $meta) { $meta = $script:ClassTable['other'] }

    $stats = Measure-TreeStats -Path $candidate.Path
    $bytes = $stats.Bytes
    $ageDays = $null
    if ($null -ne $stats.Newest) {
        $ageDays = [int][Math]::Floor(((Get-Date) - $stats.Newest).TotalDays)
    }

    $action = 'SKIP'
    $reason = $meta.Label

    switch ($meta.Bucket) {
        'one-shot' {
            $action = 'DELETE'
            $reason = $meta.Label
        }
        'cache' {
            if ($OlderThanDays -le 0) {
                $action = 'SKIP'
                $reason = '可重建缓存：未给 -OlderThanDays，保持不动'
            } elseif ($null -eq $ageDays -or $ageDays -lt $OlderThanDays) {
                $action = 'SKIP'
                $reason = ('可重建缓存：{0} 天 < -OlderThanDays {1}' -f $ageDays, $OlderThanDays)
            } else {
                $action = 'DELETE'
                $reason = $meta.Label
            }
        }
        'protected' {
            $action = 'KEEP'
            $reason = $meta.Label
        }
        default {
            $action = 'SKIP'
            $reason = $meta.Label
        }
    }

    if ($action -eq 'DELETE') {
        $holders = Get-PathHolders -Snapshot $snapshot -Path $candidate.Path
        if ($null -eq $holders) {
            # CIM 不可用：一次性产物照删（它们不被长期占用），可重建缓存保守跳过。
            if ($meta.Bucket -eq 'cache') {
                $action = 'SKIP'
                $reason = '占用检测不可用，可重建缓存保守跳过'
            }
        } elseif (@($holders).Count -gt 0) {
            $action = 'SKIP'
            $reason = ('占用中：{0}' -f (@($holders) -join ', '))
        }
    }

    # 环境变量里出现 -OlderThanDays 但目标不够旧：一次性产物不受影响（收口即删是纪律）。
    $rows += [pscustomobject]@{
        Path     = $candidate.Path
        Class    = $class
        Bucket   = $meta.Bucket
        Source   = $candidate.Source
        Bytes    = $bytes
        AgeDays  = $ageDays
        Action   = $action
        Reason   = $reason
    }
}

# ---------------------------------------------------------------------------
# 报告
# ---------------------------------------------------------------------------
$deleteRows = @($rows | Where-Object { $_.Action -eq 'DELETE' })
$keepRows = @($rows | Where-Object { $_.Action -eq 'KEEP' })
$skipRows = @($rows | Where-Object { $_.Action -eq 'SKIP' })

$deleteBytes = [long]0
foreach ($row in $deleteRows) { $deleteBytes += [long]$row.Bytes }
$keepBytes = [long]0
foreach ($row in $keepRows) { $keepBytes += [long]$row.Bytes }

Write-Output '=== 临时区清理（票 #218）==='
if ($Apply) {
    Write-Output '模式        : Apply（真删）'
} else {
    Write-Output '模式        : dry-run（只读；真删加 -Apply）'
}
Write-Output ('范围        : 仓库 {0}' -f $RepoRoot)
Write-Output ('              TEMP {0}' -f $TempRoot)
Write-Output ('              fixtures {0}' -f (Join-Path $LocalAppDataRoot 'BuddyX\perf-fixtures'))
Write-Output ('候选        : {0} 项（固定盘 {1} 个）' -f @($rows).Count, @($drives).Count)
Write-Output ('将删除      : {0} 项 / {1}' -f @($deleteRows).Count, (Format-Bytes $deleteBytes))
Write-Output ('受保护保留  : {0} 项 / {1}' -f @($keepRows).Count, (Format-Bytes $keepBytes))
if ($OlderThanDays -gt 0) {
    Write-Output ('按龄        : 只清 {0} 天前的可重建缓存' -f $OlderThanDays)
} else {
    Write-Output '按龄        : 未启用（可重建缓存全部保持不动）'
}
if ($occupyDetectionFailed) {
    Write-Output '占用检测    : 不可用（CIM 查询失败），可重建缓存已全部跳过'
}

if (@($deleteRows).Count -gt 0) {
    Write-Output ''
    Write-Output '--- 将删除 ---'
    foreach ($row in ($deleteRows | Sort-Object -Property Bytes -Descending)) {
        Write-Output ('  {0,10}  [-{1,3}d]  {2}' -f (Format-Bytes $row.Bytes), $row.AgeDays, $row.Path)
        Write-Output ('              {0}' -f $row.Reason)
    }
}

if (@($keepRows).Count -gt 0) {
    Write-Output ''
    Write-Output '--- 受保护（常驻缓存，不删）---'
    foreach ($row in $keepRows) {
        Write-Output ('  {0,10}  {1}' -f (Format-Bytes $row.Bytes), $row.Path)
    }
}

# 护栏命中与跳过：只列非 other 的，避免把整盘无关目录刷满
$notableSkips = @($skipRows | Where-Object { $_.Bucket -notin @('other') })
if (@($notableSkips).Count -gt 0) {
    Write-Output ''
    Write-Output '--- 跳过 ---'
    foreach ($row in $notableSkips) {
        Write-Output ('  {0,10}  {1}' -f (Format-Bytes $row.Bytes), $row.Path)
        Write-Output ('              {0}' -f $row.Reason)
    }
}

if (@($repoRootLitter).Count -gt 0) {
    Write-Output ''
    if ($IncludeRepoRootLitter) {
        Write-Output '--- 仓库根散落（将删除，-IncludeRepoRootLitter）---'
    } else {
        Write-Output '--- 仓库根散落（仅报告；删除需 -IncludeRepoRootLitter）---'
    }
    foreach ($path in $repoRootLitter) {
        Write-Output ('  {0}' -f $path)
    }
}
if ($gitLitterCheckFailed) {
    Write-Output 'WARNING: 无法读取 git 未跟踪清单，仓库根散落检测已跳过（不影响其余清理）。'
}

# ---------------------------------------------------------------------------
# 执行
# ---------------------------------------------------------------------------
$script:ExitCode = 0

if (-not $Apply) {
    Write-Output ''
    Write-Output 'dry-run 结束：未删除任何文件。确认上面的清单后加 -Apply 真删。'
    exit 0
}

$failures = @()
$deletedCount = 0
$deletedBytes = [long]0

foreach ($row in $deleteRows) {
    try {
        Remove-Item -LiteralPath $row.Path -Recurse -Force -ErrorAction Stop
        $deletedCount++
        $deletedBytes += [long]$row.Bytes
    } catch {
        $failures += [pscustomobject]@{ Path = $row.Path; Error = $_.Exception.Message }
    }
}

if ($IncludeRepoRootLitter -and @($repoRootLitter).Count -gt 0) {
    foreach ($path in $repoRootLitter) {
        try {
            Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
            $deletedCount++
        } catch {
            $failures += [pscustomobject]@{ Path = $path; Error = $_.Exception.Message }
        }
    }
}

if (@($failures).Count -gt 0) {
    $script:ExitCode = 1
    Write-Output ''
    Write-Output ('删除失败 {0} 项（可能被占用或权限不足，需人工复核）：' -f @($failures).Count)
    foreach ($failure in $failures) {
        Write-Output ('  {0}' -f $failure.Path)
        Write-Output ('    {0}' -f $failure.Error)
    }
}

Write-Output ''
Write-Output ('Apply 完成：删除 {0} 项 / {1}' -f $deletedCount, (Format-Bytes $deletedBytes))
if ($occupyDetectionFailed) {
    Write-Output '提示：本次占用检测不可用，可重建缓存未清；恢复 CIM（WMI）后再跑一次 -OlderThanDays。'
    $script:ExitCode = 3
}
exit $script:ExitCode

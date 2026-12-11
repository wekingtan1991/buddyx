#Requires -Version 5.1
<#
.SYNOPSIS
    清理大规模测试（票 #44）遗留在回收站里的测试条目（票 #98）。

.DESCRIPTION
    遍历各固定盘 `$Recycle.Bin\<SID>\$I*`，解析 `$I` 元数据里的原路径（与
    src-tauri/src/fs/trash.rs read_info 同一版式：版本 1/2 前 28 字节一致，
    u64 版本 | u64 原始大小 | u64 删除时间(FILETIME) | u32 路径长度 | UTF-16 路径），
    按白名单模式筛出 undo_perf 测试夹具条目，把对应的 `$R` 数据文件一并删除。

    白名单按 src-tauri/tests/ 当前实际命名（票 #285 复核）：
      buddyx-perf-<N>-<pid>        大规模实测夹具目录
      buddyx-perf-staging-<pid>    撤销暂存区目录
      buddyx-chunk-cal-<pid>       批大小校准夹具目录
      buddyx-guard-<pid>           清理守卫测试夹具目录
      buddyx-undo-<rand>           undo_and_trash 真实回收站用例夹具目录
      buddyx-undo-apply-<rand>     同文件的暂存区目录
      <Temp>\.tmp<rand>\f####.txt  fs::operations chunk 删除测试（票 #282 降量后仍在）
      <Temp>\.tmp<rand>\g####.txt  同上

    后两条按「目录段」匹配不出来（`.tmpXXXXXX` 是 tempfile 的通用默认名，别的程序
    也用），所以改按整路径正则匹配「Temp 下的 .tmp* 目录 + fNNNN/gNNNN 文件名」，
    两个条件同时成立才认，避免误删其他程序的临时文件。

    匹配锚定「夹具目录段」而不比对完整路径：`$I` 记录的是长名，而 TEMP 可能是
    8.3 短名（docs/ci-gates.md §7），按完整路径比对会在短名环境下漏配。模式带
    数字后缀锚点，杜绝宽泛模糊匹配误删用户文件。

    安全边界：
      - 默认 dry-run，只统计并列出每条的原路径与删除时间，不删任何文件；
        -Apply 才真删。
      - 删除顺序先 `$R` 后 `$I`：`$R` 删失败就保留 `$I`，回收站条目保持可见、
        可由 Explorer 正常清空，不会变成不可见的数据残留。
      - 名字以 buddyx- 开头但不匹配白名单的条目打 WARNING 并跳过（提示新夹具
        命名可能忘了进白名单），绝不静默放过。
      - 不给 CI 增加新 required check；这是本地兜底工具（#97 的 CleanupGuard
        覆盖常规路径，本工具覆盖安全软件拦截、历史遗留等兜底场景）。

    退出码：0 正常；1 -Apply 有条目删除失败（需人工复核）；2 发现疑似测试
            条目但不在白名单（有 WARNING，需复核白名单是否过窄）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/clean-test-trash.ps1

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/clean-test-trash.ps1 -Apply

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/clean-test-trash.ps1 -SummaryOnly
#>
[CmdletBinding()]
param(
    # 真删；缺省 dry-run。
    [switch]$Apply,

    # 只输出汇总不逐条列明细（命中条目上万时干跑输出很长）。
    [switch]$SummaryOnly,

    # 只跑白名单分类自检，不扫盘（无回收站权限 / CI 上也能验证规则）。
    [switch]$SelfTest
)

# ---------------------------------------------------------------------------
# 白名单（票 #98）：与 src-tauri/tests/undo_perf.rs 的夹具命名一一对应。
# 改测试夹具命名时同步改这里；新增前缀先核对测试源码再放行。
# ---------------------------------------------------------------------------
$script:FixtureDirPatterns = @(
    '^buddyx-perf-\d+-\d+$',        # large_delete_and_undo_measures_real_io 夹具目录
    '^buddyx-perf-staging-\d+$',    # 同测试的撤销暂存区目录
    '^buddyx-chunk-cal-\d+$',       # delete_chunk_size_calibration 夹具目录
    '^buddyx-guard-\d+$',           # cleanup_guard_survives_panic 夹具目录
    '^buddyx-undo-[A-Za-z0-9]+$',   # undo_and_trash 真实回收站用例的夹具目录
    '^buddyx-undo-apply-[A-Za-z0-9]+$' # 同文件的暂存区目录
)

# 整路径模式（票 #285）：夹具目录名太通用，只能靠「目录段 + 文件名形态」定位。
# 命中即视为测试条目，不再看目录名。
$script:FixturePathPatterns = @(
    # fs::operations chunk 删除测试：tempfile 默认 `.tmpXXXXXX` 目录 + fNNNN/gNNNN 文件
    '\\Temp\\\.tmp[^\\]+\\[fg]\d{4,5}\.txt$'
)

# 明确不是夹具的路径：构建产物与依赖目录。名字里带 buddyx- 只是包名，不是夹具；
# 它们进回收站是编辑器 / 构建工具「删旧建新」的结果，清不清由用户决定，脚本不碰。
$script:NotFixturePatterns = @(
    '\\target[s]?\\',      # cargo target（本机全局 CARGO_TARGET_DIR 在 E:\rust\targets）
    '\\node_modules\\',
    '\\\.git\\'
)

# 近似提示前缀：命中它但不匹配上面模式的条目只 WARNING 不删。
$script:TestEntryHint = 'buddyx-'

$script:ExitCode = 0

# ---------------------------------------------------------------------------
# $I 元数据解析：与 src-tauri/src/fs/trash.rs read_info 同一版式。
# ---------------------------------------------------------------------------
function Read-TrashInfo {
    param([Parameter(Mandatory)][string]$InfoPath)

    try {
        $bytes = [System.IO.File]::ReadAllBytes($InfoPath)
        if ($bytes.Length -lt 28) { return $null }
        $version = [BitConverter]::ToUInt64($bytes, 0)
        if ($version -ne 1 -and $version -ne 2) { return $null }
        $logical = [BitConverter]::ToUInt64($bytes, 8)
        $fileTime = [BitConverter]::ToUInt64($bytes, 16)
        $pathUnits = [BitConverter]::ToUInt32($bytes, 24)
        $pathByteCount = $pathUnits * 2
        if ($bytes.Length -lt (28 + $pathByteCount)) { return $null }

        # 尾部 NUL 是版式的一部分（路径长度按含 NUL 计），去掉后再交回调用方。
        $original = [System.Text.Encoding]::Unicode.GetString($bytes, 28, $pathByteCount).TrimEnd([char]0)
        if (-not $original) { return $null }

        # 版式字段远小于 long 上限；损坏文件转不过去就当解析失败处理。
        return [pscustomobject]@{
            Version      = $version
            LogicalBytes = [long]$logical
            FileTime     = [long]$fileTime
            OriginalPath = $original
        }
    } catch {
        return $null
    }
}

# FILETIME（1601-01-01 起 100ns）转本地时间；越界值返回 $null。
function Convert-FileTimeToLocal {
    param([Parameter(Mandatory)][long]$FileTime)
    try { return [DateTime]::FromFileTime($FileTime) } catch { return $null }
}

# ---------------------------------------------------------------------------
# 磁盘占用：GetCompressedFileSizeW 是文档口径的「占用磁盘大小」（含压缩/稀疏）。
# .NET 不暴露这个值，P/Invoke 一次调用约微秒级，50 万条目也在秒级到分钟级。
# ---------------------------------------------------------------------------
if (-not ([System.Management.Automation.PSTypeName]'BuddyX.DiskSizeNative').Type) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

namespace BuddyX
{
    public static class DiskSizeNative
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern uint GetCompressedFileSizeW(string lpFileName, out uint lpFileSizeHigh);
    }
}
"@
}

function Get-FileOnDiskSize {
    param([Parameter(Mandatory)][string]$Path)
    $high = 0
    $low = [BuddyX.DiskSizeNative]::GetCompressedFileSizeW($Path, [ref]$high)
    # INVALID_FILE_SIZE (0xFFFFFFFF) 只在 GetLastError 非 0 时才是真失败。
    if ($low -eq [uint32]::MaxValue -and [System.Runtime.InteropServices.Marshal]::GetLastWin32Error() -ne 0) {
        return -1
    }
    return ([long]$high * [long]4294967296) + [long]$low
}

function Get-ItemOnDiskBytes {
    param(
        [Parameter(Mandatory)][string]$Path,
        [switch]$Directory
    )
    if (-not $Directory) {
        $size = Get-FileOnDiskSize -Path $Path
        if ($size -lt 0) { return [long]0 }
        return $size
    }
    # 目录条目：汇总内部全部文件的磁盘占用（目录自身不占数据簇）。
    $total = [long]0
    $files = Get-ChildItem -LiteralPath $Path -Recurse -Force -File -ErrorAction SilentlyContinue
    foreach ($file in @($files)) {
        $size = Get-FileOnDiskSize -Path $file.FullName
        if ($size -gt 0) { $total += $size }
    }
    return $total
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
# 分类：'hit' 白名单命中可删；'build-output' 构建/依赖产物不碰；
#       'near-miss' 疑似测试条目只警告；'other' 用户条目跳过。
# ---------------------------------------------------------------------------
function Get-EntryClass {
    param([Parameter(Mandatory)][string]$OriginalPath)

    foreach ($pattern in $script:FixturePathPatterns) {
        if ($OriginalPath -match $pattern) { return 'hit' }
    }

    foreach ($pattern in $script:NotFixturePatterns) {
        if ($OriginalPath -match $pattern) { return 'build-output' }
    }

    # `$I` 记长名、TEMP 可能是 8.3 短名（ci-gates §7）：锚定夹具目录段，不比对完整路径。
    foreach ($segment in $OriginalPath -split '\\') {
        foreach ($pattern in $script:FixtureDirPatterns) {
            if ($segment -match $pattern) { return 'hit' }
        }
    }
    foreach ($segment in $OriginalPath -split '\\') {
        if ($segment.StartsWith($script:TestEntryHint, [StringComparison]::OrdinalIgnoreCase)) {
            return 'near-miss'
        }
    }
    return 'other'
}

# ---------------------------------------------------------------------------
# 自检：白名单规则的正确性不该靠「回收站里恰好有残留」来验证。
# 真删要碰 `$Recycle.Bin`，装了安全软件的机器根本删不动，所以把判定逻辑单独
# 拿出来用样本表测。加 -SelfTest 即跑，不进主流程、不读盘。
# ---------------------------------------------------------------------------
if ($SelfTest) {
    $cases = @(
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\.tmpWqOvi2\f0109.txt'; Want = 'hit' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\.tmpWqOvi2\g0058.txt'; Want = 'hit' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\buddyx-undo-xsAFZ7\批量-0.txt'; Want = 'hit' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\buddyx-undo-apply-20076'; Want = 'hit' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\buddyx-guard-41008\guard-00.txt'; Want = 'hit' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\buddyx-perf-3-1234\big.bin'; Want = 'hit' }
        @{ Path = 'E:\rust\targets\shared\debug\deps\buddyx-2.natvis'; Want = 'build-output' }
        @{ Path = 'E:\rust\targets\shared\debug\incremental\buddyx-3tora40pmmpeu\dep-graph.bin'; Want = 'build-output' }
        @{ Path = 'D:\wk-codings\ais\buddyx\node_modules\.vite-temp\x.tmp'; Want = 'build-output' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\.tmpWqOvi2\notes.txt'; Want = 'other' }
        @{ Path = 'C:\Users\39320\Documents\季度报告.docx'; Want = 'other' }
        @{ Path = 'C:\Users\39320\AppData\Local\Temp\.tmpAbC\f1.txt'; Want = 'other' }
    )
    $failed = 0
    foreach ($case in $cases) {
        $got = Get-EntryClass -OriginalPath $case.Path
        if ($got -ne $case.Want) {
            $failed++
            Write-Host ('  FAIL want={0} got={1}  {2}' -f $case.Want, $got, $case.Path)
        }
    }
    if ($failed -eq 0) {
        Write-Host ('白名单自检通过：{0} 个样本全部符合预期。' -f @($cases).Count)
        exit 0
    }
    Write-Warning ('白名单自检失败 {0}/{1}。' -f $failed, @($cases).Count)
    exit 1
}

# ---------------------------------------------------------------------------
# 主流程：扫描 → 分类 → 汇总 →（-Apply 时）删除。
# ---------------------------------------------------------------------------
$hits = @()
$nearMisses = @()
$parseFailures = 0
$otherEntries = 0
$buildOutputs = 0
$skippedSidDirs = 0
$totalInfoFiles = 0

$drives = @([System.IO.DriveInfo]::GetDrives() |
    Where-Object { $_.DriveType -eq [System.IO.DriveType]::Fixed -and $_.IsReady })

foreach ($drive in $drives) {
    $binRoot = Join-Path $drive.RootDirectory.FullName '$Recycle.Bin'
    if (-not (Test-Path -LiteralPath $binRoot -PathType Container)) { continue }

    # 其他用户的 SID 目录非管理员读不了：跳过并计数，不当作异常。
    $sidDirs = Get-ChildItem -LiteralPath $binRoot -Force -Directory -ErrorAction SilentlyContinue -ErrorVariable +binErrors
    $skippedSidDirs += @($binErrors).Count
    foreach ($sid in @($sidDirs)) {
        $infoFiles = Get-ChildItem -LiteralPath $sid.FullName -Force -File -Filter '$I*' -ErrorAction SilentlyContinue
        foreach ($infoFile in @($infoFiles)) {
            $totalInfoFiles++
            $info = Read-TrashInfo -InfoPath $infoFile.FullName
            if ($null -eq $info) {
                $parseFailures++
                continue
            }
            $class = Get-EntryClass -OriginalPath $info.OriginalPath
            if ($class -eq 'other') {
                $otherEntries++
                continue
            }
            if ($class -eq 'build-output') {
                $buildOutputs++
                continue
            }
            if ($class -eq 'near-miss') {
                $nearMisses += [pscustomobject]@{
                    InfoPath     = $infoFile.FullName
                    OriginalPath = $info.OriginalPath
                }
                continue
            }

            # `$R` 与 `$I` 同后缀成对（如 $I0AB1 ↔ $R0AB1）。
            $rPath = Join-Path $sid.FullName ('$R' + $infoFile.Name.Substring(2))
            $rItem = Get-Item -LiteralPath $rPath -Force -ErrorAction SilentlyContinue
            $rExists = $false
            $rIsDir = $false
            $onDisk = [long]0
            if ($rItem) {
                $rExists = $true
                $rIsDir = $rItem.PSIsContainer
                $onDisk = Get-ItemOnDiskBytes -Path $rPath -Directory:$rIsDir
            }
            $hits += [pscustomobject]@{
                InfoName     = $infoFile.Name
                InfoPath     = $infoFile.FullName
                RPath        = $rPath
                RExists      = $rExists
                RIsDir       = $rIsDir
                OriginalPath = $info.OriginalPath
                DeletedAt    = Convert-FileTimeToLocal -FileTime $info.FileTime
                LogicalBytes = $info.LogicalBytes
                OnDiskBytes  = $onDisk
            }
        }
    }
}

$totalLogical = [long]0
$totalOnDisk = [long]0
$orphanInfos = 0
foreach ($hit in $hits) {
    $totalLogical += $hit.LogicalBytes
    $totalOnDisk += $hit.OnDiskBytes
    if (-not $hit.RExists) { $orphanInfos++ }
}

Write-Host '=== 回收站测试条目清理（票 #98）==='
if (-not $Apply) { Write-Host '模式: dry-run（只读不删；真删加 -Apply）' } else { Write-Host '模式: Apply（真删）' }
Write-Host ('扫描        : {0} 个固定盘 / {1} 个 $I 元数据 / 跳过 {2} 个不可访问的 SID 目录' -f @($drives).Count, $totalInfoFiles, $skippedSidDirs)
Write-Host ('命中测试条目: {0} 条  逻辑 {1}  磁盘 {2}' -f @($hits).Count, (Format-Bytes $totalLogical), (Format-Bytes $totalOnDisk))
if ($orphanInfos -gt 0) { Write-Host ('  其中孤立 $I（$R 缺失）: {0} 条，仅删元数据' -f $orphanInfos) }
Write-Host ('非测试条目  : {0} 条（跳过不动）' -f $otherEntries)
if ($buildOutputs -gt 0) {
    Write-Host ('构建产物    : {0} 条（target / node_modules / .git 下的旧文件，不碰）' -f $buildOutputs)
}
if ($parseFailures -gt 0) { Write-Host ('无法解析的 $I: {0} 条（跳过不动）' -f $parseFailures) }

# 逐条明细：原路径 + 删除时间，供复核白名单是否误命中。
if (-not $SummaryOnly) {
    foreach ($hit in $hits) {
        $deletedAtText = if ($hit.DeletedAt) { $hit.DeletedAt.ToString('yyyy-MM-dd HH:mm:ss') } else { '未知' }
        Write-Host ('  {0}  删除 {1}  逻辑 {2}  磁盘 {3}  {4}' -f @(
            $hit.InfoName, $deletedAtText,
            (Format-Bytes $hit.LogicalBytes), (Format-Bytes $hit.OnDiskBytes),
            $hit.OriginalPath))
    }
}

# 疑似测试条目但不在白名单：WARNING + 跳过，绝不静默放过。
if (@($nearMisses).Count -gt 0) {
    $script:ExitCode = 2
    Write-Warning ('发现 {0} 条疑似测试条目（buddyx- 前缀）但不在白名单，已跳过；请核对 undo_perf.rs 命名与白名单：' -f @($nearMisses).Count)
    foreach ($entry in $nearMisses) {
        Write-Warning ('  {0}  {1}' -f $entry.InfoPath, $entry.OriginalPath)
    }
}

if (@($hits).Count -eq 0) {
    Write-Host '回收站里没有白名单内的测试条目，无需清理。'
    exit $script:ExitCode
}

if (-not $Apply) {
    Write-Host 'dry-run 结束：未删除任何文件。确认无误后加 -Apply 真删。'
    exit $script:ExitCode
}

# 先 $R 后 $I：$R 删失败就保留 $I，条目在回收站里仍然可见、可由 Explorer 清空。
$failures = @()
$deletedCount = 0
foreach ($hit in $hits) {
    try {
        if ($hit.RExists) {
            Remove-Item -LiteralPath $hit.RPath -Force -Recurse:$hit.RIsDir -ErrorAction Stop
        }
        Remove-Item -LiteralPath $hit.InfoPath -Force -ErrorAction Stop
        $deletedCount++
    } catch {
        $failures += [pscustomobject]@{ InfoName = $hit.InfoName; Path = $hit.OriginalPath; Error = $_.Exception.Message }
    }
}

if (@($failures).Count -gt 0) {
    $script:ExitCode = 1
    Write-Warning ('删除失败 {0} 条（$I 已保留，条目仍可见，可重试或用资源管理器清空）：' -f @($failures).Count)
    foreach ($failure in $failures) {
        Write-Warning ('  {0}  {1}  {2}' -f $failure.InfoName, $failure.Path, $failure.Error)
    }
}
Write-Host ('Apply 完成: 删除 {0}/{1} 条（逻辑 {2}，磁盘 {3}）' -f $deletedCount, @($hits).Count, (Format-Bytes $totalLogical), (Format-Bytes $totalOnDisk))
exit $script:ExitCode

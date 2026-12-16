#Requires -Version 5.1
<#
.SYNOPSIS
    生成性能门禁的固定夹具目录（票 #72 / ADR-0005）。

.DESCRIPTION
    两档夹具，夹具不入库，路径由参数给（门禁规模模拟夹具一律 ≤500，票 #363 /
    ADR-0008 §9.5）：

    typical —— 500 项，模拟「典型目录」，供 idle 场景的 ≤130MB 判定（预警 120MB）
               与 ui-e2e / fps 门禁共用
    custom  —— 显式给 -Count 自造任意规模（10 万项 large 生成档已退役；确需规模
               探针用本档现做现删，禁止留给门禁当常驻夹具）
    functional —— 结构形状夹具（票 #173）：嵌套 / unicode / 只读 / 隐藏 / junction /
                  权限拒绝子目录，固定 8 个顶层条目，不接受 -Count/-Images/-Executables

    -Images / -Executables 从总条目数里划出一部分，换成真实 PNG（System.Drawing
    生成）与真实可执行文件（从 System32 复制）：缩略图与图标不能拿空目录测
    （#54 口径）。划完之后总条目数仍等于 -Count。

    -Force 会递归删除目标目录（#135 安全护栏）：目标必须是 perf 夹具命名白名单
    内的路径，且不得是盘符根 / 系统目录 / 仓库根；同时必须显式加 -ConfirmForce
    才真删。缺省不带 -Force 时只在空目录里生成，行为不变。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 -Profile typical -Path D:\perf-fixture-1k

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 -Profile custom -Count 100000 -Path D:\perf-fixture-100k -Images 300 -Executables 50
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    # typical 自动给条目数；custom 必须显式给 -Count；functional 固定结构
    [ValidateSet("typical", "custom", "functional")]
    [string]$Profile = "custom",

    [int]$Count = 0,

    # 从 -Count 里划出的 PNG 数量
    [int]$Images = 0,

    # 从 -Count 里划出的 exe 数量（复制真实文件，图标提取才有东西可做）
    [int]$Executables = 0,

    [int]$ImageWidth = 640,

    [int]$ImageHeight = 480,

    # 目录非空时重建会先递归删除；此开关打开删除。
    [switch]$Force,

    # -Force 递归删除的二次确认：防止脚本被误用（如 -Path D:\ -Force）清空整盘。
    [switch]$ConfirmForce
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent

# perf 夹具路径白名单（末段目录名）：只有名字落在白名单里的目录才允许 -Force 递归删除。
# 参照 clean-test-trash.ps1 的命名锚定：宁可拦错让人工加白名单，不可宽泛匹配误删用户数据。
$script:FixtureNamePatterns = @(
    '^typical-\d+$',              # 典型夹具：typical-500（票 #363 起 ≤500）
    '^large-\d+$',                # 遗留 large-* 夹具仅作 -Force 清理放行（生成档已退役，票 #363）
    '^functional-\d+$',           # 结构形状夹具（票 #173）：functional-1
    '^buddyx-perf-\d+-\d+$',      # 撤销性能夹具（与 clean-test-trash 同源）
    '^buddyx-perf-staging-\d+$',
    '^buddyx-chunk-cal-\d+$',
    '^buddyx-guard-\d+$'
)

# #135：纯函数，自测脚本按 AST 抽取它验证 D:\ / 系统目录 / 仓库根被拒、合法夹具放行。
function Test-FixtureForcePath {
    param([string]$TargetPath)

    if ([string]::IsNullOrWhiteSpace($TargetPath)) { return $false }
    $full = $null
    try { $full = [System.IO.Path]::GetFullPath($TargetPath) } catch { return $false }
    $trimmed = $full.TrimEnd('\', '/')

    # 盘符根（D:\）、UNC 共享根本身绝不许递归删。
    $root = [System.IO.Path]::GetPathRoot($full)
    if ([string]::IsNullOrWhiteSpace($root)) { return $false }
    if ([string]::Equals($trimmed, $root.TrimEnd('\', '/'), [StringComparison]::OrdinalIgnoreCase)) { return $false }

    # 系统目录 / 仓库根及其祖先：无论名字如何都拒绝。
    $forbidden = @($env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, $repoRoot)
    foreach ($dir in $forbidden) {
        if ([string]::IsNullOrWhiteSpace($dir)) { continue }
        $forbiddenFull = [System.IO.Path]::GetFullPath($dir).TrimEnd('\', '/')
        if ([string]::Equals($trimmed, $forbiddenFull, [StringComparison]::OrdinalIgnoreCase) -or
            $trimmed.StartsWith($forbiddenFull + '\', [StringComparison]::OrdinalIgnoreCase)) { return $false }
    }

    # 末段目录名必须命中夹具白名单。
    $leaf = Split-Path -Path $trimmed -Leaf
    foreach ($pattern in $script:FixtureNamePatterns) {
        if ($leaf -match $pattern) { return $true }
    }
    return $false
}

# functional 档会生成 junction（重解析点）与 icacls 拒读子目录，普通 Remove-Item -Recurse
# 对这两类都会翻车：PS5.1 的 -Recurse 可能穿透 junction 删到目标内容，拒读目录让枚举失败。
# 删除前先摘重解析点、重置 ACL（best-effort，/c 遇错继续），再走递归删除。
function Remove-FixtureTree {
    param([string]$TargetPath)

    $reparse = @(Get-ChildItem -LiteralPath $TargetPath -Recurse -Force -Attributes ReparsePoint -ErrorAction SilentlyContinue)
    foreach ($item in $reparse) {
        if ($item.PSIsContainer) {
            [void][System.IO.Directory]::Delete($item.FullName)
        }
        else {
            [void][System.IO.File]::Delete($item.FullName)
        }
    }
    & icacls.exe $TargetPath /reset /t /c 2>$null | Out-Null
    Remove-Item -LiteralPath $TargetPath -Recurse -Force
}

# ---- functional 结构形状夹具（票 #173）：固定 8 个顶层条目 ----
# 每类形状各造一个代表，供 UI 真机验证与 #175 场景扩面复用：
#   1 nested         嵌套三层（level1/level2/叶子.txt）
#   2 中文目录        unicode 目录 + 中文文件名
#   3 日语ファイル    unicode 文件名
#   4 📁emoji条目     emoji / 代理对文件名
#   5 readonly       只读属性文件
#   6 hidden         隐藏属性文件
#   7 junction-链接   指向 nested 的 junction（重解析点）
#   8 denied-拒绝     icacls 拒读子目录（RD 拒绝，枚举应得访问拒绝）
function New-FunctionalStructure {
    param([string]$Root)

    # 嵌套三层
    $nested = Join-Path $Root "nested"
    New-Item -ItemType Directory -Path (Join-Path $nested "level1\level2") -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $nested "level1\level2\叶子.txt") -Value "leaf"
    Set-Content -LiteralPath (Join-Path $nested "普通文件.txt") -Value "plain"

    # unicode 名称：目录、中文、日文、emoji
    $unicode = Join-Path $Root "中文目录"
    New-Item -ItemType Directory -Path $unicode | Out-Null
    Set-Content -LiteralPath (Join-Path $unicode "量子报告.txt") -Value "unicode"
    Set-Content -LiteralPath (Join-Path $Root "日语ファイル.txt") -Value "unicode"
    Set-Content -LiteralPath (Join-Path $Root "📁emoji条目.txt") -Value "unicode"

    # 只读 / 隐藏属性
    $readonly = Join-Path $Root "readonly-只读.txt"
    Set-Content -LiteralPath $readonly -Value "readonly"
    Set-ItemProperty -LiteralPath $readonly -Name IsReadOnly -Value $true
    $hidden = Join-Path $Root "hidden-隐藏.txt"
    Set-Content -LiteralPath $hidden -Value "hidden"
    Set-ItemProperty -LiteralPath $hidden -Name Attributes -Value ([System.IO.FileAttributes]::Hidden)

    # junction：指向嵌套子目录的重解析点（目录里出现「两个入口指向同一内容」）
    New-Item -ItemType Junction -Path (Join-Path $Root "junction-链接") -Target $nested | Out-Null

    # 权限拒绝子目录：先放文件再拒读（RD = 读数据 / 列目录），枚举它应得到访问拒绝
    $denied = Join-Path $Root "denied-拒绝"
    New-Item -ItemType Directory -Path $denied | Out-Null
    Set-Content -LiteralPath (Join-Path $denied "机密.txt") -Value "denied"
    & icacls.exe $denied /deny "*S-1-1-0:(OI)(CI)(RD)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Output "ERROR: icacls 拒读设置失败（exit $LASTEXITCODE），denied-拒绝 子目录不完整"
        exit 1
    }
}

if ($Profile -eq "functional") {
    # 固定结构档：数量由结构决定（8 个顶层条目），不接受数量参数，防止误当 typical 用。
    if ($Count -gt 0 -or $Images -gt 0 -or $Executables -gt 0) {
        Write-Output "ERROR: -Profile functional 是固定结构夹具（8 个顶层条目），不接受 -Count / -Images / -Executables"
        exit 1
    }
    $Count = 8
}
elseif ($Count -le 0) {
    $Count = switch ($Profile) {
        "typical" { 500 }
        default { 0 }
    }
}
if ($Count -le 0) {
    Write-Output "ERROR: -Profile custom 需要显式给 -Count"
    exit 1
}
if (($Images + $Executables) -gt $Count) {
    Write-Output "ERROR: -Images ($Images) + -Executables ($Executables) 超过总条目数 $Count"
    exit 1
}

if ((Test-Path $Path) -and -not $Force) {
    $existing = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction SilentlyContinue).Count
    if ($existing -gt 0) {
        Write-Output "ERROR: $Path 已有 $existing 个条目；确认要重建请加 -Force（会删除该目录）"
        exit 1
    }
}

if ($Force -and (Test-Path $Path)) {
    if (-not $ConfirmForce) {
        Write-Output "ERROR: -Force 递归删除需显式加 -ConfirmForce 二次确认，防止误删（如 -Path D:\ -Force）。"
        exit 2
    }
    if (-not (Test-FixtureForcePath -TargetPath $Path)) {
        Write-Output "ERROR: 目标路径不在 perf 夹具白名单内，或属于盘符根 / 系统目录 / 仓库根，拒绝递归删除：$Path"
        Write-Output "      允许的夹具末段名：typical-<N> / large-<N> / buddyx-perf-* 等（见脚本顶部 FixtureNamePatterns）。"
        exit 2
    }
    Remove-FixtureTree -TargetPath $Path
}

[void][System.IO.Directory]::CreateDirectory($Path)

$sw = [System.Diagnostics.Stopwatch]::StartNew()

# ---- functional：结构形状档，生成完直接走自己的核对与 DONE ----
if ($Profile -eq "functional") {
    New-FunctionalStructure -Root $Path
    $actual = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction SilentlyContinue).Count
    if ($actual -ne $Count) {
        Write-Output "ERROR: functional 夹具条目数不符：预期 $Count，实际 $actual（junction / 拒读子目录可能创建失败）"
        exit 1
    }
    Write-Output ("DONE: functional 结构夹具 8 个顶层条目，实际 {0}，用时 {1:N1}s，目录 {2}" -f `
            $actual, $sw.Elapsed.TotalSeconds, $Path)
    exit 0
}

$plain = $Count - $Images - $Executables

# ---- 普通空文件：0 字节，枚举与排序的成本，不含读内容的成本 ----
for ($i = 0; $i -lt $plain; $i++) {
    $name = "entry-{0:D6}.txt" -f $i
    $full = [System.IO.Path]::Combine($Path, $name)
    $stream = [System.IO.File]::Create($full)
    $stream.Dispose()

    if (($i + 1) % 10000 -eq 0) {
        Write-Output ("  文本 {0} / {1}  ({2:N1}s)" -f ($i + 1), $plain, $sw.Elapsed.TotalSeconds)
    }
}

# ---- 图片：真 PNG，尺寸可通过参数调整；纯色 + 对角线避免压成几十字节 ----
if ($Images -gt 0) {
    Add-Type -AssemblyName System.Drawing
    for ($i = 0; $i -lt $Images; $i++) {
        $full = [System.IO.Path]::Combine($Path, ("image-{0:D6}.png" -f $i))
        $bitmap = [System.Drawing.Bitmap]::new($ImageWidth, $ImageHeight)
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        try {
            $color = [System.Drawing.Color]::FromArgb(255, (($i * 37) % 256), (($i * 73) % 256), (($i * 113) % 256))
            $brush = [System.Drawing.SolidBrush]::new($color)
            try {
                $graphics.FillRectangle($brush, 0, 0, $ImageWidth, $ImageHeight)
                $pen = [System.Drawing.Pen]::new([System.Drawing.Color]::White, 4)
                try {
                    $graphics.DrawLine($pen, 0, 0, $ImageWidth - 1, $ImageHeight - 1)
                }
                finally {
                    $pen.Dispose()
                }
            }
            finally {
                $brush.Dispose()
            }
        }
        finally {
            $graphics.Dispose()
        }
        try {
            $bitmap.Save($full, [System.Drawing.Imaging.ImageFormat]::Png)
        }
        finally {
            $bitmap.Dispose()
        }
    }
    Write-Output ("  图片 {0} 张（{1}x{2}）  累计 {3:N1}s" -f $Images, $ImageWidth, $ImageHeight, $sw.Elapsed.TotalSeconds)
}

# ---- exe：复制系统里现成的小可执行文件，图标提取面对的是真实 PE ----
if ($Executables -gt 0) {
    $source = Join-Path $env:SystemRoot "System32\notepad.exe"
    if (-not (Test-Path -LiteralPath $source)) {
        $source = Join-Path $env:SystemRoot "System32\cmd.exe"
    }
    if (-not (Test-Path -LiteralPath $source)) {
        Write-Output "ERROR: 找不到可复制的 exe（System32\notepad.exe / cmd.exe），-Executables 无法生成"
        exit 1
    }
    for ($i = 0; $i -lt $Executables; $i++) {
        $full = [System.IO.Path]::Combine($Path, ("app-{0:D6}.exe" -f $i))
        Copy-Item -LiteralPath $source -Destination $full
    }
    Write-Output ("  exe {0} 个（源 {1}）  累计 {2:N1}s" -f $Executables, $source, $sw.Elapsed.TotalSeconds)
}

$actual = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction SilentlyContinue).Count
Write-Output ("DONE: {0} 个条目（文本 {1} / 图片 {2} / exe {3}），实际 {4}，用时 {5:N1}s，目录 {6}" -f `
        $Count, $plain, $Images, $Executables, $actual, $sw.Elapsed.TotalSeconds, $Path)

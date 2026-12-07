#Requires -Version 5.1
<#
.SYNOPSIS
    生成性能门禁的固定夹具目录（票 #72 / ADR-0005）。

.DESCRIPTION
    两档夹具，夹具不入库，路径由参数给：

      typical —— 1000 项，模拟「典型目录」，供 idle 场景的 ≤130MB 判定（预警 120MB）
      large   —— 10 万项，供「10 万项 ≤150MB」硬上限判定

    -Images / -Executables 从总条目数里划出一部分，换成真实 PNG（System.Drawing
    生成）与真实可执行文件（从 System32 复制）：缩略图与图标不能拿空目录测
    （#54 口径）。划完之后总条目数仍等于 -Count，10 万项就是 10 万项。

    生成 10 万空文件在 NTFS 上约 1–3 分钟；掺图片会明显变慢。

    -Force 会递归删除目标目录（#135 安全护栏）：目标必须是 perf 夹具命名白名单
    内的路径，且不得是盘符根 / 系统目录 / 仓库根；同时必须显式加 -ConfirmForce
    才真删。缺省不带 -Force 时只在空目录里生成，行为不变。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 -Profile large -Path D:\perf-fixture-100k -Images 300 -Executables 50

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 -Profile typical -Path D:\perf-fixture-1k
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    # typical / large 自动给条目数；custom 必须显式给 -Count
    [ValidateSet("typical", "large", "custom")]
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
    '^typical-\d+$',              # 典型夹具：typical-1000
    '^large-\d+$',                # 10 万项夹具：large-100000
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

if ($Count -le 0) {
    $Count = switch ($Profile) {
        "typical" { 1000 }
        "large" { 100000 }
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
    Remove-Item -LiteralPath $Path -Recurse -Force
}

[void][System.IO.Directory]::CreateDirectory($Path)

$plain = $Count - $Images - $Executables
$sw = [System.Diagnostics.Stopwatch]::StartNew()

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

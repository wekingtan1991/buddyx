#Requires -Version 5.1
<#
.SYNOPSIS
    生成 10 万项目录夹具，供 ≤150MB 硬上限场景使用（ADR-0005）。

.DESCRIPTION
    创建 Count 个空文件。用于 perf-check.ps1 -Scenario large；该场景要等票 #6
    （主窗口 + 目录打开）落地后才能测。生成 10 万空文件在 NTFS 上约 1–3 分钟。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 -Path D:\perf-fixture-100k
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    [int]$Count = 100000,

    [switch]$Force
)

$ErrorActionPreference = "Stop"

if ((Test-Path $Path) -and -not $Force) {
    $existing = @(Get-ChildItem -LiteralPath $Path -File -ErrorAction SilentlyContinue).Count
    if ($existing -gt 0) {
        Write-Output "ERROR: $Path 已有 $existing 个文件；确认要重建请加 -Force（会删除该目录）"
        exit 1
    }
}

if ($Force -and (Test-Path $Path)) {
    Remove-Item -LiteralPath $Path -Recurse -Force
}

[void][System.IO.Directory]::CreateDirectory($Path)

$sw = [System.Diagnostics.Stopwatch]::StartNew()
for ($i = 0; $i -lt $Count; $i++) {
    $name = "entry-{0:D6}.txt" -f $i
    $full = [System.IO.Path]::Combine($Path, $name)
    $stream = [System.IO.File]::Create($full)
    $stream.Dispose()

    if (($i + 1) % 10000 -eq 0) {
        Write-Output ("  {0} / {1}  ({2:N1}s)" -f ($i + 1), $Count, $sw.Elapsed.TotalSeconds)
    }
}

Write-Output ("DONE: {0} 个文件，用时 {1:N1}s，目录 {2}" -f $Count, $sw.Elapsed.TotalSeconds, $Path)

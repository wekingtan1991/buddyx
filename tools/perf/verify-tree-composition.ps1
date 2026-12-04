#Requires -Version 5.1
<#
.SYNOPSIS
    #122 回归验证：Assert-TreeComposition 的 NOTE 不得污染返回值。

.DESCRIPTION
    用 PowerShell AST 从 perf-check.ps1 抽取真实的 Assert-TreeComposition 定义，
    在 StrictMode -Version Latest 下验证两条语义：

      1) CI 模式（Enforce=$false）组成异常时只记录不判失败，返回值是单个
         [pscustomobject]，$composition.Browser 可直接访问。修复前 NOTE 字符串
         混进返回值，StrictMode 下访问 .Browser 抛
         "The property 'Browser' cannot be found on this object"。
      2) local 模式（Enforce=$true）组成异常仍 exit 2（硬门禁语义不变）。

    不启动应用、不采性能，秒级完成。

.PARAMETER ScriptPath
    待验证的 perf-check.ps1 路径；缺省为本目录下的 perf-check.ps1。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/verify-tree-composition.ps1
#>
[CmdletBinding()]
param([string]$ScriptPath)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (-not $ScriptPath) { $ScriptPath = Join-Path $PSScriptRoot "perf-check.ps1" }
if (-not (Test-Path -LiteralPath $ScriptPath)) { throw "找不到待验证脚本：$ScriptPath" }

# ---- 从真实脚本抽取函数定义，避免测试与实现复制粘贴漂移 ----
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw "脚本解析失败：$($parseErrors[0].Message)" }
$functionAst = $ast.FindAll({
    param($node)
    ($node -is [System.Management.Automation.Language.FunctionDefinitionAst]) -and ($node.Name -eq "Assert-TreeComposition")
}, $true) | Select-Object -First 1
if ($null -eq $functionAst) { throw "未找到 Assert-TreeComposition 定义：$ScriptPath" }
$definition = $functionAst.Extent.Text
Invoke-Expression $definition

# 合成「缺 gpu-process / renderer」的异常树：CI runner 软栈渲染的典型形态。
$syntheticAll = @(
    [pscustomobject]@{ ProcessId = 100; Name = "buddyx.exe"; CommandLine = "buddyx.exe --open fixture" },
    [pscustomobject]@{ ProcessId = 200; Name = "msedgewebview2.exe"; CommandLine = "msedgewebview2.exe --user-data-dir=com.buddyx.app" }
)
$treeIds = [int[]]@(100, 200)
$failures = New-Object System.Collections.ArrayList
$tag = $PID

# ---- 用例 1：CI 模式，异常只记录、正常出数 ----
$warnFile = Join-Path $env:TEMP "buddyx-122-warn-$tag.txt"
$composition = $null
try {
    $composition = Assert-TreeComposition -All $syntheticAll -TreeIds $treeIds -Enforce:$false 3>$warnFile
}
catch {
    [void]$failures.Add("CI 模式调用抛异常：$($_.Exception.Message)")
}
if ($null -eq $composition) {
    [void]$failures.Add("CI 模式未返回组成对象")
}
elseif ($composition -is [array]) {
    [void]$failures.Add("返回值为数组（$($composition.Count) 项）：NOTE 字符串污染了返回值")
    # 显式复现主线报的 StrictMode 错误，作为回归证据。
    try {
        $probe = $composition.Browser
        [void]$failures.Add("数组态下 .Browser 未抛错（StrictMode 下本应抛错）")
    }
    catch {
        Write-Output ("PASS  复现原报错: " + $_.Exception.Message)
    }
}
elseif ($composition -isnot [pscustomobject]) {
    [void]$failures.Add("返回值类型错误：$($composition.GetType().FullName)")
}
else {
    # StrictMode 下访问属性：修复前这里会因数组里的字符串元素抛错。
    $browser = $composition.Browser
    $gpu = $composition.Gpu
    $renderer = $composition.Renderer
    $total = $composition.Total
    Write-Output ("PASS  CI 模式返回值: Browser={0} Gpu={1} Renderer={2} Total={3}" -f $browser, $gpu, $renderer, $total)
    if ($browser -ne 1 -or $gpu -ne 0 -or $renderer -ne 0 -or $total -ne 2) {
        [void]$failures.Add("组成字段与合成树不符：browser=$browser gpu=$gpu renderer=$renderer total=$total")
    }
}
$warnText = if (Test-Path -LiteralPath $warnFile) { (Get-Content -LiteralPath $warnFile -Raw) } else { "" }
if ($warnText -match "进程树组成与本地口径不同") {
    Write-Output "PASS  NOTE 走 warning 流，未进返回值"
}
else {
    [void]$failures.Add("warning 流里找不到组成 NOTE（是否仍用 Write-Output？）：$warnText")
}

# ---- 用例 2：local 模式，异常仍 exit 2（子进程里跑，避免终止验证脚本）----
$funcFile = Join-Path $env:TEMP "buddyx-122-func-$tag.ps1"
$childFile = Join-Path $env:TEMP "buddyx-122-child-$tag.ps1"
# 抽取的函数含中文，子进程是 PS 5.1：必须带 BOM，否则按 ANSI 解码成乱码而解析失败。
[System.IO.File]::WriteAllText($funcFile, $definition + "`n", (New-Object System.Text.UTF8Encoding $true))
$funcFileLiteral = $funcFile -replace "'", "''"
$childSource = @"
Set-StrictMode -Version Latest
`$ErrorActionPreference = "Stop"
. '$funcFileLiteral'
`$all = @(
    [pscustomobject]@{ ProcessId = 100; Name = "buddyx.exe"; CommandLine = "buddyx.exe" },
    [pscustomobject]@{ ProcessId = 200; Name = "msedgewebview2.exe"; CommandLine = "msedgewebview2.exe" }
)
Assert-TreeComposition -All `$all -TreeIds ([int[]]@(100,200)) -Enforce
"@
[System.IO.File]::WriteAllText($childFile, $childSource, (New-Object System.Text.UTF8Encoding $false))
# Start-Process 在本机撞 HTTPS_PROXY / https_proxy 大小写重复键（ArgumentExpression），
# 改用调用操作符起子进程；EAP 临时放宽，避免子进程 stderr 被当成终止错误。
$savedEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    $childOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $childFile 2>&1
    $childExit = $LASTEXITCODE
}
finally {
    $ErrorActionPreference = $savedEap
}
if ($childExit -eq 2) {
    Write-Output "PASS  local 模式组成异常仍 exit 2"
}
else {
    $errText = ($childOutput | Out-String) -replace "\s+", " "
    [void]$failures.Add("local 模式组成异常退出码 = $childExit（应 2）；输出: $errText")
}

# ---- 汇总 ----
foreach ($f in $failures) { Write-Output ("FAIL  " + $f) }
foreach ($path in @($warnFile, $funcFile, $childFile)) {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -ErrorAction SilentlyContinue }
}
if ($failures.Count -gt 0) {
    Write-Output ("VERDICT: FAIL（{0} 项）" -f $failures.Count)
    exit 1
}
Write-Output "VERDICT: PASS"
exit 0

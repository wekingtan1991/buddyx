#Requires -Version 5.1
<#
.SYNOPSIS
    #135 回归验证：perf 夹具路径 / 基线可比性 / -Force 路径守卫。

.DESCRIPTION
    用 PowerShell AST 从 perf-check.ps1 与 new-fixture.ps1 抽取真实函数定义，
    避免自测与实现复制粘贴漂移。覆盖：

      1) Assert-FixturePathString：数组 / null / 空白一律判失败（返回 $null），
         只有单个非空字符串放行——防 NOTE 污染 --open（#135 P1）。
      2) Get-OpenArgumentFromCommandLine：从 --open "path" / --open path /
         --open=path 三种写法里正确取回夹具，取不到返回 $null。
      3) Get-BaselineIncomparableReasons：scenario 不符 / 口径不符 / runner 不符 /
         基线缺失 / 超期 / measuredAt 缺失分别给出不可比原因；完全相同的基线返回空。
      4) Test-FixtureForcePath：D:\ / 系统目录 / 仓库根拒绝；typical-1000 等
         白名单夹具放行——防 -Force 任意路径递归删除（#135 P2）。

    不启动应用、不造夹具，秒级完成。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/verify-perf-integrity.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$checks = New-Object System.Collections.ArrayList
$failures = New-Object System.Collections.ArrayList

function Add-Check {
    param([string]$Name, [bool]$Ok)
    [void]$checks.Add([pscustomobject]@{ Name = $Name; Ok = $Ok })
}

function Import-FunctionFromScript {
    param([string]$ScriptPath, [string]$FunctionName)
    if (-not (Test-Path -LiteralPath $ScriptPath)) { throw "找不到脚本：$ScriptPath" }
    $tokens = $null
    $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count -gt 0) { throw "脚本解析失败（$ScriptPath）：$($parseErrors[0].Message)" }
    $fn = $ast.FindAll({
        param($node)
        ($node -is [System.Management.Automation.Language.FunctionDefinitionAst]) -and ($node.Name -eq $FunctionName)
    }, $true) | Select-Object -First 1
    if ($null -eq $fn) { throw "未找到函数 $FunctionName：$ScriptPath" }
    # Invoke-Expression 在函数作用域里定义的东西不会外泄；用 script: 前缀钉到脚本作用域。
    $snippet = $fn.Extent.Text -replace '^(function\s+)', 'function script:'
    Invoke-Expression $snippet
}

$dir = $PSScriptRoot
Import-FunctionFromScript -ScriptPath (Join-Path $dir "perf-check.ps1") -FunctionName "Assert-FixturePathString"
Import-FunctionFromScript -ScriptPath (Join-Path $dir "perf-check.ps1") -FunctionName "Get-OpenArgumentFromCommandLine"
Import-FunctionFromScript -ScriptPath (Join-Path $dir "perf-check.ps1") -FunctionName "Get-BaselineIncomparableReasons"
Import-FunctionFromScript -ScriptPath (Join-Path $dir "new-fixture.ps1") -FunctionName "Test-FixtureForcePath"

# Test-FixtureForcePath 引用了 new-fixture.ps1 的脚本级变量；AST 抽取后必须注入同值。
# 与 new-fixture.ps1 顶部 FixtureNamePatterns 保持逐字一致（含退役的 large-* 清理放行）。
$script:FixtureNamePatterns = @(
    '^typical-\d+$',
    '^large-\d+$',
    '^functional-\d+$',
    '^buddyx-perf-\d+-\d+$',
    '^buddyx-perf-staging-\d+$',
    '^buddyx-chunk-cal-\d+$',
    '^buddyx-guard-\d+$'
)
$repoRoot = Split-Path (Split-Path $dir -Parent) -Parent

# ---- 1. 夹具路径返回类型 ----
Add-Check -Name "单字符串夹具路径放行" -Ok ((Assert-FixturePathString -Value 'C:\fixtures\typical-1000') -eq 'C:\fixtures\typical-1000')
Add-Check -Name "数组返回值被拒（NOTE 污染）" -Ok ($null -eq (Assert-FixturePathString -Value @('NOTE: 典型夹具不存在', 'C:\fixtures\typical-1000')))
Add-Check -Name "null 返回值被拒" -Ok ($null -eq (Assert-FixturePathString -Value $null))
Add-Check -Name "空白字符串被拒" -Ok ($null -eq (Assert-FixturePathString -Value '   '))
Add-Check -Name "非字符串类型被拒" -Ok ($null -eq (Assert-FixturePathString -Value 12345))

# ---- 2. --open 参数落地 ----
Add-Check -Name "--open 带引号取值" -Ok ((Get-OpenArgumentFromCommandLine -CommandLine 'buddyx.exe --open "D:\fixtures\typical-1000"') -eq 'D:\fixtures\typical-1000')
Add-Check -Name "--open 不带引号取值" -Ok ((Get-OpenArgumentFromCommandLine -CommandLine 'buddyx.exe --open D:\fixtures\typical-1000') -eq 'D:\fixtures\typical-1000')
Add-Check -Name "--open= 写法取值" -Ok ((Get-OpenArgumentFromCommandLine -CommandLine 'buddyx.exe --open=D:\fixtures\typical-1000') -eq 'D:\fixtures\typical-1000')
Add-Check -Name "--open 空格路径完整取值" -Ok ((Get-OpenArgumentFromCommandLine -CommandLine 'buddyx.exe --open "C:\Users\John Doe\typical-1000" --no-entry-icons') -eq 'C:\Users\John Doe\typical-1000')
Add-Check -Name "无 --open 返回 null" -Ok ($null -eq (Get-OpenArgumentFromCommandLine -CommandLine 'buddyx.exe --no-entry-icons'))
Add-Check -Name "NOTE 文本不会被误当夹具（引号内是 NOTE）" -Ok ((Get-OpenArgumentFromCommandLine -CommandLine 'buddyx.exe --open "NOTE: 典型夹具不存在"') -like 'NOTE:*')

# ---- 3. 基线不可比判失败 ----
$now = Get-Date '2026-12-05'
$goodBase = [pscustomobject]@{ scenario = "idle-typical"; metricScope = "full-functional"; runner = "ci/Windows"; commit = "abc1234"
    fixture = [pscustomobject]@{ entries = 500 }
    metrics = [pscustomobject]@{ idlePrivateWorkingSetMb = 115.0; coldStartMs = 400 }
}
function Get-Reasons {
    param($Baseline = $goodBase, [string]$Runner = 'ci/Windows', [string]$Scenario = 'idle-typical',
          [string]$Scope = 'full-functional', [string]$MeasuredAt = '2026-12-01', [int]$MaxAgeDays = 30,
          [int]$CurrentFixtureEntries = 500)
    $params = @{
        Baseline = $Baseline; CurrentRunner = $Runner; CurrentScenario = $Scenario
        CurrentScope = $Scope; MeasuredAt = $MeasuredAt; Now = $now; MaxAgeDays = $MaxAgeDays
        CurrentFixtureEntries = $CurrentFixtureEntries
    }
    return @(Get-BaselineIncomparableReasons @params)
}

$noReason = @(Get-Reasons)
Add-Check -Name "完全可比的基线无不可比原因" -Ok ($noReason.Count -eq 0)
Add-Check -Name "scenario 不符判不可比" -Ok (((Get-Reasons -Scenario 'idle-scaffold') -join ' ') -match 'scenario 不符')
Add-Check -Name "口径不符判不可比" -Ok (((Get-Reasons -Scope 'core-paginated') -join ' ') -match '口径不符')
Add-Check -Name "runner 不符判不可比" -Ok (((Get-Reasons -Runner 'local') -join ' ') -match 'runner 不符')
Add-Check -Name "基线缺失判不可比" -Ok (((Get-Reasons -Baseline $null) -join ' ') -match '缺失')
Add-Check -Name "基线超期判不可比" -Ok (((Get-Reasons -MeasuredAt '2026-09-01') -join ' ') -match '超期')
Add-Check -Name "measuredAt 缺失判不可比" -Ok (((Get-Reasons -MeasuredAt '') -join ' ') -match 'measuredAt')
Add-Check -Name "缺 metrics 判不可比" -Ok (((Get-Reasons -Baseline ([pscustomobject]@{ scenario = 'idle-typical' })) -join ' ') -match 'metrics')
# 夹具条目数守卫（票 #363 / ADR-0008 §9.5）：typical-1000 → typical-500 后旧基线必须判不可比。
$staleBase = [pscustomobject]@{ scenario = "idle-typical"; metricScope = "full-functional"; runner = "ci/Windows"; commit = "abc1234"
    fixture = [pscustomobject]@{ entries = 1000 }
    metrics = [pscustomobject]@{ idlePrivateWorkingSetMb = 115.0; coldStartMs = 400 }
}
Add-Check -Name "夹具条目数不符判不可比（基线 1000 / 当前 500）" -Ok (((Get-Reasons -Baseline $staleBase -CurrentFixtureEntries 500) -join ' ') -match '条目数不符')
Add-Check -Name "条目数相同（500 / 500）仍可比" -Ok ($noReason.Count -eq 0)
Add-Check -Name "基线缺 fixture 条目数判不可比" -Ok (((Get-Reasons -Baseline ([pscustomobject]@{ scenario = 'idle-typical'; metricScope = 'full-functional'; runner = 'ci/Windows'; metrics = [pscustomobject]@{ idlePrivateWorkingSetMb = 115.0; coldStartMs = 400 } })) -join ' ') -match 'fixture.entries')

# ---- 4. -Force 路径白名单 ----
$driveRoot = if ($env:SystemDrive) { $env:SystemDrive + '\' } else { 'D:\' }
Add-Check -Name "盘符根 D:\ 被拒" -Ok (-not (Test-FixtureForcePath -TargetPath $driveRoot))
Add-Check -Name "系统目录被拒" -Ok (-not (Test-FixtureForcePath -TargetPath (Join-Path $env:SystemRoot 'System32')))
Add-Check -Name "仓库根被拒" -Ok (-not (Test-FixtureForcePath -TargetPath (Split-Path (Split-Path $dir -Parent) -Parent)))
Add-Check -Name "typical-500 夹具放行" -Ok (Test-FixtureForcePath -TargetPath (Join-Path $env:TEMP 'BuddyX\perf-fixtures\typical-500'))
Add-Check -Name "typical-1000 夹具放行" -Ok (Test-FixtureForcePath -TargetPath (Join-Path $env:TEMP 'BuddyX\perf-fixtures\typical-1000'))
Add-Check -Name "large-100000 夹具放行（遗留目录仅清理放行，生成档已退役，票 #363）" -Ok (Test-FixtureForcePath -TargetPath 'D:\perf-fixtures\large-100000')
Add-Check -Name "functional-1 夹具放行" -Ok (Test-FixtureForcePath -TargetPath (Join-Path $env:TEMP 'BuddyX\perf-fixtures\functional-1'))
Add-Check -Name "用户普通目录被拒（名字不在白名单）" -Ok (-not (Test-FixtureForcePath -TargetPath 'D:\我的文档\重要资料'))

# ---- 汇总 ----
foreach ($c in $checks) {
    Write-Output ("{0}  {1}" -f $(if ($c.Ok) { 'PASS' } else { 'FAIL' }), $c.Name)
    if (-not $c.Ok) { [void]$failures.Add($c.Name) }
}
if ($failures.Count -gt 0) {
    Write-Output ("VERDICT: FAIL（{0} 项）" -f $failures.Count)
    exit 1
}
Write-Output ("VERDICT: PASS（{0} 项）" -f $checks.Count)
exit 0

#Requires -Version 5.1
<#
.SYNOPSIS
    #131 regression check: per-sample anomaly detection (root count / composition change).

.DESCRIPTION
    Extracts the real Get-SampleAnomaly definition from perf-check.ps1 via PowerShell AST
    so the test cannot drift from the implementation. Covers: clean first sample, root=0,
    root=2 (must be fatal and name the sample index), composition change fatal in local
    mode, and composition change suspicious-only in ci/nightly mode.
    Does not launch the app; completes in seconds.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/verify-sampling-observability.ps1
#>
[CmdletBinding()]
param([string]$ScriptPath)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (-not $ScriptPath) { $ScriptPath = Join-Path $PSScriptRoot "perf-check.ps1" }
if (-not (Test-Path -LiteralPath $ScriptPath)) { throw "Missing script under test: $ScriptPath" }

$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw "Parse failed: $($parseErrors[0].Message)" }
$functionAst = $ast.FindAll({
    param($node)
    ($node -is [System.Management.Automation.Language.FunctionDefinitionAst]) -and ($node.Name -eq "Get-SampleAnomaly")
}, $true) | Select-Object -First 1
if ($null -eq $functionAst) { throw "Get-SampleAnomaly not found in $ScriptPath" }
Invoke-Expression $functionAst.Extent.Text

$base = [pscustomobject]@{ Browser = 1; Gpu = 1; Renderer = 1; Total = 7 }
$changed = [pscustomobject]@{ Browser = 1; Gpu = 1; Renderer = 2; Total = 9 }
$one = [int[]]@(100)
$checks = New-Object System.Collections.ArrayList

function Add-Check {
    param([string]$Name, [bool]$Ok)
    [void]$checks.Add([pscustomobject]@{ Name = $Name; Ok = $Ok })
}

$first = Get-SampleAnomaly -Index 1 -RootIds $one -Composition $base -BaselineComposition $null -EnforceComposition $true
Add-Check -Name "first sample clean" -Ok ($null -eq $first)

$missing = Get-SampleAnomaly -Index 2 -RootIds ([int[]]@()) -Composition $base -BaselineComposition $base -EnforceComposition $false
Add-Check -Name "root=0 fatal with reason" -Ok ($null -ne $missing -and $missing.fatal -and $missing.reason -match "root=0")

$second = Get-SampleAnomaly -Index 3 -RootIds ([int[]]@(100, 200)) -Composition $base -BaselineComposition $base -EnforceComposition $false
Add-Check -Name "root=2 fatal with reason" -Ok ($null -ne $second -and $second.fatal -and $second.kind -eq "root-multiple" -and $second.reason -match "root=2" -and $second.reason -match "3")

$localChange = Get-SampleAnomaly -Index 4 -RootIds $one -Composition $changed -BaselineComposition $base -EnforceComposition $true
Add-Check -Name "composition change fatal in local" -Ok ($null -ne $localChange -and $localChange.fatal -and $localChange.kind -eq "composition-change")

$ciChange = Get-SampleAnomaly -Index 4 -RootIds $one -Composition $changed -BaselineComposition $base -EnforceComposition $false
Add-Check -Name "composition change suspicious in ci" -Ok ($null -ne $ciChange -and -not $ciChange.fatal)

foreach ($check in $checks) { Write-Output ("{0}  {1}" -f $(if ($check.Ok) { "PASS" } else { "FAIL" }), $check.Name) }
$failed = @($checks | Where-Object { -not $_.Ok })
if ($failed.Count -gt 0) { Write-Output ("VERDICT: FAIL ({0})" -f $failed.Count); exit 1 }
Write-Output "VERDICT: PASS"
exit 0

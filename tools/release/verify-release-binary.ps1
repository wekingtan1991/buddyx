#Requires -Version 5.1
<#
.SYNOPSIS
    票 #199：发布二进制渲染自检——没有 vite 服务时也必须渲染出真实界面。

.DESCRIPTION
    事故背景：release 二进制可能把 build.devUrl（http://localhost:1420）当首页，
    进程活着、窗口也在，但窗口里是 Chromium 的 `ERR_CONNECTION_REFUSED`。
    只看「进程没退出 / 窗口句柄存在」抓不住，必须看窗口内容。

    本脚本：
      1. 拒绝锁屏会话（WebView2 不完成页面加载，结论无效）；
      2. 先断言 1420 端口没有 LISTEN（有 vite 就不是干净环境，exit 2）；
      3. 清掉本应用残留后启动 release 二进制，--open 一个 1000 项目录；
      4. 用 UI Automation 读窗口内文本，必须出现真实 UI 标记（目录内容 / Folder contents），
         且不得出现 Chromium 错误页标记（ERR_CONNECTION_REFUSED / 无法访问此页面 等）；
      5. 抓一张 PrintWindow 截图，写 release-selfcheck.json 供失败时取证。

    退出码：0 通过 / 1 页面是错误页或空白（产物坏）/ 2 测不出结论（锁屏、端口被占、
    窗口不出现、UIA 不可用）/ 3 夹具不可用。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/release/verify-release-binary.ps1 `
      -ExePath src-tauri/target/release/buddyx.exe
#>
[CmdletBinding()]
param(
    [string]$ExePath,

    [string]$FixturePath,

    [int]$TimeoutSeconds = 90,

    [string]$ResultJsonPath = "release-selfcheck.json",

    [string]$ScreenshotPath = "release-selfcheck.png",

    # 真实 UI 的稳定标记（中英文都认）；夹具目录名会自动追加。
    [string[]]$ExpectedMarkers = @("目录内容", "Folder contents"),

    # 仅本地诊断：1420 被自己的 vite 占用时，用 Chromium host-resolver 把 localhost
    # 指向不可达地址，仍然验证「产物不依赖 devUrl」。CI 不传，保持「1420 必须空闲」。
    [switch]$AllowBusyDevPort,

    [switch]$SelfTest
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$ErrorMarkers = @(
    "ERR_CONNECTION_REFUSED",
    "ERR_CONNECTION_RESET",
    "ERR_NAME_NOT_RESOLVED",
    "ERR_CONNECTION_TIMED_OUT",
    "无法访问此页面",
    "拒绝连接",
    "This site can't be reached",
    "localhost:1420",
    "127.0.0.1:1420"
)

$identifier = "com.buddyx.app"

function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    $dir = Split-Path $Path -Parent
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Test-PageContent {
    param(
        [string[]]$Names = @(),
        [string[]]$Expected = @(),
        [int]$MinNamed = 10
    )

    $joined = ($Names -join "`n")
    $errorHits = @($ErrorMarkers | Where-Object { $joined.IndexOf($_, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })
    if ($errorHits.Count -gt 0) {
        return [pscustomobject]@{
            verdict    = "fail"
            reason     = "检测到 Chromium 错误页标记：$($errorHits -join ', ')"
            errorHits  = $errorHits
            expectedHits = @()
        }
    }

    $expectedHits = @($Expected | Where-Object { $_.Trim().Length -gt 0 -and $joined.IndexOf($_, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })
    if ($expectedHits.Count -eq 0) {
        return [pscustomobject]@{
            verdict      = "fail"
            reason       = "窗口里没有出现预期 UI 标记（空白页或页面没加载）"
            errorHits    = @()
            expectedHits = @()
        }
    }

    if ($Names.Count -lt $MinNamed) {
        return [pscustomobject]@{
            verdict      = "fail"
            reason       = "命中了 UI 标记，但可读元素只有 $($Names.Count) 个（下限 $MinNamed），页面不像完整渲染"
            errorHits    = @()
            expectedHits = $expectedHits
        }
    }

    return [pscustomobject]@{
        verdict      = "pass"
        reason       = "命中 UI 标记：$($expectedHits -join ', ')"
        errorHits    = @()
        expectedHits = $expectedHits
    }
}

function Invoke-ClassifierSelfTest {
    $realUi = @(
        "BuddyX", "BuddyX - Web 应用", "标签页", "A", "关闭 A（Ctrl+W）", "新建标签（Ctrl+T）",
        "前进（Alt+→）", "文件列表", "目录内容", "地址栏", "本地磁盘 (D:)", "typical-1000",
        "筛选当前文件夹", "新建文件夹", "刷新"
    )
    $errorUi = @(
        "BuddyX", "localhost", "无法访问此页面", "localhost 拒绝连接", "ERR_CONNECTION_REFUSED",
        "请检查网络连接", "刷新"
    )
    $blank = @()

    $failures = New-Object System.Collections.Generic.List[string]

    $pass = Test-PageContent -Names $realUi -Expected @("目录内容", "typical-1000")
    if ($pass.verdict -ne "pass") { $failures.Add("真实 UI 样本应通过，实际：$($pass.reason)") }

    $errorResult = Test-PageContent -Names $errorUi -Expected @("目录内容", "typical-1000")
    if ($errorResult.verdict -ne "fail" -or $errorResult.reason -notmatch "ERR_CONNECTION_REFUSED") {
        $failures.Add("错误页样本应判红并指出错误标记，实际：$($errorResult.verdict) / $($errorResult.reason)")
    }

    $blankResult = Test-PageContent -Names $blank -Expected @("目录内容")
    if ($blankResult.verdict -ne "fail" -or $blankResult.reason -notmatch "没有出现") {
        $failures.Add("空白页样本应判红，实际：$($blankResult.verdict) / $($blankResult.reason)")
    }

    $thinResult = Test-PageContent -Names @("目录内容", "BuddyX") -Expected @("目录内容") -MinNamed 10
    if ($thinResult.verdict -ne "fail" -or $thinResult.reason -notmatch "元素只有") {
        $failures.Add("元素过少样本应判红，实际：$($thinResult.verdict) / $($thinResult.reason)")
    }

    if ($failures.Count -gt 0) {
        foreach ($failure in $failures) { Write-Output "FAIL: $failure" }
        exit 1
    }
    Write-Output "PASS: 页面判定自测（真实 UI / 错误页 / 空白 / 元素过少）"
    exit 0
}

function Get-UiaNames {
    param($Root)

    $names = New-Object System.Collections.Generic.List[string]
    $all = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($element in $all) {
        try { $name = $element.Current.Name } catch { continue }
        if ($name -and $name.Trim().Length -gt 0) { $names.Add($name.Trim()) }
    }
    return @($names)
}

function Stop-BuddyXSession {
    param([string]$ProcessName)

    Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 250
    }

    $orphans = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$identifier*" })
    foreach ($orphan in $orphans) {
        Stop-Process -Id $orphan.ProcessId -Force -ErrorAction SilentlyContinue
    }

    for ($i = 0; $i -lt 8; $i++) {
        $left = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine -like "*$identifier*" })
        if ($left.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
    }
}

function Capture-Window {
    param([IntPtr]$Handle, [string]$Path)

    Add-Type -AssemblyName System.Drawing
    if (-not ("BuddyX.Release.CaptureNative" -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace BuddyX.Release {
    public static class CaptureNative {
        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    }
}
'@ -ErrorAction Stop
    }

    $rect = New-Object BuddyX.Release.CaptureNative+RECT
    if (-not [BuddyX.Release.CaptureNative]::GetWindowRect($Handle, [ref]$rect)) {
        throw "GetWindowRect 失败"
    }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -le 0 -or $height -le 0) { throw "窗口尺寸无效：${width}x${height}" }

    $bitmap = New-Object System.Drawing.Bitmap -ArgumentList $width, $height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $hdc = $graphics.GetHdc()
    try {
        $ok = [BuddyX.Release.CaptureNative]::PrintWindow($Handle, $hdc, 2)
    }
    finally {
        $graphics.ReleaseHdc($hdc)
        $graphics.Dispose()
    }
    try {
        if (-not $ok) { throw "PrintWindow 返回 false" }
        $dir = Split-Path $Path -Parent
        if ($dir -and -not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    }
    finally {
        $bitmap.Dispose()
    }
}

if ($SelfTest) {
    Invoke-ClassifierSelfTest
}

if (-not $ExePath) {
    Write-Output "ERROR: 缺少 -ExePath"
    exit 2
}

if ($env:OS -ne "Windows_NT") {
    Write-Output "ERROR: 发布二进制自检只能在 Windows 上运行"
    exit 2
}

if (-not (Test-Path -LiteralPath $ExePath)) {
    Write-Output "ERROR: 找不到发布二进制：$ExePath"
    exit 1
}
$ExePath = (Resolve-Path -LiteralPath $ExePath).Path
$exeName = [System.IO.Path]::GetFileNameWithoutExtension($ExePath)

# 锁屏下 WebView2 不完成页面加载，任何「白屏/错误页」结论都无效（与 ADR-0006 同口径）。
if (@(Get-Process -Name LogonUI -ErrorAction SilentlyContinue).Count -gt 0) {
    Write-Output "ERROR: 当前会话锁屏（LogonUI 在运行），发布自检无效；请解锁到前台会话后重跑。"
    exit 2
}

# 关键前置：1420 必须没有服务。有 vite 时 devUrl 形态的坏产物会「看起来正常」，
# 这条自检就失去意义；宁可判测量失败，也不给假绿。
$listeners = @(Get-NetTCPConnection -LocalPort 1420 -State Listen -ErrorAction SilentlyContinue)
if ($listeners.Count -gt 0 -and -not $AllowBusyDevPort) {
    $owners = @($listeners | ForEach-Object { $_.OwningProcess } | Sort-Object -Unique) -join ","
    Write-Output "ERROR: 1420 端口已被占用（LISTEN pid=$owners），不是干净环境；先停掉 vite/dev server 再跑发布自检。"
    exit 2
}
if ($listeners.Count -gt 0) {
    Write-Output "WARN: 1420 被占用，使用 host-resolver 隔离做本地诊断（仅 -AllowBusyDevPort；CI 不允许）。"
}

if (-not $FixturePath) {
    $base = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } elseif ($env:TEMP) { $env:TEMP } else { $env:LOCALAPPDATA }
    $FixturePath = Join-Path $base "buddyx-release-selfcheck\typical-1000"
}
if (-not (Test-Path -LiteralPath $FixturePath)) {
    $newFixture = Join-Path (Split-Path $PSScriptRoot -Parent) "perf/new-fixture.ps1"
    if (-not (Test-Path -LiteralPath $newFixture)) {
        Write-Output "ERROR: 找不到夹具生成脚本：$newFixture"
        exit 3
    }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $newFixture -Profile typical -Path $FixturePath -Images 4 -Executables 1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Output "ERROR: 典型夹具生成失败（exit $LASTEXITCODE）"
        exit 3
    }
}
$entryCount = @(Get-ChildItem -LiteralPath $FixturePath -Force -ErrorAction SilentlyContinue).Count
if ($entryCount -lt 100) {
    Write-Output "ERROR: 夹具只有 $entryCount 项（下限 100），自检无意义：$FixturePath"
    exit 3
}
$FixturePath = (Resolve-Path -LiteralPath $FixturePath).Path
$fixtureName = Split-Path $FixturePath -Leaf

$expected = @($ExpectedMarkers)
if ($fixtureName) { $expected += $fixtureName }

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Stop-BuddyXSession -ProcessName $exeName

$startedAt = (Get-Date).ToUniversalTime()
$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
$proc = $null
$windowHandle = [IntPtr]::Zero
$screenshotError = $null
$lastNames = @()
$verdict = $null

$previousBrowserArgs = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
# 即使有 dev server 在跑，也让 devUrl 形态的产物连不上 localhost；内嵌资源走
# tauri.localhost / 自定义 scheme，不受这条 host 规则影响（本机已用好坏产物各验证一次）。
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--host-resolver-rules=MAP localhost 127.0.0.2"

try {
    $launchArgs = @("--open", ('"{0}"' -f $FixturePath))
    $proc = Start-Process -FilePath $ExePath -ArgumentList $launchArgs -PassThru

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 250
        try { $proc.Refresh() } catch { }
        if ($proc.HasExited) {
            Write-Output "ERROR: 发布二进制启动后退出（exit $($proc.ExitCode)），无法渲染"
            exit 1
        }
        if ($proc.MainWindowHandle -ne 0) {
            $windowHandle = [IntPtr]$proc.MainWindowHandle
            break
        }
    }

    if ($windowHandle -eq [IntPtr]::Zero) {
        Write-Output "ERROR: 应用启动后 $TimeoutSeconds 秒内没有主窗口，无法判定页面"
        exit 2
    }

    $root = [System.Windows.Automation.AutomationElement]::FromHandle($windowHandle)
    $contentDeadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $contentDeadline) {
        try {
            $lastNames = @(Get-UiaNames -Root $root)
        }
        catch {
            Start-Sleep -Milliseconds 500
            continue
        }
        $verdict = Test-PageContent -Names $lastNames -Expected $expected
        if ($verdict.verdict -eq "pass") { break }
        if ($verdict.errorHits.Count -gt 0) { break }
        Start-Sleep -Milliseconds 500
    }

    if (-not $verdict) {
        Write-Output "ERROR: 窗口存在但读不到 UI 内容，无法判定"
        exit 2
    }

    try {
        Capture-Window -Handle $windowHandle -Path $ScreenshotPath
    }
    catch {
        $screenshotError = $_.Exception.Message
    }

    $durationMs = [int]$stopwatch.ElapsedMilliseconds
    $report = [ordered]@{
        schema         = "buddyx-release-selfcheck/1"
        verdict        = $verdict.verdict
        reason         = $verdict.reason
        exe            = $ExePath
        sha256         = (Get-FileHash -LiteralPath $ExePath -Algorithm SHA256).Hash.ToLowerInvariant()
        startedAt      = $startedAt.ToString("yyyy-MM-ddTHH:mm:ssZ")
        durationMs     = $durationMs
        fixture        = $FixturePath
        fixtureEntries = $entryCount
        windowHandle   = [int64]$windowHandle.ToInt64()
        windowTitle    = $proc.MainWindowTitle
        namedElements  = $lastNames.Count
        expectedHits   = @($verdict.expectedHits)
        errorHits      = @($verdict.errorHits)
        sample         = @($lastNames | Select-Object -First 40)
        screenshot     = if ($screenshotError) { $null } else { (Resolve-Path -LiteralPath $ScreenshotPath).Path }
        screenshotError = $screenshotError
    }
    Write-Utf8NoBom -Path $ResultJsonPath -Text (($report | ConvertTo-Json -Depth 6) + "`n")

    if ($verdict.verdict -ne "pass") {
        Write-Output "ERROR: $($verdict.reason)"
        Write-Output ("页面样本：{0}" -f (($lastNames | Select-Object -First 12) -join " | "))
        exit 1
    }

    Write-Output ("PASS: 发布二进制渲染正常（窗口 {0}，UI 元素 {1}，{2}ms）" -f $proc.MainWindowTitle, $lastNames.Count, $durationMs)
    Write-Output ("截图：{0}" -f $ScreenshotPath)
    exit 0
}
finally {
    $stopwatch.Stop()
    if ($proc -and -not $proc.HasExited) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
    Stop-BuddyXSession -ProcessName $exeName
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $previousBrowserArgs
}
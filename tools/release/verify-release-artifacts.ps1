#Requires -Version 5.1
<#
.SYNOPSIS
    票 #199：发布产物硬校验——版本、缺 .sig、空文件、minisign 验签、二进制渲染自检。

.DESCRIPTION
    在 Windows runner 上对 `pnpm tauri build` 的产物做发布前 gate。任一项不满足即 exit 1，
    发布工作流不会创建 / 翻转 feed：

      1. tag（vX.Y.Z）与 package.json / src-tauri/Cargo.toml / tauri.conf.json 三处版本一致；
      2. NSIS `-setup.exe` 存在且不是空文件，文件名里的版本与 tag 一致；
      3. `.sig` 存在且非空，能被 tauri.conf.json 里的 updater 公钥验过；
      4. 发布二进制在没有 vite（1420 端口空闲）的环境里能渲染出真实界面，不是错误页；
      5. 产出 SHA256SUMS.txt 与 release-artifacts.json，供 Release 资产与事后比对。

    退出码：0 通过 / 1 校验失败 / 2 自检无法给出结论（锁屏、端口被占、窗口超时）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File tools/release/verify-release-artifacts.ps1 `
      -Tag v0.1.1 `
      -SetupPath src-tauri/target/release/bundle/nsis/BuddyX_0.1.1_x64-setup.exe `
      -SignaturePath src-tauri/target/release/bundle/nsis/BuddyX_0.1.1_x64-setup.exe.sig `
      -ExePath src-tauri/target/release/buddyx.exe
#>
[CmdletBinding()]
param(
    [string]$Tag,

    [string]$SetupPath,

    [string]$SignaturePath,

    [string]$ExePath,

    [string]$RepoRoot = "",

    [string]$ResultJsonPath = "release-artifacts.json",

    [string]$SumsPath = "SHA256SUMS.txt",

    [string]$CommitSha = "",

    [string]$RunUrl = "",

    # 测试用：覆盖 conf 里的公钥（仍要求是「公钥文件内容的 base64」）
    [string]$PublicKeyBase64 = "",

    [int]$MinSetupBytes = 1048576,

    [switch]$SkipBinarySelfCheck,

    [switch]$SelfTest
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (-not $RepoRoot) {
    $RepoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
}

$signatureVerifier = Join-Path $PSScriptRoot "verify-updater-signature.mjs"
$binaryVerifier = Join-Path $PSScriptRoot "verify-release-binary.ps1"

function Exit-Gate {
    param([int]$Code, [string]$Message)
    Write-Output "ERROR: $Message"
    exit $Code
}

function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Read-RepoVersions {
    param([string]$Root)

    $packagePath = Join-Path $Root "package.json"
    $tauriPath = Join-Path $Root "src-tauri/tauri.conf.json"
    $cargoPath = Join-Path $Root "src-tauri/Cargo.toml"
    foreach ($path in @($packagePath, $tauriPath, $cargoPath)) {
        if (-not (Test-Path -LiteralPath $path)) { Exit-Gate -Code 1 -Message "找不到版本文件：$path" }
    }

    $package = Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json
    $tauri = Get-Content -LiteralPath $tauriPath -Raw | ConvertFrom-Json

    $cargoVersion = $null
    $inPackage = $false
    foreach ($line in (Get-Content -LiteralPath $cargoPath)) {
        if ($line -match '^\s*\[([^\]]+)\]\s*$') {
            $inPackage = ($Matches[1].Trim() -eq "package")
            continue
        }
        if ($inPackage -and $line -match '^\s*version\s*=\s*"([^"]+)"\s*$') {
            $cargoVersion = $Matches[1]
            break
        }
    }
    if (-not $cargoVersion) { Exit-Gate -Code 1 -Message "Cargo.toml 的 [package] 段找不到 version" }

    return [ordered]@{
        package = [string]$package.version
        cargo   = [string]$cargoVersion
        tauri   = [string]$tauri.version
    }
}

function Assert-VersionsConsistent {
    param([string]$RequestedTag, [string]$Root)

    if ($RequestedTag -notmatch '^v(\d+\.\d+\.\d+)$') {
        Exit-Gate -Code 1 -Message "tag 只接受稳定格式 vX.Y.Z：$RequestedTag"
    }
    $tagVersion = $Matches[1]

    $versions = Read-RepoVersions -Root $Root
    $unique = @($versions.Values | Sort-Object -Unique)
    if ($unique.Count -ne 1) {
        $detail = ($versions.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join " / "
        Exit-Gate -Code 1 -Message "三处版本号不一致：$detail"
    }
    $repoVersion = [string]$unique[0]
    if ($repoVersion -notmatch '^\d+\.\d+\.\d+$') {
        Exit-Gate -Code 1 -Message "仓库版本不是稳定版 X.Y.Z：$repoVersion"
    }
    if ($repoVersion -ne $tagVersion) {
        Exit-Gate -Code 1 -Message "tag $RequestedTag 与仓库版本 $repoVersion 不一致"
    }
    return $tagVersion
}

function Assert-SetupArtifact {
    param([string]$Path, [string]$ExpectedVersion, [int]$MinBytes)

    if (-not (Test-Path -LiteralPath $Path)) {
        Exit-Gate -Code 1 -Message "找不到 NSIS 安装包：$Path"
    }
    $item = Get-Item -LiteralPath $Path
    if ($item.PSIsContainer) { Exit-Gate -Code 1 -Message "安装包路径是目录：$Path" }
    if ($item.Length -eq 0) { Exit-Gate -Code 1 -Message "安装包是空文件：$Path" }
    if ($item.Length -lt $MinBytes) {
        Exit-Gate -Code 1 -Message ("安装包体积异常（{0} bytes < 下限 {1} bytes）：{2}" -f $item.Length, $MinBytes, $Path)
    }

    if ($item.Name -notmatch '^.+_(\d+\.\d+\.\d+)_x64-setup\.exe$') {
        Exit-Gate -Code 1 -Message "安装包文件名不符合 Tauri NSIS 约定（*_X.Y.Z_x64-setup.exe）：$($item.Name)"
    }
    $fileVersion = $Matches[1]
    if ($fileVersion -ne $ExpectedVersion) {
        Exit-Gate -Code 1 -Message "安装包文件名版本 $fileVersion 与 tag 版本 $ExpectedVersion 不一致"
    }
    return $item
}

function Assert-SignatureArtifact {
    param([string]$SetupFullPath, [string]$SigPath, [string]$Root, [string]$OverridePublicKey)

    if (-not (Test-Path -LiteralPath $SigPath)) {
        Exit-Gate -Code 1 -Message "缺少 .sig 签名文件：$SigPath"
    }
    $sigItem = Get-Item -LiteralPath $SigPath
    if ($sigItem.PSIsContainer) { Exit-Gate -Code 1 -Message ".sig 路径是目录：$SigPath" }
    if ($sigItem.Length -eq 0) { Exit-Gate -Code 1 -Message ".sig 是空文件：$SigPath" }

    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) { Exit-Gate -Code 2 -Message "找不到 node，无法执行 minisign 验签" }
    if (-not (Test-Path -LiteralPath $signatureVerifier)) {
        Exit-Gate -Code 2 -Message "找不到验签脚本：$signatureVerifier"
    }

    $nodeArgs = @(
        $signatureVerifier,
        "--artifact", $SetupFullPath,
        "--signature", $SigPath,
        "--json"
    )
    if ($OverridePublicKey) {
        $nodeArgs += @("--pubkey-base64", $OverridePublicKey)
    }
    else {
        $nodeArgs += @("--config", (Join-Path $Root "src-tauri/tauri.conf.json"))
    }

    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = & $node.Source @nodeArgs 2>&1
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousErrorAction
    }
    $text = ($output | Out-String).Trim()
    if ($code -ne 0) {
        Exit-Gate -Code 1 -Message "updater 验签失败：$text"
    }
    try {
        $info = $text | ConvertFrom-Json
    }
    catch {
        Exit-Gate -Code 2 -Message "验签脚本输出不是 JSON：$text"
    }
    if (-not $info.ok) { Exit-Gate -Code 1 -Message "updater 验签未通过：$text" }
    return [ordered]@{
        path           = $sigItem.FullName
        bytes          = $sigItem.Length
        sha256         = Get-Sha256 -Path $sigItem.FullName
        keyId          = [string]$info.keyId
        verifiedWith   = [string]$info.verifiedWith
        trustedComment = [string]$info.trustedComment
    }
}

function Assert-BinarySelfCheck {
    param([string]$Exe, [string]$ResultPath, [string]$ScreenshotPath)

    if (-not $Exe) { Exit-Gate -Code 1 -Message "缺少 -ExePath，无法做发布二进制渲染自检" }
    if (-not (Test-Path -LiteralPath $Exe)) { Exit-Gate -Code 1 -Message "找不到发布二进制：$Exe" }
    if (-not (Test-Path -LiteralPath $binaryVerifier)) {
        Exit-Gate -Code 2 -Message "找不到自检脚本：$binaryVerifier"
    }

    # 自检依赖 UIAutomationClient（Windows PowerShell 5.1），显式用 powershell.exe 起子进程，
    # 避免工作流跑在 pwsh 7 时 Add-Type 找不到桌面程序集。
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $binaryVerifier `
            -ExePath $Exe -ResultJsonPath $ResultPath -ScreenshotPath $ScreenshotPath 2>&1
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousErrorAction
    }
    $text = ($output | Out-String).Trim()
    if ($code -ne 0) {
        $detail = if (Test-Path -LiteralPath $ResultPath) { Get-Content -LiteralPath $ResultPath -Raw } else { $text }
        Exit-Gate -Code $code -Message "发布二进制渲染自检失败（exit $code）：$detail"
    }
    return (Get-Content -LiteralPath $ResultPath -Raw | ConvertFrom-Json)
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    $dir = Split-Path $Path -Parent
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Invoke-Gate {
    $version = Assert-VersionsConsistent -RequestedTag $Tag -Root $RepoRoot
    $setup = Assert-SetupArtifact -Path $SetupPath -ExpectedVersion $version -MinBytes $MinSetupBytes
    $signature = Assert-SignatureArtifact -SetupFullPath $setup.FullName -SigPath $SignaturePath -Root $RepoRoot -OverridePublicKey $PublicKeyBase64

    $selfCheck = $null
    $exeInfo = $null
    if (-not $SkipBinarySelfCheck) {
        $selfCheckJson = [System.IO.Path]::ChangeExtension($ResultJsonPath, ".selfcheck.json")
        $screenshot = [System.IO.Path]::ChangeExtension($ResultJsonPath, ".selfcheck.png")
        $selfCheck = Assert-BinarySelfCheck -Exe $ExePath -ResultPath $selfCheckJson -ScreenshotPath $screenshot
        $exeItem = Get-Item -LiteralPath $ExePath
        $exeInfo = [ordered]@{
            path   = $exeItem.FullName
            bytes  = $exeItem.Length
            sha256 = Get-Sha256 -Path $exeItem.FullName
        }
    }

    $sumLines = New-Object System.Collections.Generic.List[string]
    $sumLines.Add(("{0}  {1}" -f (Get-Sha256 -Path $setup.FullName), $setup.Name))
    $sumLines.Add(("{0}  {1}" -f $signature.sha256, (Split-Path $SignaturePath -Leaf)))
    # 独立 exe 不是 Release 资产（用户装的是 NSIS 包），只把它的哈希留在 release-artifacts.json。
    Write-Utf8NoBom -Path $SumsPath -Text (($sumLines -join "`n") + "`n")

    $result = [ordered]@{
        schema     = "buddyx-release-artifacts/1"
        verdict    = "pass"
        tag        = $Tag
        version    = $version
        checkedAt  = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
        commitSha  = $CommitSha
        runUrl     = $RunUrl
        setup      = [ordered]@{
            path   = $setup.FullName
            name   = $setup.Name
            bytes  = $setup.Length
            sha256 = Get-Sha256 -Path $setup.FullName
        }
        signature  = $signature
        exe        = $exeInfo
        selfCheck  = $selfCheck
        sums       = (Resolve-Path -LiteralPath $SumsPath).Path
    }
    Write-Utf8NoBom -Path $ResultJsonPath -Text (($result | ConvertTo-Json -Depth 8) + "`n")

    Write-Output ("PASS: {0} {1} bytes; sha256={2}" -f $setup.Name, $setup.Length, $result.setup.sha256)
    Write-Output ("PASS: .sig keyId={0}（{1}）" -f $signature.keyId, $signature.verifiedWith)
    if ($selfCheck) {
        Write-Output ("PASS: 发布二进制渲染自检通过（窗口 {0}，UI 元素 {1}）" -f $selfCheck.windowTitle, $selfCheck.namedElements)
    }
    Write-Output ("结果：{0}" -f (Resolve-Path -LiteralPath $ResultJsonPath).Path)
    exit 0
}

function New-FakeSetup {
    param([string]$Directory, [string]$Name, [int]$Bytes)
    $path = Join-Path $Directory $Name
    if ($Bytes -eq 0) {
        [System.IO.File]::WriteAllBytes($path, @())
    }
    else {
        $buffer = [byte[]]::new($Bytes)
        (New-Object System.Random 199).NextBytes($buffer)
        [System.IO.File]::WriteAllBytes($path, $buffer)
    }
    return $path
}

function Invoke-SelfTest {
    # 原生命令的 stderr 在 Stop 模式下会变成 terminating error，测试断言反而拿不到退出码。
    $ErrorActionPreference = "Continue"
    $temp = Join-Path $env:TEMP ("buddyx-release-gate-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $temp -Force | Out-Null
    $failures = New-Object System.Collections.Generic.List[string]

    function Assert-Red {
        param([string]$Name, [string]$ExpectedPattern, [scriptblock]$Action)
        try {
            $output = & $Action 2>&1 | Out-String
            $code = $LASTEXITCODE
            if ($code -eq 0) {
                $failures.Add("${Name}: 期望非零退出，实际 0；输出：$output")
            }
            elseif ($output -notmatch $ExpectedPattern) {
                $failures.Add("${Name}: 输出未命中 /$ExpectedPattern/；实际：$output")
            }
            else {
                Write-Output "PASS: $Name"
            }
        }
        catch {
            $failures.Add("${Name}: 抛异常 $_")
        }
    }

    try {
        $good = New-FakeSetup -Directory $temp -Name "BuddyX_0.1.1_x64-setup.exe" -Bytes 2097152
        $missingSig = Join-Path $temp "missing.sig"

        Assert-Red -Name "缺 .sig" -ExpectedPattern "缺少 \.sig" -Action {
            & $PSCommandPath -Tag v0.1.1 -SetupPath $good -SignaturePath $missingSig -SkipBinarySelfCheck -ResultJsonPath (Join-Path $temp "missing.json") -SumsPath (Join-Path $temp "missing.sums")
        }

        $emptyDir = Join-Path $temp "empty"
        New-Item -ItemType Directory -Path $emptyDir -Force | Out-Null
        $empty = New-FakeSetup -Directory $emptyDir -Name "BuddyX_0.1.1_x64-setup.exe" -Bytes 0
        $dummySig = Join-Path $temp "dummy.sig"
        Set-Content -LiteralPath $dummySig -Value "dummy" -Encoding Ascii
        Assert-Red -Name "空安装包" -ExpectedPattern "空文件" -Action {
            & $PSCommandPath -Tag v0.1.1 -SetupPath $empty -SignaturePath $dummySig -SkipBinarySelfCheck -ResultJsonPath (Join-Path $temp "empty.json") -SumsPath (Join-Path $temp "empty.sums")
        }

        $wrongVersion = New-FakeSetup -Directory $temp -Name "BuddyX_9.9.9_x64-setup.exe" -Bytes 2097152
        Assert-Red -Name "版本不符" -ExpectedPattern "版本 9\.9\.9" -Action {
            & $PSCommandPath -Tag v0.1.1 -SetupPath $wrongVersion -SignaturePath $dummySig -SkipBinarySelfCheck -ResultJsonPath (Join-Path $temp "version.json") -SumsPath (Join-Path $temp "version.sums")
        }

        # 生成一次性测试密钥，签一份 2MB 假安装包；既测通过路径，也测 keyId 不符。
        $keyPath = Join-Path $temp "test.key"
        & pnpm tauri signer generate --ci --password= -w $keyPath -f | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "测试密钥生成失败（pnpm tauri signer generate exit $LASTEXITCODE）" }
        & pnpm tauri signer sign -f $keyPath --password= $good | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "测试签名失败（pnpm tauri signer sign exit $LASTEXITCODE）" }
        $goodSig = "$good.sig"
        $testPub = (Get-Content -LiteralPath "$keyPath.pub" -Raw).Trim()

        $passJson = Join-Path $temp "pass.json"
        $passSums = Join-Path $temp "pass.sums"
        $passOutput = & $PSCommandPath -Tag v0.1.1 -SetupPath $good -SignaturePath $goodSig -SkipBinarySelfCheck -PublicKeyBase64 $testPub -ResultJsonPath $passJson -SumsPath $passSums 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) {
            $failures.Add("通过路径: 期望 0，实际 $LASTEXITCODE；输出：$passOutput")
        }
        elseif (-not (Test-Path -LiteralPath $passJson)) {
            $failures.Add("通过路径: 没有写 release-artifacts.json")
        }
        else {
            $parsed = Get-Content -LiteralPath $passJson -Raw | ConvertFrom-Json
            if ($parsed.verdict -ne "pass" -or $parsed.signature.keyId.Length -ne 16) {
                $failures.Add("通过路径: 结果 JSON 不完整：$($parsed | ConvertTo-Json -Depth 5)")
            }
            else {
                Write-Output "PASS: 通过路径（含验签 + SHA256SUMS）"
            }
        }

        Assert-Red -Name "keyId 不符" -ExpectedPattern "keyId" -Action {
            & $PSCommandPath -Tag v0.1.1 -SetupPath $good -SignaturePath $goodSig -SkipBinarySelfCheck -ResultJsonPath (Join-Path $temp "wrong-key.json") -SumsPath (Join-Path $temp "wrong-key.sums")
        }
    }
    finally {
        Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
    }

    if ($failures.Count -gt 0) {
        foreach ($failure in $failures) { Write-Output "FAIL: $failure" }
        exit 1
    }
    Write-Output "发布产物 gate 自测全部通过。"
    exit 0
}

if ($SelfTest) {
    Invoke-SelfTest
}

if (-not $Tag) { Exit-Gate -Code 1 -Message "缺少 -Tag" }
if (-not $SetupPath) { Exit-Gate -Code 1 -Message "缺少 -SetupPath" }
if (-not $SignaturePath) { Exit-Gate -Code 1 -Message "缺少 -SignaturePath" }
if (-not $ResultJsonPath) { Exit-Gate -Code 1 -Message "缺少 -ResultJsonPath" }
if (-not $SumsPath) { Exit-Gate -Code 1 -Message "缺少 -SumsPath" }

Invoke-Gate
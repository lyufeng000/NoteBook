<#
.SYNOPSIS
    Local signed Windows build and manual GitHub Release script for NoteBook.

.DESCRIPTION
    Replaces GitHub Actions CI/Release with fast local MSVC + sccache signed builds while
    keeping Tauri v2 in-app auto-update (latest.json + Ed25519 signature) fully operational.

.PARAMETER Version
    Optional SemVer version (e.g. 0.1.2 or v0.1.2). When specified, syncs version across
    Cargo.toml, desktop/src-tauri/Cargo.toml, desktop/package.json,
    desktop/src-tauri/tauri.conf.json, desktop/src/lib/ipc.ts, desktop/src/App.tsx,
    and refreshes Cargo.lock. When omitted, uses the version in tauri.conf.json.

.PARAMETER BuildOnly
    Build signed NSIS installer, standalone nb CLI, SKILL.md, and latest.json into
    target/release/release-bundle/v<version>/ without tagging, pushing, or publishing.

.PARAMETER Publish
    After building and verifying all 5 release assets, create/push git tag v<version>
    and create/update the GitHub Release via gh CLI.

.PARAMETER Notes
    Optional release notes text embedded in latest.json and GitHub Release body.

.PARAMETER Prerelease
    Mark the GitHub Release as a prerelease (also enabled automatically for SemVer with '-').

.PARAMETER SkipTests
    Skip pnpm typecheck and cargo test --workspace for faster local packaging.

.PARAMETER SigningKeyPath
    Optional path to Tauri Ed25519 private key file. Defaults to $env:TAURI_SIGNING_PRIVATE_KEY
    if set, otherwise Join-Path $env:USERPROFILE '.tauri\notebook.key'. Never printed to logs.

.PARAMETER Repo
    Target GitHub repository slug (default: lyufeng000/NoteBook).

.PARAMETER AllowDirty
    Allow -Publish even when git working tree has uncommitted changes.
#>
[CmdletBinding()]
param(
    [string]$Version,
    [switch]$BuildOnly,
    [switch]$Publish,
    [string]$Notes,
    [switch]$Prerelease,
    [switch]$SkipTests,
    [string]$SigningKeyPath,
    [string]$Repo = 'lyufeng000/NoteBook',
    [switch]$AllowDirty
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($BuildOnly -and $Publish) {
    throw 'Parameters -BuildOnly and -Publish are mutually exclusive.'
}
if ($Publish -and -not [string]::IsNullOrWhiteSpace($Version)) {
    throw "Parameters -Version and -Publish cannot be combined because -Version modifies tracked manifests without committing them. Run with -Version '$Version' -BuildOnly first, commit and push the version bump to main, then run -Publish."
}

$totalTimer = [System.Diagnostics.Stopwatch]::StartNew()
$repoRoot = Split-Path -Parent $PSScriptRoot
$desktopDir = Join-Path $repoRoot 'desktop'
$tauriConfPath = Join-Path $repoRoot 'desktop\src-tauri\tauri.conf.json'
$rootCargoPath = Join-Path $repoRoot 'Cargo.toml'
$tauriCargoPath = Join-Path $repoRoot 'desktop\src-tauri\Cargo.toml'
$pkgJsonPath = Join-Path $repoRoot 'desktop\package.json'
$ipcTsPath = Join-Path $repoRoot 'desktop\src\lib\ipc.ts'
$appTsxPath = Join-Path $repoRoot 'desktop\src\App.tsx'
$skillSrcPath = Join-Path $repoRoot 'skills\notebook\SKILL.md'

function Write-Step {
    param([string]$Message)
    $elapsed = $totalTimer.Elapsed.ToString('mm\:ss')
    Write-Host "[$elapsed] ==> $Message" -ForegroundColor Cyan
}

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Read-Utf8Text {
    param([Parameter(Mandatory = $true)][string]$Path)
    return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Replace-RegexRequired {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Pattern,
        [Parameter(Mandatory = $true)][string]$Replacement,
        [int]$Count = 0
    )
    $content = Read-Utf8Text -Path $Path
    $regex = New-Object System.Text.RegularExpressions.Regex($Pattern)
    if (-not $regex.IsMatch($content)) {
        throw "Version pattern did not match in ${Path}: $Pattern"
    }
    $updated = if ($Count -gt 0) {
        $regex.Replace($content, $Replacement, $Count)
    } else {
        $regex.Replace($content, $Replacement)
    }
    Write-Utf8NoBom -Path $Path -Content $updated
}

function Resolve-Tool {
    param([Parameter(Mandatory = $true)][string[]]$Candidates)
    foreach ($name in $Candidates) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmd) {
            return $cmd.Source
        }
    }
    return $null
}

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$Executable,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory = $repoRoot
    )
    Push-Location $WorkingDirectory
    try {
        & $Executable @Arguments
        if ($LASTEXITCODE -ne 0) {
            throw "Command failed with exit code ${LASTEXITCODE}: $Executable $($Arguments -join ' ')"
        }
    } finally {
        Pop-Location
    }
}

function Test-NativeCommand {
    param(
        [Parameter(Mandatory = $true)][string]$Executable,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory = $repoRoot
    )
    $prevEap = $ErrorActionPreference
    Push-Location $WorkingDirectory
    try {
        $ErrorActionPreference = 'Continue'
        & $Executable @Arguments 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } finally {
        $ErrorActionPreference = $prevEap
        Pop-Location
    }
}

function Stop-RunningNoteBookProcesses {
    $repoPrefix = $repoRoot.TrimEnd('\', '/') + '\'
    $targets = @('notebook-desktop')
    $stoppedAny = $false
    foreach ($procName in $targets) {
        $procs = @(Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object {
            $exePath = try { $_.Path } catch { $null }
            $exePath -and $exePath.StartsWith($repoPrefix, [System.StringComparison]::OrdinalIgnoreCase)
        })
        if ($procs.Count -gt 0) {
            Write-Step "Stopping $($procs.Count) workspace '$procName' process(es) to avoid file locks"
            foreach ($p in $procs) {
                Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
            }
            $stoppedAny = $true
        }
    }
    if ($stoppedAny) {
        Start-Sleep -Milliseconds 600
    }
}

function Find-VcVars64 {
    $roots = @()
    if (${env:ProgramFiles(x86)}) { $roots += ${env:ProgramFiles(x86)} }
    if ($env:ProgramFiles) { $roots += $env:ProgramFiles }

    foreach ($root in $roots) {
        $vswhere = Join-Path $root 'Microsoft Visual Studio\Installer\vswhere.exe'
        if (Test-Path $vswhere) {
            $withVc = & $vswhere -products * -all -latest -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
            if ($withVc) {
                $candidate = Join-Path $withVc.Trim() 'VC\Auxiliary\Build\vcvars64.bat'
                if (Test-Path $candidate) { return $candidate }
            }
            $anyVs = & $vswhere -products * -all -latest -property installationPath 2>$null
            if ($anyVs) {
                $candidate = Join-Path $anyVs.Trim() 'VC\Auxiliary\Build\vcvars64.bat'
                if (Test-Path $candidate) { return $candidate }
            }
        }
    }

    foreach ($root in $roots) {
        $glob = Join-Path $root 'Microsoft Visual Studio\*\*\VC\Auxiliary\Build\vcvars64.bat'
        $found = @(Get-Item -Path $glob -ErrorAction SilentlyContinue | Sort-Object FullName -Descending)
        if ($found.Count -gt 0) {
            return $found[0].FullName
        }
    }
    return $null
}

function Import-MsvcEnvironment {
    $hasCl = $null -ne (Get-Command 'cl.exe' -ErrorAction SilentlyContinue)
    $hasLib = -not [string]::IsNullOrWhiteSpace($env:LIB)
    $isX64 = ($env:VSCMD_ARG_TGT_ARCH -eq 'x64')
    if ($hasCl -and $hasLib -and $isX64) {
        Write-Step 'MSVC x64 environment already active'
        return
    }

    $vcvars = Find-VcVars64
    if (-not $vcvars) {
        throw 'Could not locate Visual Studio vcvars64.bat. Install Visual Studio Build Tools with C++ x64 workload.'
    }

    Write-Step 'Loading Visual Studio x64 toolchain environment (vcvars64.bat)'
    $envLines = & cmd.exe /d /c "`"$vcvars`" >nul 2>&1 && set"
    if ($LASTEXITCODE -ne 0) {
        throw "vcvars64.bat failed with exit code $LASTEXITCODE"
    }
    foreach ($line in $envLines) {
        $eq = $line.IndexOf('=')
        if ($eq -gt 0) {
            $key = $line.Substring(0, $eq)
            $val = $line.Substring($eq + 1)
            [System.Environment]::SetEnvironmentVariable($key, $val, 'Process')
        }
    }

    if (-not (Get-Command 'link.exe' -ErrorAction SilentlyContinue)) {
        throw 'MSVC link.exe still not found in PATH after loading vcvars64.bat.'
    }
}

function Read-SigningKeyNoBom {
    param([string]$ExplicitPath)

    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        if (-not (Test-Path $ExplicitPath)) {
            throw "Signing key file not found: $ExplicitPath"
        }
        $bytes = [System.IO.File]::ReadAllBytes($ExplicitPath)
        if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
            $bytes = $bytes[3..($bytes.Length - 1)]
        }
        foreach ($b in $bytes) {
            if ($b -gt 127) {
                throw 'Signing key file contains non-ASCII bytes.'
            }
        }
        $keyText = [System.Text.Encoding]::ASCII.GetString($bytes).Trim()
        if ([string]::IsNullOrWhiteSpace($keyText)) {
            throw 'Signing key file is empty.'
        }
        return @{
            Key    = $keyText
            Source = 'SigningKeyPath'
            Length = $keyText.Length
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
        $keyText = $env:TAURI_SIGNING_PRIVATE_KEY.TrimStart([char]0xFEFF).Trim()
        foreach ($ch in $keyText.ToCharArray()) {
            if ([int]$ch -gt 127) {
                throw 'Environment variable TAURI_SIGNING_PRIVATE_KEY contains non-ASCII characters.'
            }
        }
        if ([string]::IsNullOrWhiteSpace($keyText)) {
            throw 'Environment variable TAURI_SIGNING_PRIVATE_KEY is empty.'
        }
        return @{
            Key    = $keyText
            Source = 'TAURI_SIGNING_PRIVATE_KEY'
            Length = $keyText.Length
        }
    }

    if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        throw 'USERPROFILE is not set and neither -SigningKeyPath nor TAURI_SIGNING_PRIVATE_KEY was provided.'
    }
    $defaultPath = Join-Path $env:USERPROFILE '.tauri\notebook.key'
    if (-not (Test-Path $defaultPath)) {
        throw 'Default signing key not found at %USERPROFILE%\.tauri\notebook.key. Pass -SigningKeyPath or set TAURI_SIGNING_PRIVATE_KEY.'
    }
    $bytes = [System.IO.File]::ReadAllBytes($defaultPath)
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
        $bytes = $bytes[3..($bytes.Length - 1)]
    }
    foreach ($b in $bytes) {
        if ($b -gt 127) {
            throw 'Default signing key file contains non-ASCII bytes.'
        }
    }
    $keyText = [System.Text.Encoding]::ASCII.GetString($bytes).Trim()
    if ([string]::IsNullOrWhiteSpace($keyText)) {
        throw 'Default signing key file is empty.'
    }
    return @{
        Key    = $keyText
        Source = '%USERPROFILE%\.tauri\notebook.key'
        Length = $keyText.Length
    }
}

function Get-MinisignKeyIdHex {
    param([Parameter(Mandatory = $true)][string]$Base64Payload)
    $decoded = [System.Text.Encoding]::ASCII.GetString([System.Convert]::FromBase64String($Base64Payload.Trim()))
    $lines = @($decoded -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($lines.Count -lt 2) {
        throw 'Unexpected minisign payload format (expected at least 2 lines).'
    }
    $raw = [System.Convert]::FromBase64String($lines[1].Trim())
    if ($raw.Length -lt 10) {
        throw 'Unexpected minisign binary header length.'
    }
    $keyIdBytes = $raw[2..9]
    return ([System.BitConverter]::ToString($keyIdBytes) -replace '-', '')
}

function Sync-ProjectVersion {
    param(
        [Parameter(Mandatory = $true)][string]$NewVersion,
        [Parameter(Mandatory = $true)][string]$CargoExe
    )

    Write-Step "Syncing version $NewVersion across workspace manifests and frontend fallbacks"

    Replace-RegexRequired -Path $rootCargoPath `
        -Pattern '(?ms)(\[workspace\.package\][^\[]*?version\s*=\s*")[^"]+(")' `
        -Replacement "`${1}$NewVersion`${2}" `
        -Count 1

    Replace-RegexRequired -Path $tauriCargoPath `
        -Pattern '(?ms)(\[package\][^\[]*?version\s*=\s*")[^"]+(")' `
        -Replacement "`${1}$NewVersion`${2}" `
        -Count 1

    Replace-RegexRequired -Path $pkgJsonPath `
        -Pattern '(?m)(^\s*"version"\s*:\s*")[^"]+(")' `
        -Replacement "`${1}$NewVersion`${2}" `
        -Count 1

    Replace-RegexRequired -Path $tauriConfPath `
        -Pattern '(?m)(^\s*"version"\s*:\s*")[^"]+(")' `
        -Replacement "`${1}$NewVersion`${2}" `
        -Count 1

    Replace-RegexRequired -Path $ipcTsPath `
        -Pattern "(?ms)(const\s+fallbackInfo\s*:\s*AppInfo\s*=\s*\{\s*version\s*:\s*['""])[^'""]+(['""])" `
        -Replacement "`${1}$NewVersion`${2}" `
        -Count 1

    Replace-RegexRequired -Path $ipcTsPath `
        -Pattern "(?m)(\bcurrent_version\s*:\s*['""])[^'""]+(['""])" `
        -Replacement "`${1}$NewVersion`${2}"

    Replace-RegexRequired -Path $ipcTsPath `
        -Pattern "(?m)(\blatest_version\s*:\s*['""])[^'""]+(['""])" `
        -Replacement "`${1}$NewVersion`${2}"

    Replace-RegexRequired -Path $appTsxPath `
        -Pattern "(?ms)(const\s+DEFAULT_APP_INFO\s*:\s*AppInfo\s*=\s*\{\s*version\s*:\s*['""])[^'""]+(['""])" `
        -Replacement "`${1}$NewVersion`${2}" `
        -Count 1

    Write-Step 'Refreshing Cargo.lock for updated workspace crate versions'
    if (-not (Test-NativeCommand -Executable $CargoExe -Arguments @('metadata', '--format-version', '1', '--offline'))) {
        if (-not (Test-NativeCommand -Executable $CargoExe -Arguments @('metadata', '--format-version', '1'))) {
            throw 'cargo metadata failed while refreshing Cargo.lock.'
        }
    }
}

$origSigningKey = $env:TAURI_SIGNING_PRIVATE_KEY
$origSigningPwd = $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
$origSkipBuildCli = $env:NOTEBOOK_SKIP_BUILD_CLI

try {
    # 1. Resolve required CLI tools
    $cargoExe = Resolve-Tool @('cargo.exe', 'cargo')
    if (-not $cargoExe) { throw 'cargo not found in PATH.' }

    $pnpmExe = Resolve-Tool @('pnpm.cmd', 'pnpm')
    if (-not $pnpmExe) { throw 'pnpm not found in PATH.' }

    $tauriExe = Resolve-Tool @('tauri.cmd', 'tauri')
    if (-not $tauriExe) { throw 'Tauri CLI v2 (tauri / tauri.cmd) not found in PATH.' }

    $ghExe = $null
    if ($Publish) {
        $ghExe = Resolve-Tool @('gh.exe', 'gh')
        if (-not $ghExe) { throw 'gh CLI not found in PATH (required for -Publish).' }
    }

    # 2. Stop running NoteBook processes before modifying or overwriting build outputs
    Stop-RunningNoteBookProcesses

    # 3. Load Visual Studio x64 toolchain environment
    Import-MsvcEnvironment

    # 4. Resolve or sync version (validate clean tree BEFORE -Version modifies manifests)
    if ($Publish -and -not $AllowDirty) {
        $preGitExe = Resolve-Tool @('git.exe', 'git')
        if ($preGitExe) {
            Push-Location $repoRoot
            try {
                $preDirty = & $preGitExe status --porcelain
                if ($LASTEXITCODE -eq 0 -and $preDirty) {
                    throw 'Git working tree already has uncommitted changes before build. Commit or stash before running -Publish (or pass -AllowDirty).'
                }
            } finally {
                Pop-Location
            }
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($Version)) {
        $normalized = $Version.Trim()
        if ($normalized.StartsWith('v') -or $normalized.StartsWith('V')) {
            $normalized = $normalized.Substring(1)
        }
        if (-not ($normalized -match '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$')) {
            throw "Invalid -Version '$Version'. Expected SemVer such as 0.1.2 or 0.2.0-beta.1."
        }
        $resolvedVersion = $normalized
        Sync-ProjectVersion -NewVersion $resolvedVersion -CargoExe $cargoExe
    } else {
        $tauriConfObj = (Read-Utf8Text -Path $tauriConfPath) | ConvertFrom-Json
        $resolvedVersion = [string]$tauriConfObj.version
        if (-not ($resolvedVersion -match '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$')) {
            throw "Invalid version '$resolvedVersion' in desktop/src-tauri/tauri.conf.json."
        }
    }

    $tag = "v$resolvedVersion"
    $isPrerelease = $Prerelease.IsPresent -or $resolvedVersion.Contains('-')
    Write-Step "Target release: $tag (version=$resolvedVersion, prerelease=$isPrerelease, mode=$(if ($Publish) { 'build+publish' } else { 'build-only' }))"

    # 5. Load signing key (pure ASCII, zero BOM, never logged)
    $keyInfo = Read-SigningKeyNoBom -ExplicitPath $SigningKeyPath
    Write-Step "Loaded Ed25519 signing key from $($keyInfo.Source) ($($keyInfo.Length) ASCII chars)"

    # 6. Optional quality gates
    if (-not $SkipTests) {
        Write-Step 'Running frontend typecheck and production build'
        Invoke-Checked -Executable $pnpmExe -Arguments @('--dir', $desktopDir, 'run', 'typecheck')
        Invoke-Checked -Executable $pnpmExe -Arguments @('--dir', $desktopDir, 'run', 'build')

        Write-Step 'Running Rust workspace tests (cargo test --workspace)'
        Invoke-Checked -Executable $cargoExe -Arguments @('test', '--workspace')
    } else {
        Write-Step 'Skipping typecheck and workspace tests (-SkipTests)'
    }

    # 7. Build Release nb CLI binary
    Write-Step 'Building Release nb CLI binary (cargo build --release -p notebook-cli)'
    Invoke-Checked -Executable $cargoExe -Arguments @('build', '--release', '-p', 'notebook-cli')
    $nbExePath = Join-Path $repoRoot 'target\release\nb.exe'
    if (-not (Test-Path $nbExePath)) {
        throw "Expected nb.exe not found at $nbExePath"
    }

    # 8. Build signed NSIS installer via Tauri CLI v2
    Write-Step 'Building signed Windows NSIS installer via Tauri CLI v2'
    $env:NOTEBOOK_SKIP_BUILD_CLI = '1'
    $env:TAURI_SIGNING_PRIVATE_KEY = $keyInfo.Key
    if ($null -eq $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
        $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
    }
    Invoke-Checked -Executable $tauriExe -Arguments @('build', '--bundles', 'nsis') -WorkingDirectory $desktopDir

    # 9. Locate installer & signature artifacts
    $installerName = "NoteBook_${resolvedVersion}_x64-setup.exe"
    $sigName = "${installerName}.sig"
    $nsisCandidates = @(
        (Join-Path $repoRoot 'target\release\bundle\nsis'),
        (Join-Path $repoRoot 'desktop\src-tauri\target\release\bundle\nsis')
    )
    $nsisDir = $null
    foreach ($dir in $nsisCandidates) {
        if ((Test-Path (Join-Path $dir $installerName)) -and (Test-Path (Join-Path $dir $sigName))) {
            $nsisDir = $dir
            break
        }
    }
    if (-not $nsisDir) {
        throw "Could not locate signed NSIS artifacts ($installerName and $sigName) in target/release/bundle/nsis."
    }

    $installerSrc = Join-Path $nsisDir $installerName
    $sigSrc = Join-Path $nsisDir $sigName
    if (-not (Test-Path $skillSrcPath)) {
        throw "Expected SKILL.md not found at $skillSrcPath"
    }

    # 10. Verify signature KeyID strictly matches tauri.conf.json updater pubkey
    $sigContent = (Read-Utf8Text -Path $sigSrc).Trim()
    if ([string]::IsNullOrWhiteSpace($sigContent)) {
        throw "Signature file is empty: $sigSrc"
    }
    $tauriConfNow = (Read-Utf8Text -Path $tauriConfPath) | ConvertFrom-Json
    $pubkeyB64 = [string]$tauriConfNow.plugins.updater.pubkey
    $pubKeyId = Get-MinisignKeyIdHex -Base64Payload $pubkeyB64
    $sigKeyId = Get-MinisignKeyIdHex -Base64Payload $sigContent
    if ($pubKeyId -ne $sigKeyId) {
        throw "Signature KeyID ($sigKeyId) does not match tauri.conf.json updater pubkey KeyID ($pubKeyId)."
    }
    Write-Step "Verified Ed25519 signature KeyID matches tauri.conf.json pubkey ($sigKeyId)"

    # 11. Generate Tauri v2 latest.json (UTF-8 without BOM)
    $releaseNotes = if (-not [string]::IsNullOrWhiteSpace($Notes)) {
        $Notes.Trim()
    } else {
        "## NoteBook $tag`n`n- Windows NSIS installer: ``$installerName`` (self-contained portable desktop app + ``nb.exe`` CLI + ``skills/notebook/SKILL.md``, zero AppData footprint, supports in-app auto-update).`n- Standalone CLI and Skill assets: ``nb-windows-x64.exe`` and ``SKILL.md``."
    }
    $pubDateUtc = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
    $downloadUrl = "https://github.com/$Repo/releases/download/$tag/$installerName"

    $latestPayload = [ordered]@{
        version   = $resolvedVersion
        notes     = $releaseNotes
        pub_date  = $pubDateUtc
        platforms = [ordered]@{
            'windows-x86_64'      = [ordered]@{
                signature = $sigContent
                url       = $downloadUrl
            }
            'windows-x86_64-nsis' = [ordered]@{
                signature = $sigContent
                url       = $downloadUrl
            }
        }
    }
    $latestJsonText = ($latestPayload | ConvertTo-Json -Depth 10) + "`n"

    # Round-trip JSON sanity check
    $parsedLatest = $latestJsonText | ConvertFrom-Json
    if ($parsedLatest.version -ne $resolvedVersion -or
        $parsedLatest.platforms.'windows-x86_64'.signature -ne $sigContent -or
        $parsedLatest.platforms.'windows-x86_64-nsis'.url -ne $downloadUrl) {
        throw 'Generated latest.json failed round-trip integrity verification.'
    }

    # 12. Consolidate all 5 release assets into target/release/release-bundle/v<version>/
    $bundleOutDir = Join-Path $repoRoot "target\release\release-bundle\$tag"
    New-Item -ItemType Directory -Force -Path $bundleOutDir | Out-Null

    $outInstaller = Join-Path $bundleOutDir $installerName
    $outSig = Join-Path $bundleOutDir $sigName
    $outLatest = Join-Path $bundleOutDir 'latest.json'
    $outNb = Join-Path $bundleOutDir 'nb-windows-x64.exe'
    $outSkill = Join-Path $bundleOutDir 'SKILL.md'

    Copy-Item -Path $installerSrc -Destination $outInstaller -Force
    Copy-Item -Path $sigSrc -Destination $outSig -Force
    Write-Utf8NoBom -Path $outLatest -Content $latestJsonText
    Copy-Item -Path $nbExePath -Destination $outNb -Force
    Copy-Item -Path $skillSrcPath -Destination $outSkill -Force

    $allAssets = @($outInstaller, $outSig, $outLatest, $outNb, $outSkill)
    Write-Step "Assembled 5 release assets in target/release/release-bundle/$tag/"
    foreach ($assetPath in $allAssets) {
        if (-not (Test-Path $assetPath)) {
            throw "Missing release asset: $assetPath"
        }
        $item = Get-Item $assetPath
        if ($item.Length -le 0) {
            throw "Release asset is empty: $assetPath"
        }
        $hash = (Get-FileHash -Path $assetPath -Algorithm SHA256).Hash.ToLowerInvariant().Substring(0, 16)
        Write-Host ("  - {0,-34} {1,10:N0} bytes  sha256:{2}..." -f $item.Name, $item.Length, $hash)
    }

    # 13. Publish to GitHub Release only when -Publish is explicitly passed
    if ($Publish) {
        Write-Step "Preparing GitHub Release publish for $tag ($Repo)"
        Invoke-Checked -Executable $ghExe -Arguments @('auth', 'status')

        $gitExe = Resolve-Tool @('git.exe', 'git')
        if (-not $gitExe) { throw 'git not found in PATH.' }

        Push-Location $repoRoot
        try {
            if (-not $AllowDirty) {
                $dirtyLines = @(& $gitExe status --porcelain)
                if ($LASTEXITCODE -ne 0) { throw "git status failed with exit code $LASTEXITCODE" }
                if ($dirtyLines.Count -gt 0) {
                    throw "Git working tree has uncommitted changes. Commit and push to main before running -Publish (build artifacts are already saved in target/release/release-bundle/$tag/), or pass -AllowDirty to override."
                }
            }

            $headCommit = (& $gitExe rev-parse 'HEAD^{commit}' 2>$null | Out-String).Trim()
            if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($headCommit)) {
                throw 'Failed to resolve HEAD commit for release verification.'
            }

            # Verify committed HEAD manifest version matches the built artifact version
            $committedConfRaw = (& $gitExe show 'HEAD:desktop/src-tauri/tauri.conf.json' 2>$null | Out-String)
            if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($committedConfRaw)) {
                throw 'Failed to read committed desktop/src-tauri/tauri.conf.json from HEAD.'
            }
            $committedVersion = [string](($committedConfRaw | ConvertFrom-Json).version)
            if ($committedVersion -ne $resolvedVersion) {
                throw "Committed HEAD version ($committedVersion) does not match built version ($resolvedVersion). Commit version changes before running -Publish."
            }

            # If the tag already exists locally or on origin, verify it points to HEAD before pushing/clobbering
            $localTagExists = Test-NativeCommand -Executable $gitExe -Arguments @('rev-parse', '-q', '--verify', "refs/tags/$tag")
            if ($localTagExists) {
                $localTagCommit = (& $gitExe rev-parse "refs/tags/$tag^{commit}" 2>$null | Out-String).Trim()
                if ($LASTEXITCODE -ne 0 -or $localTagCommit -ne $headCommit) {
                    throw "Local tag $tag points to commit '$localTagCommit', which does not match current HEAD '$headCommit'. Refusing to push or overwrite existing release assets."
                }
                Write-Step "Local git tag $tag already exists and matches HEAD ($($headCommit.Substring(0, 7)))"
            }

            $remoteTagLines = @(& $gitExe ls-remote --tags origin "refs/tags/$tag" "refs/tags/$tag^{}" 2>$null)
            if ($LASTEXITCODE -eq 0 -and $remoteTagLines.Count -gt 0) {
                $peeledLine = $remoteTagLines | Where-Object { $_ -match '\^\{\}$' } | Select-Object -First 1
                $targetLine = if ($peeledLine) { $peeledLine } else { $remoteTagLines | Select-Object -First 1 }
                $remoteTagCommit = (($targetLine -split '\s+')[0]).Trim()
                if ($remoteTagCommit -ne $headCommit) {
                    throw "Remote tag $tag on origin points to commit '$remoteTagCommit', which does not match current HEAD '$headCommit'. Refusing to overwrite existing release assets."
                }
            }

            if (-not $localTagExists) {
                Write-Step "Creating annotated git tag $tag at $($headCommit.Substring(0, 7))"
                Invoke-Checked -Executable $gitExe -Arguments @('tag', '-a', $tag, '-m', "NoteBook $tag")
            }
            Write-Step "Pushing tag $tag to origin"
            Invoke-Checked -Executable $gitExe -Arguments @('push', 'origin', $tag)
        } finally {
            Pop-Location
        }

        $notesTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("notebook-release-notes-$tag-" + [System.Guid]::NewGuid().ToString('N') + '.md')
        try {
            Write-Utf8NoBom -Path $notesTmp -Content ($releaseNotes + "`n")
            $releaseExists = Test-NativeCommand -Executable $ghExe -Arguments @('release', 'view', $tag, '--repo', $Repo)

            if (-not $releaseExists) {
                Write-Step "Creating GitHub Release $tag (binaries first, latest.json uploaded last)"
                $createArgs = @(
                    'release', 'create', $tag,
                    $outInstaller, $outSig, $outNb, $outSkill,
                    '--repo', $Repo,
                    '--title', "NoteBook $tag",
                    '--notes-file', $notesTmp
                )
                if ($isPrerelease) {
                    $createArgs += '--prerelease'
                }
                Invoke-Checked -Executable $ghExe -Arguments $createArgs
                Invoke-Checked -Executable $ghExe -Arguments @(
                    'release', 'upload', $tag,
                    $outLatest,
                    '--repo', $Repo, '--clobber'
                )
            } else {
                Write-Step "Updating existing GitHub Release $tag assets (--clobber; latest.json uploaded last)"
                Invoke-Checked -Executable $ghExe -Arguments @(
                    'release', 'upload', $tag,
                    $outInstaller, $outSig, $outNb, $outSkill,
                    '--repo', $Repo, '--clobber'
                )
                Invoke-Checked -Executable $ghExe -Arguments @(
                    'release', 'upload', $tag,
                    $outLatest,
                    '--repo', $Repo, '--clobber'
                )
                if ($PSBoundParameters.ContainsKey('Notes')) {
                    Invoke-Checked -Executable $ghExe -Arguments @(
                        'release', 'edit', $tag,
                        '--repo', $Repo, '--notes-file', $notesTmp
                    )
                }
            }
        } finally {
            if (Test-Path $notesTmp) {
                Remove-Item -Path $notesTmp -Force -ErrorAction SilentlyContinue
            }
        }

        Write-Step "Published GitHub Release: https://github.com/$Repo/releases/tag/$tag"
    } else {
        Write-Host ''
        Write-Host "Build-only mode completed. To publish after verifying artifacts, run:" -ForegroundColor Yellow
        Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/release-local.ps1 -Publish" -ForegroundColor Yellow
    }

    $totalTimer.Stop()
    Write-Host ''
    Write-Host ("Done in {0:F1}s (bundle: target/release/release-bundle/{1}/)" -f $totalTimer.Elapsed.TotalSeconds, $tag) -ForegroundColor Green
} finally {
    [System.Environment]::SetEnvironmentVariable('TAURI_SIGNING_PRIVATE_KEY', $origSigningKey, 'Process')
    [System.Environment]::SetEnvironmentVariable('TAURI_SIGNING_PRIVATE_KEY_PASSWORD', $origSigningPwd, 'Process')
    [System.Environment]::SetEnvironmentVariable('NOTEBOOK_SKIP_BUILD_CLI', $origSkipBuildCli, 'Process')
}

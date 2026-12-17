#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Sandbox,
    [Parameter(Mandatory = $true)][string]$PluginDir
)

$ErrorActionPreference = 'Stop'
$source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not [IO.Path]::IsPathFullyQualified($Sandbox) -or -not [IO.Path]::IsPathFullyQualified($PluginDir)) {
    throw 'Sandbox and PluginDir must be absolute paths.'
}
$Sandbox = [IO.Path]::GetFullPath($Sandbox)
$PluginDir = [IO.Path]::GetFullPath($PluginDir)
if ((Test-Path -LiteralPath $Sandbox) -or -not (Test-Path -LiteralPath (Split-Path -Parent $Sandbox) -PathType Container)) {
    throw 'Sandbox must not exist and its parent must already exist.'
}
if ($Sandbox.StartsWith($source + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Sandbox must be outside the candidate checkout.'
}
foreach ($file in @('preflight.mjs', 'catalog-source.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $PluginDir $file) -PathType Leaf)) {
        throw "PluginDir is missing $file."
    }
}
foreach ($dir in @('skills', 'agents', 'external-skills')) {
    $path = Join-Path $source $dir
    if ((Test-Path -LiteralPath $path) -and @(Get-ChildItem -LiteralPath $path -Force -Recurse -File).Count -ne 0) {
        throw "Candidate starter has files in $dir."
    }
}
$lock = Get-Content -LiteralPath (Join-Path $source 'skills-lock.json') -Raw | ConvertFrom-Json
if ($lock.version -ne 2 -or @($lock.PSObject.Properties).Count -ne 2 -or
    $null -eq $lock.skills -or @($lock.skills.PSObject.Properties).Count -ne 0) {
    throw 'Candidate lock must contain exactly version 2 and an empty skills object.'
}

New-Item -ItemType Directory -Path $Sandbox -ErrorAction Stop | Out-Null
$work = Join-Path $Sandbox 'catalog'
$artifacts = Join-Path $Sandbox 'artifacts'
$homeDir = Join-Path $Sandbox 'home'
$tempDir = Join-Path $Sandbox 'tmp'
$cacheDir = Join-Path $Sandbox 'npm-cache'
foreach ($dir in @($work, $artifacts, $homeDir, $tempDir, $cacheDir)) {
    New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
}
Start-Transcript -Path (Join-Path $Sandbox 'smoke.log') | Out-Null
try {
    foreach ($file in @('package.json', 'package-lock.json', 'ai-toolkit.catalog.json', 'skills-lock.json', 'README.md')) {
        Copy-Item -LiteralPath (Join-Path $source $file) -Destination (Join-Path $work $file)
    }
    foreach ($dir in @('scripts', 'profiles', 'skillsets')) {
        Copy-Item -LiteralPath (Join-Path $source $dir) -Destination (Join-Path $work $dir) -Recurse
    }
    New-Item -ItemType Directory -Path (Join-Path $work 'test') | Out-Null
    Copy-Item -LiteralPath (Join-Path $source 'test/catalog.test.mjs') -Destination (Join-Path $work 'test/catalog.test.mjs')

    $utf8 = [Text.UTF8Encoding]::new($false)
    $userConfig = Join-Path $Sandbox 'npm-user.conf'
    $globalConfig = Join-Path $Sandbox 'npm-global.conf'
    $gitConfig = Join-Path $Sandbox 'git.conf'
    foreach ($file in @($userConfig, $globalConfig, $gitConfig)) { [IO.File]::WriteAllText($file, '', $utf8) }
    $env:HOME = $homeDir
    $env:USERPROFILE = $homeDir
    $env:APPDATA = $homeDir
    $env:LOCALAPPDATA = $homeDir
    $env:TEMP = $tempDir
    $env:TMP = $tempDir
    foreach ($item in @(Get-ChildItem Env: | Where-Object { $_.Name -match '^(?i:npm_config_|git_config_|git_credential|github_|gh_token$|node_auth_token$|ssh_auth_sock$)' })) {
        Remove-Item -LiteralPath "Env:$($item.Name)"
    }
    $env:npm_config_userconfig = $userConfig
    $env:npm_config_globalconfig = $globalConfig
    $env:npm_config_cache = $cacheDir
    $env:GIT_CONFIG_GLOBAL = $gitConfig
    $env:GIT_CONFIG_NOSYSTEM = '1'
    $env:GIT_TERMINAL_PROMPT = '0'
    $env:CATALOG_PLUGIN_DIR = $PluginDir
    $PSNativeCommandUseErrorActionPreference = $false

    function Invoke-Checked([string]$Command, [string[]]$Arguments) {
        Write-Host "> $Command $($Arguments -join ' ')"
        $output = @(& $Command @Arguments 2>&1 | ForEach-Object { "$_" })
        $exitCode = $LASTEXITCODE
        $output | ForEach-Object { Write-Host $_ }
        if ($exitCode -ne 0) { throw "$Command failed with exit code $exitCode." }
        return ,$output
    }
    function Assert-Archive([string]$Path, [string[]]$Output, [bool]$Populated) {
        $claims = @($Output | Where-Object { $_ -match '^SHA256 [a-f0-9]{64}  ' })
        if ($claims.Count -ne 1 -or $claims[0] -notmatch '^SHA256 ([a-f0-9]{64})  ') {
            throw "Expected one lowercase SHA256 claim for $Path."
        }
        if ($Matches[1] -cne (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()) {
            throw "SHA256 mismatch for $Path."
        }
        $zip = [IO.Compression.ZipFile]::OpenRead($Path)
        try {
            $names = @($zip.Entries | ForEach-Object { $_.FullName })
            $names | ForEach-Object { Write-Host "ZIP $($_)" }
            foreach ($name in $names) {
                if ($name -match '(^|/)(\.git|node_modules|test|tests|scripts|agents)(/|$)' -or
                    $name -match '^\.runtime/(?!skill-inventory\.json$)' -or
                    $name -match '(^|/)(README\.md|skills-lock\.json|package(-lock)?\.json|setup[^/]*)$') {
                    throw "Unexpected ZIP entry: $name"
                }
            }
            if ($names -cnotcontains 'ai-toolkit.catalog.json' -or $names -cnotcontains '.runtime/skill-inventory.json') {
                throw 'Archive is missing the manifest or inventory.'
            }
            if ($Populated -and $names -cnotcontains 'skills/team-checklist/SKILL.md') {
                throw 'Populated archive is missing the example skill.'
            }
            if (-not $Populated -and @($names | Where-Object { $_ -match '^(skills|external-skills)/' }).Count) {
                throw 'Empty archive unexpectedly contains skill files.'
            }
        } finally { $zip.Dispose() }
    }
    function Write-ReadmeExample([string]$Name, [string]$Language, [string]$Destination) {
        $readme = [IO.File]::ReadAllText((Join-Path $work 'README.md'))
        $pattern = '(?s)' + [regex]::Escape("``$Name``") + ':\s*```' + $Language + '\s*\r?\n(.*?)\r?\n```'
        $match = [regex]::Match($readme, $pattern)
        if (-not $match.Success) { throw "Cannot find README example for $Name." }
        $parent = Split-Path -Parent $Destination
        if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent | Out-Null }
        [IO.File]::WriteAllText($Destination, $match.Groups[1].Value + "`n", $utf8)
    }

    Push-Location $work
    try {
        $null = Invoke-Checked 'npm.cmd' @('ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry', 'https://registry.npmjs.org')
        $null = Invoke-Checked 'npm.cmd' @('run', 'catalog:sync')
        $null = Invoke-Checked 'npm.cmd' @('run', 'catalog:validate')
        $inventory = Get-Content -LiteralPath '.runtime/skill-inventory.json' -Raw | ConvertFrom-Json
        if (@($inventory.skills).Count -ne 0) { throw 'Starter inventory is not empty.' }
        $emptyZip = Join-Path $artifacts 'empty.zip'
        $output = Invoke-Checked 'npm.cmd' @('run', 'catalog:pack', '--', '--output', $emptyZip, '--confirm-reviewed')
        Assert-Archive $emptyZip $output $false

        Write-ReadmeExample 'skills/team-checklist/SKILL.md' 'markdown' (Join-Path $work 'skills/team-checklist/SKILL.md')
        Write-ReadmeExample 'skillsets/custom/team-tools.json' 'json' (Join-Path $work 'skillsets/custom/team-tools.json')
        Write-ReadmeExample 'profiles/team-work.json' 'json' (Join-Path $work 'profiles/team-work.json')
        $null = Invoke-Checked 'npm.cmd' @('run', 'skillset:inventory')
        $null = Invoke-Checked 'npm.cmd' @('run', 'profile:validate')
        $null = Invoke-Checked 'npm.cmd' @('run', 'profile:resolve', '--', 'team-work')
        $null = Invoke-Checked 'npm.cmd' @('run', 'catalog:validate')
        $populatedZip = Join-Path $artifacts 'populated.zip'
        $output = Invoke-Checked 'npm.cmd' @('run', 'catalog:pack', '--', '--output', $populatedZip, '--confirm-reviewed')
        Assert-Archive $populatedZip $output $true

        # Separate plugin round-trip uses the test's mock transport, not OpenCode.
        $null = Invoke-Checked 'node' @('--test', 'test/catalog.test.mjs')
        Write-Host 'Smoke checks passed.'
    } finally { Pop-Location }
} finally {
    Stop-Transcript | Out-Null
}

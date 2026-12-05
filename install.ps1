$ErrorActionPreference = "Stop"

$PackageName = "repo-harness"
$PackageVersion = if ($env:REPO_HARNESS_VERSION) { $env:REPO_HARNESS_VERSION } else { "latest" }
$MinimumBunVersion = [Version]"1.4.0"
# The Bun installer version whose writes were measured on Windows (#2853): a fresh Bun gets a bootstrap record only at this version.
$BunBootstrapVersion = "1.4.4"
$BunUninstallKey = "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Bun"
$BunInstall = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $HOME ".bun" }
$BunBin = Join-Path $BunInstall "bin"
$RepoHarnessHome = if ($env:REPO_HARNESS_HOME) { $env:REPO_HARNESS_HOME } else { Join-Path $HOME ".repo-harness" }
$BunBootstrapRecord = Join-Path $HOME ".repo-harness\bootstrap\bun.json"
# Official Node.js LTS zip for archctx (>=24 <27): kept private under ~/.repo-harness/runtime/node without touching user PATH or registry.
$MinimumNodeVersion = [Version]"24.0.0"
$MaximumNodeVersion = [Version]"27.0.0"
$NodeBootstrapVersion = "24.23.0"
$NodeBootstrapShasums = @{
  "x64" = "7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772"
  "arm64" = "aae1d7736df4a9ba8d29aa4e15690b067f3444d19c1988ffddc9edfa7e9fc348"
}
$NodeBootstrapRoot = Join-Path $RepoHarnessHome "runtime\node"
$OriginalPath = $env:PATH

function Add-BunToPath {
  if (Test-Path $BunBin) {
    $env:PATH = "$BunBin$([System.IO.Path]::PathSeparator)$env:PATH"
  }
}

function Test-Command($Name) {
  return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

# The user Path value as text, unexpanded, with its registry kind.
function Get-UserPath {
  $Key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment")
  try {
    $Existed = $Key.GetValueNames() -contains "Path"
    $Raw = if ($Existed) { [string]$Key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { "" }
    $Kind = if ($Existed) { $Key.GetValueKind("Path").ToString() } else { $null }
    return @{ Existed = $Existed; Raw = $Raw; Kind = $Kind }
  } finally { $Key.Close() }
}

# The record that the first rh install moves into the host-config ledger: the Bun path, version and sha256, the directory,
# the user Path entry and the registry key that the Bun installer created. rh never removes Bun.
function Write-BunBootstrapRecord($Before) {
  $Bun = Join-Path $BunBin "bun.exe"
  $Record = [ordered]@{
    installed_by = "rh-bootstrap"
    version = $BunBootstrapVersion
    path = $Bun
    sha256 = "sha256:" + (Get-FileHash -Algorithm SHA256 -LiteralPath $Bun).Hash.ToLower()
    directories = @(if ($Before.DirCreated) { $BunInstall })
  }
  $After = Get-UserPath
  if ($After.Raw -ne $Before.Path.Raw -or $After.Existed -ne $Before.Path.Existed) {
    $Inserted = if ($After.Raw.StartsWith($Before.Path.Raw, [StringComparison]::Ordinal)) { $After.Raw.Substring($Before.Path.Raw.Length) } else { "" }
    $Entry = $Inserted.TrimStart(";")
    if ($Entry -eq "" -or $Entry.Contains(";") -or ($Inserted -cne $Entry -and $Inserted -cne ";$Entry")) {
      throw "bun_bootstrap_path_changed: the Bun installer changed the user Path other than by one appended entry; no bootstrap record written"
    }
    $Record.path_entry = [ordered]@{ entry = $Entry; inserted = $Inserted; kind = $After.Kind; value_existed = $Before.Path.Existed }
  }
  if (-not $Before.KeyExisted -and (Test-Path "Registry::$BunUninstallKey")) { $Record.registry_keys = @($BunUninstallKey) }
  New-Item -ItemType Directory -Force -Path (Split-Path $BunBootstrapRecord) | Out-Null
  [System.IO.File]::WriteAllText($BunBootstrapRecord, ($Record | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding $false))
}

function Get-BunVersion {
  if (-not (Test-Command "bun")) {
    return $null
  }
  $RawVersion = (& bun --version 2>$null)
  if ($RawVersion -match '^(\d+)\.(\d+)\.(\d+)') {
    return [Version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
  }
  return $null
}

function Test-NodeVersionCompatible($Version) {
  return $null -ne $Version -and $Version -ge $MinimumNodeVersion -and $Version -lt $MaximumNodeVersion
}

function Get-NodeVersion($Executable) {
  if (-not $Executable -or -not (Test-Path -LiteralPath $Executable -PathType Leaf)) {
    return $null
  }
  $ErrorActionPreference = "Continue"
  try {
    $global:LASTEXITCODE = 0
    $RawVersion = (& $Executable --version 2>$null | Select-Object -First 1)
  } catch {
    return $null
  }
  if ($LASTEXITCODE -ne 0) {
    return $null
  }
  if ([string]$RawVersion -match '^v?(\d+)\.(\d+)\.(\d+)') {
    return [Version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
  }
  return $null
}

function Find-CompatibleNode {
  if ($env:REPO_HARNESS_NODE_BIN -and $env:REPO_HARNESS_NODE_BIN -match '^(?:[A-Za-z]:[\\/]|\\\\)' -and (Test-NodeVersionCompatible (Get-NodeVersion $env:REPO_HARNESS_NODE_BIN))) {
    return $env:REPO_HARNESS_NODE_BIN
  }
  foreach ($Command in @(Get-Command "node" -CommandType Application -All -ErrorAction SilentlyContinue)) {
    if ($Command -and $Command.Source -and (Test-NodeVersionCompatible (Get-NodeVersion $Command.Source))) {
      return $Command.Source
    }
  }
  $BootstrapDir = Get-Item -LiteralPath $NodeBootstrapRoot -Force -ErrorAction SilentlyContinue
  if ($BootstrapDir -and $BootstrapDir.PSIsContainer -and -not ($BootstrapDir.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    $VersionDirs = @(Get-ChildItem -LiteralPath $NodeBootstrapRoot -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^v(\d+)\.(\d+)\.(\d+)$' -and -not ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) } |
      Sort-Object -Descending -Property @{ Expression = { [Version]($_.Name.Substring(1)) } })
    foreach ($Dir in $VersionDirs) {
      $Candidate = Join-Path $Dir.FullName "node.exe"
      if (Test-NodeVersionCompatible (Get-NodeVersion $Candidate)) {
        return $Candidate
      }
    }
  }
  $StandardCandidates = @()
  if ($env:ProgramFiles) { $StandardCandidates += (Join-Path $env:ProgramFiles "nodejs\node.exe") }
  if ($env:LOCALAPPDATA) { $StandardCandidates += (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe") }
  foreach ($Candidate in $StandardCandidates) {
    if (Test-NodeVersionCompatible (Get-NodeVersion $Candidate)) {
      return $Candidate
    }
  }
  return $null
}

function Get-NodeBootstrapArch {
  $RawArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { [string]$env:PROCESSOR_ARCHITECTURE }
  switch ($RawArch.ToUpperInvariant()) {
    "AMD64" { return "x64" }
    "ARM64" { return "arm64" }
    default { throw "node_bootstrap_unsupported_arch: unsupported Windows architecture '$RawArch' (supported: AMD64, ARM64)." }
  }
}

function Install-CompatibleNode {
  $Existing = Find-CompatibleNode
  if ($Existing) {
    return $Existing
  }
  $Arch = Get-NodeBootstrapArch
  $ExpectedSha256 = $NodeBootstrapShasums[$Arch]
  $FolderName = "node-v$NodeBootstrapVersion-win-$Arch"
  $ArchiveName = "$FolderName.zip"
  $ArchiveUrl = "https://nodejs.org/dist/v$NodeBootstrapVersion/$ArchiveName"
  $TargetDir = Join-Path $NodeBootstrapRoot "v$NodeBootstrapVersion"
  $TargetNode = Join-Path $TargetDir "node.exe"
  $ExistingRoot = Get-Item -LiteralPath $NodeBootstrapRoot -Force -ErrorAction SilentlyContinue
  if ($ExistingRoot -and (-not $ExistingRoot.PSIsContainer -or ($ExistingRoot.Attributes -band [System.IO.FileAttributes]::ReparsePoint))) {
    throw "node_bootstrap_root_invalid: $NodeBootstrapRoot must be a real directory"
  }
  if (Test-Path -LiteralPath $TargetDir) {
    throw "node_bootstrap_target_exists: $TargetDir already exists without a compatible node.exe; remove it and rerun install.ps1"
  }
  $ArchivePath = Join-Path ([System.IO.Path]::GetTempPath()) ("rh-node-" + [System.Guid]::NewGuid().ToString("N") + ".zip")
  $StageDir = Join-Path $NodeBootstrapRoot (".staging-" + [System.Guid]::NewGuid().ToString("N"))
  $ProgressPreference = "SilentlyContinue"
  Write-Host "Installing Node $NodeBootstrapVersion ($Arch) for archctx..."
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $ArchiveUrl -OutFile $ArchivePath
    $ActualSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $ArchivePath).Hash.ToLowerInvariant()
    if ($ActualSha256 -cne $ExpectedSha256) {
      throw "node_bootstrap_sha256_mismatch: expected $ExpectedSha256 for $ArchiveName, got $ActualSha256; nothing installed"
    }
    New-Item -ItemType Directory -Force -Path $NodeBootstrapRoot | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($ArchivePath, $StageDir)
    $ExtractedRoot = Join-Path $StageDir $FolderName
    $ExtractedNode = Join-Path $ExtractedRoot "node.exe"
    $ExtractedVersion = Get-NodeVersion $ExtractedNode
    if ($null -eq $ExtractedVersion -or $ExtractedVersion.ToString() -ne $NodeBootstrapVersion) {
      throw "node_bootstrap_version_mismatch: extracted Node reported $ExtractedVersion, expected $NodeBootstrapVersion; nothing installed"
    }
    Move-Item -LiteralPath $ExtractedRoot -Destination $TargetDir
  } finally {
    if (Test-Path -LiteralPath $ArchivePath) { Remove-Item -LiteralPath $ArchivePath -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if (-not (Test-NodeVersionCompatible (Get-NodeVersion $TargetNode))) {
    throw "node_bootstrap_readback_failed: Node $NodeBootstrapVersion installed at $TargetNode, but version readback failed."
  }
  Write-Host "Node $NodeBootstrapVersion installed for archctx at $TargetNode."
  return $TargetNode
}

if ($env:REPO_HARNESS_DRY_RUN -eq "1") {
  Write-Host "DRY RUN: would ensure Bun >= $MinimumBunVersion, ensure Node >= $MinimumNodeVersion and < $MaximumNodeVersion for archctx, install $PackageName@$PackageVersion, and verify rh --version."
  exit 0
}

Add-BunToPath

$BunVersion = Get-BunVersion
if ($null -eq $BunVersion -or $BunVersion -lt $MinimumBunVersion) {
  $BunAction = if ($null -eq $BunVersion) { "Installing" } else { "Upgrading" }
  # What the Bun installer can change, before it runs: the record of a fresh Bun names only what this run created.
  $BunBefore = @{ DirCreated = -not (Test-Path $BunInstall); Path = Get-UserPath; KeyExisted = Test-Path "Registry::$BunUninstallKey" }
  Write-Host "$BunAction Bun runtime $BunBootstrapVersion..."
  & ([scriptblock]::Create((Invoke-RestMethod https://bun.sh/install.ps1))) -Version $BunBootstrapVersion
  Add-BunToPath
  if ($BunAction -eq "Installing") {
    $InstalledBunVersion = Get-BunVersion
    if ($null -eq $InstalledBunVersion -or $InstalledBunVersion.ToString() -ne $BunBootstrapVersion) {
      throw "bun_bootstrap_version_mismatch: the Bun installer gave $InstalledBunVersion, and only $BunBootstrapVersion was measured; no bootstrap record written"
    }
    Write-BunBootstrapRecord $BunBefore
  }
}

$BunVersion = Get-BunVersion
if ($null -eq $BunVersion -or $BunVersion -lt $MinimumBunVersion) {
  $FoundBunVersion = if ($null -eq $BunVersion) { "unknown" } else { $BunVersion.ToString() }
  throw "Bun >= $MinimumBunVersion is required (found: $FoundBunVersion)."
}

$null = Install-CompatibleNode

$PackageSpec = "$PackageName@$PackageVersion"
Write-Host "Installing $PackageSpec with Bun..."
& bun add -g $PackageSpec

Add-BunToPath
if (-not (Test-Command "rh")) {
  throw "rh is not on PATH after installation."
}

$Version = (& rh --version)
if (-not $Version) {
  throw "rh installed, but version readback failed."
}

Write-Host "repo-harness $Version installed."
Write-Host ""
Write-Host "Next:"
Write-Host "  rh install"
Write-Host "  rh init --dry-run"

$PathSep = [System.IO.Path]::PathSeparator
if ("$PathSep$OriginalPath$PathSep" -notlike "*$PathSep$BunBin$PathSep*") {
  Write-Host ""
  Write-Host "To use rh in new shells, add to your PATH:"
  Write-Host "  $BunBin"
}

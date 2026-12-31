$ErrorActionPreference = "Stop"
$PackageVersion = if ($env:REPO_HARNESS_VERSION) { $env:REPO_HARNESS_VERSION } else { "latest" }
$RepoHarnessHome = if ($env:REPO_HARNESS_HOME) { $env:REPO_HARNESS_HOME } else { Join-Path $HOME ".repo-harness" }
# Official Node.js LTS zip for archctx (>=24 <27): kept private under ~/.repo-harness/runtime/node without touching user PATH or registry.
$MinimumNodeVersion = [Version]"24.0.0"
$MaximumNodeVersion = [Version]"27.0.0"
$NodeBootstrapVersion = "24.23.0"
$NodeBootstrapShasums = @{
  "x64" = "7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772"
  "arm64" = "aae1d7736df4a9ba8d29aa4e15690b067f3444d19c1988ffddc9edfa7e9fc348"
}
$NodeBootstrapRoot = Join-Path $RepoHarnessHome "runtime\node"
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


$Base = "https://github.com/aimpact-inc/repo-harness/releases"
if ($PackageVersion -eq "latest") {
  $Url = "$Base/latest/download"
} elseif ($PackageVersion -match '^[0-9]+\.[0-9]+\.[0-9]+$') {
  $Url = "$Base/download/v$PackageVersion"
} else {
  throw "Expected a release version such as 0.46.0"
}
$Cli = "The CLI alone, for a host without Desktop: bun add -g repo-harness; rh install"
if ((Get-NodeBootstrapArch) -ne "x64") { throw "No Desktop archive for Windows on arm64. $Cli" }
$Asset = "repo-harness-desktop-windows-x64.zip"
$Destination = Join-Path $env:LOCALAPPDATA "Programs\Repo Harness"
if ($env:REPO_HARNESS_DRY_RUN -eq "1") {
  Write-Host "DRY RUN: $Url/$Asset -> $Destination"
  return
}
# One release for all downloads, also when a new one appears between them.
if ($PackageVersion -eq "latest") {
  try {
    $Response = (Invoke-WebRequest -UseBasicParsing -Method Head -Uri "$Base/latest").BaseResponse
  } catch {
    throw "Cannot find the latest release: $($_.Exception.Message) Nothing was installed. Run this installer again."
  }
  # Windows PowerShell and PowerShell 7 name the final address differently.
  $Final = if ($Response.ResponseUri) { $Response.ResponseUri } else { $Response.RequestMessage.RequestUri }
  if ("$Final" -notmatch '/v([0-9]+\.[0-9]+\.[0-9]+)$') { throw "Cannot read a release version from $Final. Nothing was installed." }
  $PackageVersion = $Matches[1]
  $Url = "$Base/download/v$PackageVersion"
}
$Work = Join-Path ([IO.Path]::GetTempPath()) ("rh-desktop-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Work | Out-Null
try {
  $Zip = Join-Path $Work $Asset
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$Url/$Asset.sha256" -OutFile "$Zip.sha256"
    Invoke-WebRequest -UseBasicParsing -Uri "$Url/$Asset" -OutFile $Zip
  } catch {
    throw "Cannot download $Asset of release ${PackageVersion}: $($_.Exception.Message) Nothing was installed. Run this installer again. Releases before 0.46.0 have no Desktop archive. $Cli"
  }
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Zip).Hash -ne (Get-Content "$Zip.sha256" -Raw).Trim()) {
    throw "Desktop archive checksum mismatch"
  }
  Expand-Archive -LiteralPath $Zip -DestinationPath $Work
  $Runtime = Join-Path $Work "Repo Harness\rh"
  $env:REPO_HARNESS_NODE_BIN = Install-CompatibleNode
  & "$Runtime\bin\bun.exe" --no-install --no-env-file "$Runtime\desktop\install-host.mjs" $Destination $PackageVersion
  if ($LASTEXITCODE -ne 0) { throw "Desktop integration failed" }
} finally {
  Remove-Item -LiteralPath $Work -Recurse -Force
}

# Build the TinyASR native worker and copy it into runtime\<platform>-<arch>\.
#
# Upstream https://github.com/dkaraush/tinyasr ships the Rust library/C API and
# models, but not this worker wrapper or a Windows build script. The worker
# Cargo project lives in a separate repository; point -WorkerSource at it
# (a directory containing Cargo.toml for tinyasr-worker and its TinyASR
# dependency). The resulting binary is then referenced from DSH config through
# the required absolute `workerPath`.
#
# Example:
#   .\scripts\build-tinyasr-worker.ps1 -WorkerSource <path-to-worker-repo>
#   .\scripts\build-tinyasr-worker.ps1 -WorkerSource <path-to-worker-repo> -OutputDirectory <path-to-worker-repo>\bin
param(
  [string]$WorkerSource = '',
  [string]$Cargo = "$env:USERPROFILE\.cargo\bin\cargo.exe",
  [string]$OutputDirectory = ''
)

$ErrorActionPreference = 'Stop'
$PluginRoot = Split-Path -Parent $PSScriptRoot

if (-not $WorkerSource) {
  # Support both layouts: a `native/` Cargo project beside this script's repo, or
  # this script copied into the root of a standalone worker repository.
  $candidates = @((Join-Path $PluginRoot 'native'), $PluginRoot)
  $found = $candidates | Where-Object { Test-Path (Join-Path $_ 'Cargo.toml') } | Select-Object -First 1
  if ($found) {
    $WorkerSource = $found
  } else {
    throw "Worker source directory not found. Pass -WorkerSource <path> pointing at the Cargo project (Cargo.toml) for tinyasr-worker."
  }
}
$WorkerSource = (Resolve-Path $WorkerSource).Path
if (-not (Test-Path (Join-Path $WorkerSource 'Cargo.toml'))) {
  throw "No Cargo.toml found in WorkerSource: $WorkerSource"
}
if (-not (Test-Path $Cargo)) {
  throw "cargo not found at $Cargo; install Rust or pass -Cargo"
}

Push-Location $WorkerSource
try {
  # Native commands write compiler warnings to stderr; do not let Windows PowerShell
  # promote those lines to terminating errors when $ErrorActionPreference is Stop.
  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Cargo build --release } finally { $ErrorActionPreference = $previousPreference }
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}

$platform = if ($IsWindows -or $env:OS -eq 'Windows_NT') { 'win32' }
  elseif ($IsMacOS) { 'darwin' } else { 'linux' }
$arch = switch ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture) {
  'X64' { 'x64' }
  'Arm64' { 'arm64' }
  'X86' { 'ia32' }
  default { throw "Unsupported architecture: $([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture)" }
}
$exe = if ($platform -eq 'win32') { 'tinyasr-worker.exe' } else { 'tinyasr-worker' }
$source = Join-Path $WorkerSource "target\release\$exe"
if (-not (Test-Path $source)) {
  throw "Built worker not found at $source (expected a binary target named tinyasr-worker in $WorkerSource)"
}

$destinationDir = if ($OutputDirectory) { $OutputDirectory } else { Join-Path $PluginRoot "runtime\$platform-$arch" }
New-Item -ItemType Directory -Force $destinationDir | Out-Null
Copy-Item $source (Join-Path $destinationDir $exe) -Force
$destination = Join-Path $destinationDir $exe
Write-Host "Built $platform-$arch worker: $destination"
Write-Host "Set config.workerPath to this absolute path in the DSH profile."

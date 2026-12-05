package httpapi

import "net/http"

const windowsInstallScriptPath = "/api/worker/install.ps1"

// windowsInstallScript is a PowerShell 5.1+ bootstrap script served publicly at
// GET /api/worker/install.ps1. It installs Node.js LTS and Git for Windows via
// winget when missing, fetches this server's /api/worker/release manifest, runs
// foundry-worker install with the caller's one-time pairing token, and verifies
// status/doctor — all in one double-click (.cmd) or one-line PowerShell run.
const windowsInstallScript = `param(
  [Parameter(Mandatory = $true)]
  [string]$Server,
  [Parameter(Mandatory = $true)]
  [string]$Token,
  [string]$Workspace = "",
  [string]$Proxy = ""
)

$ErrorActionPreference = "Stop"

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor 3072
} catch {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host ""
  Write-Host "[Foundry] Please run this installer as your normal Windows user (NOT Administrator)." -ForegroundColor Red
  Write-Host "[Foundry] Foundry Worker runs as a standard-user sign-in task so credentials and window approval stay scoped to your account." -ForegroundColor Yellow
  exit 1
}

if ($Proxy -and $Proxy.Trim()) {
  $trimmedProxy = $Proxy.Trim()
  $env:FOUNDRY_PROXY = $trimmedProxy
  $env:HTTPS_PROXY = $trimmedProxy
  $env:HTTP_PROXY = $trimmedProxy
}

function Refresh-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $fallbacks = @(
    (Join-Path $env:ProgramFiles "nodejs"),
    (Join-Path $env:ProgramFiles "Git\cmd")
  ) | Where-Object { $_ -and (Test-Path $_) }
  $parts = @()
  foreach ($segment in @($machine, $user, ($fallbacks -join ';'), $env:Path)) {
    if (-not $segment) { continue }
    foreach ($entry in ($segment -split ';')) {
      $clean = $entry.Trim()
      if ($clean -and ($parts -notcontains $clean)) {
        $parts += $clean
      }
    }
  }
  $env:Path = ($parts -join ';')
}

function Ensure-WingetPackage {
  param(
    [string]$Id,
    [string]$Label
  )
  $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
  if (-not $winget) {
    throw "Missing $Label and winget.exe is unavailable. Install $Label manually, then re-run this installer."
  }
  Write-Host "[Foundry] Installing $Label via winget..." -ForegroundColor Cyan
  & $winget.Source install --id $Id -e --source winget --accept-package-agreements --accept-source-agreements
  if ($LASTEXITCODE -ne 0) {
    throw "winget failed to install $Label (exit code $LASTEXITCODE)."
  }
  Refresh-SessionPath
}

function Get-NodeMajor {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { return 0 }
  try {
    $raw = ([string](& $cmd.Source --version 2>$null)).Trim()
    if ($raw -match '^v(\d+)\.') { return [int]$Matches[1] }
  } catch {}
  return 0
}

Refresh-SessionPath

$nodeMajor = Get-NodeMajor
if ($nodeMajor -lt 20) {
  Ensure-WingetPackage -Id "OpenJS.NodeJS.LTS" -Label "Node.js LTS"
  $nodeMajor = Get-NodeMajor
  if ($nodeMajor -lt 20) {
    throw "Node.js 20+ was not found on PATH after installation. Open a new PowerShell window and run again."
  }
}
Write-Host ("[Foundry] Node.js OK (v" + (& node.exe --version).Trim().TrimStart('v') + ")") -ForegroundColor Green

$gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $gitCmd) {
  Ensure-WingetPackage -Id "Git.Git" -Label "Git for Windows"
  $gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
  if (-not $gitCmd) {
    throw "Git for Windows was not found on PATH after installation. Open a new PowerShell window and run again."
  }
}
Write-Host ("[Foundry] Git OK (" + (& $gitCmd.Source --version).Trim() + ")") -ForegroundColor Green

$npxCmd = Get-Command npx.cmd -ErrorAction SilentlyContinue
if (-not $npxCmd) {
  throw "npx.cmd was not found alongside Node.js. Reinstall Node.js LTS and try again."
}

# npm.taobao.org was retired in 2022 and its certificate expired in 2024; every
# request to it fails with CERT_HAS_EXPIRED. npmmirror.com is its announced successor.
function Repair-RetiredNpmRegistry {
  $ErrorActionPreference = "Continue"
  $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $npmCmd) { return }
  $registry = ([string](& $npmCmd.Source config get registry 2>$null)).Trim()
  if ($registry -notmatch '^https?://(registry\.)?npm\.taobao\.org(/|$)') { return }
  $successor = "https://registry.npmmirror.com/"
  Write-Host "[Foundry] npm registry $registry is retired (expired certificate); switching your npm config to its successor $successor" -ForegroundColor Yellow
  & $npmCmd.Source config set registry $successor 2>$null
  $env:npm_config_registry = $successor
}

Repair-RetiredNpmRegistry

$baseUrl = $Server.Trim().TrimEnd('/')
Write-Host "[Foundry] Fetching worker release metadata from $baseUrl..." -ForegroundColor Cyan
$release = Invoke-RestMethod -Uri "$baseUrl/api/worker/release" -Method Get

$npxArgs = @("-y")
if ($release.source -eq "server" -and $release.packages -and $release.packages.Count -gt 0) {
  foreach ($pkg in $release.packages) {
    $pkgUrl = if ($pkg.url) { [string]$pkg.url } else { [string]$pkg.latestUrl }
    if ($pkgUrl.StartsWith("/")) {
      $pkgUrl = "$baseUrl$pkgUrl"
    }
    $npxArgs += @("--package", $pkgUrl)
  }
  $npxArgs += "foundry-worker"
} else {
  $npxArgs += "@bd777/foundry-worker@latest"
}

$npxArgs += @("install", "--server", $baseUrl, "--token", $Token)
if ($Workspace -and $Workspace.Trim()) {
  $npxArgs += @("--workspace", $Workspace.Trim())
}

Write-Host "[Foundry] Installing and pairing Foundry Worker..." -ForegroundColor Cyan
& $npxCmd.Source @npxArgs
if ($LASTEXITCODE -ne 0) {
  throw "foundry-worker install failed (exit code $LASTEXITCODE)."
}

$localWorker = Join-Path $env:USERPROFILE ".foundry\bin\foundry-worker.cmd"
if (Test-Path $localWorker) {
  Write-Host ""
  Write-Host "[Foundry] Checking installed worker status..." -ForegroundColor Cyan
  & $localWorker status
  & $localWorker doctor
}

Write-Host ""
Write-Host "[Foundry] Setup complete! Your Windows device should now appear Online in Foundry." -ForegroundColor Green
Write-Host "[Foundry] You can now install and manage Agent CLIs (Claude Code, Codex, Antigravity) directly in Foundry's Devices page." -ForegroundColor DarkGray
`

func (s *Server) handleWindowsInstallScript(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write([]byte(windowsInstallScript))
}

# SintBot installer for Windows (x64, Windows 10 version 1809 or later). No administrator rights needed.
#   irm <installer address> | iex
#   & ([scriptblock]::Create((irm <installer address>))) -DryRun
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-DryRun]
# PowerShell parses the whole script before any of it runs, including when piped.
# Installs the pinned version with npm into a folder of your own (default
# %USERPROFILE%\.local\share\sintbot, or SINTBOT_INSTALL_DIR), then verifies it.
# Then it registers the background service (a task that starts it whenever you
# sign in) and opens local setup in the browser; -NoService only installs.
param([switch]$DryRun, [switch]$NoService)

function Install-SintBot {
  param([switch]$DryRun, [switch]$NoService)
  $ErrorActionPreference = 'Stop'
  $Version = '1.5.11'
  $MinBuild = 17763

  if ([System.Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'Windows is required.' }
  $build = 0
  try { $build = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop).CurrentBuildNumber }
  catch { $build = [System.Environment]::OSVersion.Version.Build }
  if ($build -lt $MinBuild) { throw 'Windows 10 version 1809 or later is required.' }
  $arch = $null
  try { $arch = [string][System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture } catch { $arch = $null }
  if (-not $arch) {
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($arch -eq 'AMD64') { $arch = 'X64' }
  }
  if ($arch -ne 'X64') { throw 'SintBot for Windows supports x64 only.' }

  $nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $nodeCmd) { throw 'Install Node.js 22 or newer first.' }
  $node = $nodeCmd.Source
  $nodeVersion = (& $node -p 'process.versions.node' | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) { throw 'Node.js did not start.' }
  if ([int]($nodeVersion.Split('.')[0]) -lt 22) { throw 'Node.js 22 or newer is required.' }
  # npm's own script, run by this node: npm.ps1 may be blocked by the execution policy.
  $npmCli = Join-Path (Split-Path -Parent $node) 'node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $npmCli -PathType Leaf)) {
    $npmCmd = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($npmCmd) { $npmCli = Join-Path (Split-Path -Parent $npmCmd.Source) 'node_modules\npm\bin\npm-cli.js' }
  }
  if (-not (Test-Path -LiteralPath $npmCli -PathType Leaf)) { throw 'npm is required.' }

  $prefix = if ($env:SINTBOT_INSTALL_DIR) { $env:SINTBOT_INSTALL_DIR } else { Join-Path $env:USERPROFILE '.local\share\sintbot' }
  if (-not [System.IO.Path]::IsPathRooted($prefix) -or $prefix -notmatch '^([A-Za-z]:\\|\\\\)') {
    throw 'SINTBOT_INSTALL_DIR must be an absolute path.'
  }
  $prefix = [System.IO.Path]::GetFullPath($prefix).TrimEnd('\')
  if ($prefix.Length -le 2 -or [System.IO.Path]::GetPathRoot($prefix).TrimEnd('\') -eq $prefix) {
    throw 'Choose an installation directory, not the root of a drive.'
  }

  Write-Host "Installing SintBot $Version to $prefix"
  if ($DryRun) { Write-Host 'Preview only. No changes made.'; return }

  # Installing over a running SintBot: stop it first, so a task is not left
  # half on the old files and half on the new. It gets its usual time to finish.
  $exe = Join-Path $prefix 'sintbot.cmd'
  $stopped = $false
  # Exit code only. Windows PowerShell turns a native program's error output into
  # a stop when it is redirected under 'Stop', so these calls run under 'Continue'.
  function Invoke-Quiet([string]$File, [string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    & $File @Arguments 2>&1 | Out-Null
    return $LASTEXITCODE
  }
  if (-not $NoService -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
    if ((Invoke-Quiet $exe @('service', 'status')) -eq 0) {
      Write-Host 'SintBot is running. Stopping it for the update.'
      # A version without this command answers with an error: it is then stopped when the service is registered again.
      $stopped = ((Invoke-Quiet $exe @('service', 'stop')) -eq 0)
    }
  }

  & $node $npmCli install '--registry=https://registry.npmjs.org' --global --prefix $prefix `
    --omit=dev --ignore-scripts --no-audit --no-fund "sintbot@$Version"
  if ($LASTEXITCODE -ne 0) {
    if ($stopped) { $null = Invoke-Quiet $exe @('service', 'start') }
    throw 'Package installation failed.'
  }

  # From here a failure leaves a SintBot that was running stopped: say so with the error.
  $left = if ($stopped) { ' SintBot was stopped for this update and has not been started; run the installer again.' } else { '' }
  $root = Join-Path $prefix 'node_modules\sintbot'
  $verify = @'
const path = require('node:path');
const root = process.argv[1];
const pkg = require(path.join(root, 'package.json'));
if (pkg.name !== 'sintbot' || pkg.version !== process.argv[2] || pkg.bin?.sintbot !== 'bin/sintbot-v2.js') {
  throw new Error('Installed package verification failed');
}
require(path.join(root, 'src/agent/privatecore.js'));
require(path.join(root, 'src/platform/feishu.js'));
'@
  & $node -e $verify $root $Version
  if ($LASTEXITCODE -ne 0) { throw "Installed package verification failed.$left" }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Executable verification failed.$left" }
  $reported = (& $exe --version | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $reported -ne $Version) { throw "Executable verification failed.$left" }

  Write-Host ''
  Write-Host "Installed and verified SintBot $Version."
  $quoted = "& '$($exe.Replace("'", "''"))'"
  if ($NoService) {
    Write-Host 'Run it in this window with:'
    Write-Host "  $quoted start --ui"
    Write-Host "Or keep it running in the background with: $quoted service install"
    return
  }

  # The background service: it starts now and whenever you sign in, with local
  # setup (scan with Feishu, or a WeCom or Slack bot) until one is connected.
  & $exe service install
  if ($LASTEXITCODE -ne 0) { throw "The background service could not be registered. Run it in a window instead: $quoted start --ui" }
  $url = 'http://127.0.0.1:4600/'
  # Only a page SintBot serves counts: another program on the port is not opened.
  $ready = $false; $other = $false; $setup = $false
  for ($i = 0; $i -lt 40 -and -not $ready; $i++) {
    Start-Sleep -Seconds 1
    try {
      $page = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2
      if ($page.Content -match 'SintBot') { $ready = $true; $setup = ($page.Content -match '<title>SintBot[^<]*Connect') } else { $other = $true }
    } catch { }
  }
  Write-Host ''
  if ($ready) {
    Start-Process $url
    # An installation that is already connected comes back with its console, not setup.
    if ($setup) { Write-Host "SintBot is running. Finish setup in the browser page that just opened: $url" }
    else { Write-Host "SintBot $Version is running. Its console is open in your browser: $url" }
  } elseif ($other) {
    Write-Host "Another program answers at $url, so SintBot cannot show setup there. Close it, then run: $quoted service restart"
  } else {
    Write-Host "SintBot is starting. Open $url in your browser in a moment to finish setup."
  }
  Write-Host 'Guide: https://sintbot.com/guide/install/'
}

try {
  Install-SintBot -DryRun:$DryRun -NoService:$NoService
} catch {
  [Console]::Error.WriteLine("SintBot: $($_.Exception.Message)")
  # Run as a file: report failure through the exit code. Piped into iex: keep the window open.
  if ($PSCommandPath) { exit 1 }
}

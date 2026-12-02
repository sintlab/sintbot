# SintBot installer for Windows (x64, Windows 10 version 1809 or later). No administrator rights needed.
#   irm <installer address> | iex
#   & ([scriptblock]::Create((irm <installer address>))) -DryRun
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-DryRun]
# PowerShell parses the whole script before any of it runs, including when piped.
# Installs the pinned version with npm into a folder of your own (default
# %USERPROFILE%\.local\share\sintbot, or SINTBOT_INSTALL_DIR), then verifies it.
# It runs on Node.js 22 or newer: the copy in that folder, else the one on PATH.
# Without one it downloads the official Node.js (pinned version and checksum)
# into that folder; the system Node.js and PATH are not changed.
# Then it registers the background service (a task that starts it whenever you
# sign in) and opens local setup in the browser; -NoService only installs.
param([switch]$DryRun, [switch]$NoService)

function Install-SintBot {
  param([switch]$DryRun, [switch]$NoService)
  $ErrorActionPreference = 'Stop'
  $Version = '1.5.12'
  $NodeVersion = '22.23.5'
  $NodeSha256 = '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3'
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

  # Exit code only. Windows PowerShell turns a native program's error output into
  # a stop when it is redirected under 'Stop', so these calls run under 'Continue'.
  function Invoke-Quiet([string]$File, [string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    & $File @Arguments 2>&1 | Out-Null
    return $LASTEXITCODE
  }
  # The major version of a node.exe, or 0 when it does not start.
  function Get-NodeMajor([string]$File) {
    $ErrorActionPreference = 'Continue'
    $text = ''
    try { $text = (& $File -p 'process.versions.node' 2>$null | Out-String).Trim() } catch { return 0 }
    if ($LASTEXITCODE -ne 0 -or $text -notmatch '^\d+\.') { return 0 }
    return [int]($text.Split('.')[0])
  }
  # The official Node.js for Windows x64, unpacked into the installation folder:
  # node.exe, the npm and npx launchers and node_modules\npm. Nothing else in the
  # folder is written, and node.exe goes last: a run that was cut short leaves no
  # node.exe that a later run would take for a whole one.
  function Install-NodeRuntime([string]$Target) {
    $name = "node-v$NodeVersion-win-x64"
    $urls = @(
      "https://nodejs.org/dist/v$NodeVersion/$name.zip",
      "https://npmmirror.com/mirrors/node/v$NodeVersion/$name.zip"
    )
    $work = Join-Path $env:TEMP ('sintbot-node-' + [System.Guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $work
    try {
      # Windows PowerShell 5.1 may not offer TLS 1.2 by default, and its progress bar slows a download many times over.
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      $zip = Join-Path $work "$name.zip"
      $good = $false
      # curl.exe comes with Windows 10 1809. It gives up a connection that stalls,
      # so the next address gets its turn; Invoke-WebRequest alone can wait for ever.
      $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
      foreach ($url in $urls) {
        if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
        $fetched = $false
        if (Test-Path -LiteralPath $curl -PathType Leaf) {
          try { $fetched = ((Invoke-Quiet $curl @('-fsSL', '--connect-timeout', '20', '--speed-limit', '10240', '--speed-time', '30', '--max-time', '1200', '-o', $zip, $url)) -eq 0) } catch { $fetched = $false }
        } else {
          $progress = $ProgressPreference
          try {
            $ProgressPreference = 'SilentlyContinue'
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip -TimeoutSec 60
            $fetched = $true
          } catch {
            $fetched = $false
          } finally {
            $ProgressPreference = $progress
          }
        }
        if (-not $fetched) { Write-Host "Download from $url failed."; continue }
        if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -eq $NodeSha256) { $good = $true; break }
        Write-Host "The file from $url does not match the expected checksum. It is not used."
      }
      if (-not $good) {
        throw "Node.js $NodeVersion could not be downloaded. Install Node.js 22 or newer yourself, then run the installer again."
      }

      # tar.exe comes with Windows 10 1809 and unpacks far faster than Expand-Archive.
      $out = Join-Path $work 'unpacked'
      $null = New-Item -ItemType Directory -Path $out
      $unpacked = $false
      $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
      if (Test-Path -LiteralPath $tar -PathType Leaf) {
        try { $unpacked = ((Invoke-Quiet $tar @('-xf', $zip, '-C', $out)) -eq 0) } catch { $unpacked = $false }
      }
      $src = Join-Path $out $name
      if (-not $unpacked -or -not (Test-Path -LiteralPath (Join-Path $src 'node.exe') -PathType Leaf)) {
        Remove-Item -LiteralPath $out -Recurse -Force
        $null = New-Item -ItemType Directory -Path $out
        $progress = $ProgressPreference
        try {
          $ProgressPreference = 'SilentlyContinue'
          Expand-Archive -LiteralPath $zip -DestinationPath $out -Force
        } finally {
          $ProgressPreference = $progress
        }
      }
      if (-not (Test-Path -LiteralPath (Join-Path $src 'node.exe') -PathType Leaf)) { throw 'The Node.js download could not be unpacked.' }

      # Under node_modules only npm is replaced; of the files at the top only node.exe and the launchers are copied.
      try {
        if (-not (Test-Path -LiteralPath $Target -PathType Container)) { $null = New-Item -ItemType Directory -Path $Target -Force }
        $modules = Join-Path $Target 'node_modules'
        if (-not (Test-Path -LiteralPath $modules -PathType Container)) { $null = New-Item -ItemType Directory -Path $modules }
        $npmDir = Join-Path $modules 'npm'
        if (Test-Path -LiteralPath $npmDir) { Remove-Item -LiteralPath $npmDir -Recurse -Force }
        Copy-Item -LiteralPath (Join-Path $src 'node_modules\npm') -Destination $npmDir -Recurse -Force
        foreach ($item in (Get-ChildItem -LiteralPath $src -Force | Sort-Object { $_.Name -eq 'node.exe' })) {
          if ($item.PSIsContainer -or $item.Name -notmatch '^(node\.exe|np[mx](\.cmd|\.ps1)?)$') { continue }
          Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $Target $item.Name) -Force
        }
      } catch {
        throw "Node.js could not be placed in ${Target}: $($_.Exception.Message)"
      }
    } finally {
      Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  $prefix = if ($env:SINTBOT_INSTALL_DIR) { $env:SINTBOT_INSTALL_DIR } else { Join-Path $env:USERPROFILE '.local\share\sintbot' }
  if (-not [System.IO.Path]::IsPathRooted($prefix) -or $prefix -notmatch '^([A-Za-z]:\\|\\\\)') {
    throw 'SINTBOT_INSTALL_DIR must be an absolute path.'
  }
  $prefix = [System.IO.Path]::GetFullPath($prefix).TrimEnd('\')
  if ($prefix.Length -le 2 -or [System.IO.Path]::GetPathRoot($prefix).TrimEnd('\') -eq $prefix) {
    throw 'Choose an installation directory, not the root of a drive.'
  }

  # Node.js 22 or newer: SintBot's own copy in the folder first (put there by this
  # installer or the desktop installer), then the one on PATH. A good one is not
  # replaced. A copy in the folder that is too old or has no npm is downloaded
  # again, PATH is not used instead: the sintbot.cmd next to it runs that node.exe.
  $node = $null
  $ownNode = Join-Path $prefix 'node.exe'
  $ownNpm = Join-Path $prefix 'node_modules\npm\bin\npm-cli.js'
  $ownThere = Test-Path -LiteralPath $ownNode -PathType Leaf
  if ($ownThere -and (Get-NodeMajor $ownNode) -ge 22 -and (Test-Path -LiteralPath $ownNpm -PathType Leaf)) { $node = $ownNode }
  $why = 'Node.js 22 or newer was not found.'
  if ($ownThere -and -not $node) { $why = "The Node.js in $prefix is too old or incomplete." }
  if (-not $node -and -not $ownThere) {
    $nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCmd -and (Get-NodeMajor $nodeCmd.Source) -ge 22) { $node = $nodeCmd.Source }
  }

  Write-Host "Installing SintBot $Version to $prefix"
  if (-not $node) {
    if ($DryRun) {
      Write-Host "$why Node.js $NodeVersion would be downloaded into $prefix."
      Write-Host 'Preview only. No changes made.'
      return
    }
    Write-Host "$why Downloading Node.js $NodeVersion into $prefix (about 35 MB)..."
    Install-NodeRuntime $prefix
    $node = $ownNode
    if ((Get-NodeMajor $node) -lt 22) { throw "The downloaded Node.js did not start. Install Node.js 22 or newer yourself, then run the installer again." }
  }
  # npm's own script, run by this node: npm.ps1 may be blocked by the execution policy.
  $npmCli = Join-Path (Split-Path -Parent $node) 'node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $npmCli -PathType Leaf)) {
    $npmCmd = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($npmCmd) { $npmCli = Join-Path (Split-Path -Parent $npmCmd.Source) 'node_modules\npm\bin\npm-cli.js' }
  }
  if (-not (Test-Path -LiteralPath $npmCli -PathType Leaf)) { throw 'npm is required.' }

  if ($DryRun) { Write-Host 'Preview only. No changes made.'; return }

  # Installing over a running SintBot: stop it first, so a task is not left
  # half on the old files and half on the new. It gets its usual time to finish.
  $exe = Join-Path $prefix 'sintbot.cmd'
  $stopped = $false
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

# ======================================================================
# -- setup.ps1 - ONE command for Windows, every day the same
# ======================================================================
#
#   scripts\setup.cmd             check -> list what is missing -> install on ONE yes for the list -> start the tool
#                                 (into this project, except the test browser: Playwright's cache in the user's folder)
#   scripts\setup.cmd --check     look only (installs nothing)
#   scripts\setup.cmd --yes       install what is missing without asking
#
# (setup.cmd only runs this file with the execution policy bypassed for this one process, so nobody has to
# change a machine-wide PowerShell setting first.)
#
# This file has ONE job: make sure a Node.js new enough to run scripts\setup.mjs exists, because a Node
# script cannot install the Node it runs on. Everything after that is setup.mjs, shared with macOS.
#
# Node, in this order: a new enough one on PATH (used as it is) -> this project's own runtime (.node-runtime,
# from an earlier run) -> the official Node.js 24 LTS zip unpacked into .node-runtime. Never winget and never a
# system install: what this script installs stays inside the project, so "no administrator rights" holds on
# every machine and nothing another project relies on changes. The zip's SHA256 is checked against
# nodejs.org's own list - that guards against a truncated or corrupted download; authenticity rests on HTTPS.
#
# PREPARED, NOT YET VERIFIED on a real Windows machine - until a colleague runs it there (CLAUDE.md, Gates).

$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
  $PSNativeCommandUseErrorActionPreference = $false
}
# Windows PowerShell 5.1 can default to TLS 1.0/1.1, which nodejs.org refuses - every download below would
# fail with a connection error that names nothing useful.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
# Windows PowerShell 5.1 redraws a progress bar for every chunk Invoke-WebRequest reads and every file
# Expand-Archive writes, which makes the Node download and unpack many times slower - long enough to read
# as a hang. The script prints its own one-line status instead.
$ProgressPreference = "SilentlyContinue"
Set-Location (Join-Path $PSScriptRoot "..")   # project root

function Green($m)  { Write-Host $m -ForegroundColor Green }
function Yellow($m) { Write-Host $m -ForegroundColor Yellow }
function Red($m)    { Write-Host $m -ForegroundColor Red }

# The floor is package.json "engines.node".
$NeedNode = 24
try {
  $eng = (Get-Content package.json -Raw | ConvertFrom-Json).engines.node
  if ($eng -match '(\d+)') { $NeedNode = [int]$Matches[1] }
} catch { }
$Runtime = Join-Path (Get-Location) ".node-runtime"
$Check = $args -contains "--check"
$Yes = $args -contains "--yes"
$Ask = $args -contains "--ask"

function NodeOk {
  try {
    $v = (node -v) 2>$null
    if (-not $v) { return $false }
    return ([int]($v.TrimStart('v').Split('.')[0]) -ge $NeedNode)
  } catch { return $false }
}

Write-Host ""
Write-Host "RLM QA Tool - setup" -ForegroundColor White

if (-not (NodeOk) -and (Test-Path (Join-Path $Runtime "node.exe"))) {
  $env:Path = "$Runtime;$env:Path"   # this project's own Node, from an earlier run
}

if (-not (NodeOk)) {
  Yellow "Node.js $NeedNode+ is not installed."
  if ($Check) { Red "  x Node.js $NeedNode+ - missing. Run the same command without --check - it installs it"; exit 1 }
  if (-not $Yes) {
    # No terminal is not consent - the same rule setup.mjs follows.
    if ([Console]::IsInputRedirected -and -not $Ask) { Red "  no terminal to answer in, so nothing was installed - run it in a terminal, or add --yes"; exit 1 }
    $answer = Read-Host "  Install Node.js $NeedNode into this project (.node-runtime - nothing global, no administrator rights)? [Y/n]"
    if ($answer -match '^[nN]') { Yellow "Nothing installed. When ready: scripts\setup.cmd"; exit 0 }
  }
  if (-not (NodeOk)) {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
    $base = "https://nodejs.org/dist/latest-v24.x"
    Write-Host "  downloading Node.js 24 LTS (win-$arch) into .node-runtime - no administrator rights needed..."
    try {
      $sums = (Invoke-WebRequest -UseBasicParsing "$base/SHASUMS256.txt").Content -split "`n"
    } catch { Red "cannot reach nodejs.org - check the network / VPN, then run the same command again"; exit 1 }
    $line = $sums | Where-Object { $_ -match "node-v[0-9.]+-win-$arch\.zip$" } | Select-Object -First 1
    if (-not $line) { Red "no Node.js 24 build for win-$arch on nodejs.org - install it from https://nodejs.org"; exit 1 }
    $want, $file = ($line.Trim() -split "\s+")
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("rlm-node-" + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
      Invoke-WebRequest -UseBasicParsing "$base/$file" -OutFile (Join-Path $tmp $file)
    } catch { Red "download failed - run the same command again"; Remove-Item -Recurse -Force $tmp; exit 1 }
    $got = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $file)).Hash.ToLower()
    if ($got -ne $want.ToLower()) { Red "the Node.js download does not match nodejs.org's SHA256 - nothing installed; run the same command again"; Remove-Item -Recurse -Force $tmp; exit 1 }
    Expand-Archive (Join-Path $tmp $file) -DestinationPath $tmp -Force
    if (Test-Path $Runtime) { Remove-Item -Recurse -Force $Runtime }
    Move-Item (Join-Path $tmp ($file -replace '\.zip$', '')) $Runtime
    Remove-Item -Recurse -Force $tmp
    $env:Path = "$Runtime;$env:Path"
  }
  if (-not (NodeOk)) { Red "Node.js is still not usable - open a new PowerShell and run the same command again"; exit 1 }
}
Green ("  OK Node.js " + (node -v))

& node scripts/setup.mjs @args
exit $LASTEXITCODE

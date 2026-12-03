# Repeat the export-estimate QA rows (run.mjs beside this file) on the commit this worktree has checked out, with no agent:
# build the page as a release build serves it, stage the shell with the slow-PC shim under the lane's own identity, run the
# rows in the real app, and leave a verdict. It starts the real app and builds into the shared cargo target, so run it
# INSIDE the real-app slot (it queues behind any other real-app run):
#
#   python <wiki>\scripts\dispatch.py slot real-app --item <item> --wait 240 -- powershell -NoProfile -ExecutionPolicy Bypass -File <worktree>\e2e\desktop\export\estimate\rerun.ps1 -Rows stall,shortstall,nearstall,heavy
#
# The verdict lands in <worktree>\reports\qa\export\estimate\<Label>-<time>\verdict.json: PASS is "verdict": "PASS", with every
# row "PASS". The exit code is 0 on PASS, 1 on FAIL, 2 when the page or the shell could not be built (then nothing ran).
# README.md has the rest.
#
# -PageSource <worktree> builds the page from another worktree (a commit that does not carry this lane, such as an older
# staging); the shell is still built from this worktree, so both must have the same src-tauri. -WebviewDir <folder> runs every
# row on that one web view folder (its history goes from row to row and stays after the run) instead of a fresh one per row.
param(
  [string[]]$Rows = @('stall', 'shortstall', 'nearstall', 'heavy'),
  [string]$Label = 'rerun',
  [string]$PageSource = '',
  [string]$WebviewDir = ''
)
$ErrorActionPreference = 'Continue'
# -Rows a,b arrives as one string through -File and as a list through &: either way the lane gets "a,b".
$rowList = ($Rows | ForEach-Object { $_ -split ',' } | Where-Object { $_ }) -join ','
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path
Set-Location $root

$models = @(Get-ChildItem env: | Where-Object { $_.Name -match 'AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC' } | ForEach-Object { $_.Name })
# No model key reaches the app: the variables go from this script's environment (their names are printed, never their values).
foreach ($name in $models) { Remove-Item -LiteralPath "env:$name" }
if ($models.Count -gt 0) { Write-Output "left out of the run's environment: $($models -join ', ')" }
if (-not $env:CARGO_TARGET_DIR) {
  $lab = if ($env:ARTDADDY_LAB_DIR) { $env:ARTDADDY_LAB_DIR } else { Join-Path $HOME 'artdaddy-lab' }
  if (Test-Path (Join-Path $lab 'cargo-target')) { $env:CARGO_TARGET_DIR = Join-Path $lab 'cargo-target' }
}
$source = if ($PageSource) { (Resolve-Path $PageSource).Path } else { $root }
$work = Join-Path $root 'reports\qa\export\estimate\work'
New-Item -ItemType Directory -Force $work | Out-Null
foreach ($x in 'dist', 'shell') { if (Test-Path (Join-Path $work $x)) { Remove-Item -LiteralPath (Join-Path $work $x) -Recurse -Force } }
Write-Output "rows $rowList; lane and shell from $root at $(git rev-parse HEAD) (changes: $((git status --short --untracked-files=no) -join ' ; ')); page from $source at $(git -C $source rev-parse HEAD); cargo target $env:CARGO_TARGET_DIR"

node e2e/desktop/export/estimate/run.mjs build-page --source $source --out (Join-Path $work 'dist')
if ($LASTEXITCODE -ne 0) { Write-Output 'the page did not build'; exit 2 }
node e2e/desktop/export/estimate/run.mjs stage-shell --out (Join-Path $work 'shell')
if ($LASTEXITCODE -ne 0) { Write-Output 'the shell did not build'; exit 2 }
$lane = @('--experimental-websocket', 'e2e/desktop/export/estimate/run.mjs', 'run', '--label', $Label, '--dist', (Join-Path $work 'dist'), '--shell', (Join-Path $work 'shell'), '--rows', $rowList)
if ($WebviewDir) { $lane += @('--profile', $WebviewDir) }
node @lane
$code = $LASTEXITCODE

# What a run leaves that is big goes: the built page, the staged shell (a copy, and links to src-tauri\binaries), the made
# clips, the exported files and the web view folders it made. The reports stay (report.json, verdict.json, the looks, the
# screenshots, the app's logs, and the slow-PC shim's own log of every ffmpeg it ran: what it was told and when).
$estimate = Join-Path $root 'reports\qa\export\estimate'
$run = Get-ChildItem $estimate -Directory -Filter "$Label-*" | Sort-Object Name | Select-Object -Last 1
$shimLogs = Join-Path $work 'shell\slowpc\logs'
if ($run -and (Test-Path $shimLogs)) { Copy-Item -LiteralPath $shimLogs -Destination (Join-Path $run.FullName 'shim-logs') -Recurse }
foreach ($x in (Join-Path $work 'dist'), (Join-Path $work 'shell'), (Join-Path $estimate 'fixtures')) { if (Test-Path $x) { Remove-Item -LiteralPath $x -Recurse -Force } }
# The test identity's own app folder (its logs, caches and export journal; the app has quit): its log goes with the report.
$identity = Join-Path $env:LOCALAPPDATA 'com.artdaddy.qa.estimate'
if (Test-Path $identity) {
  if ($run -and (Test-Path (Join-Path $identity 'logs\artdaddy.log'))) { Copy-Item (Join-Path $identity 'logs\artdaddy.log') (Join-Path $run.FullName 'artdaddy.log') }
  Remove-Item -LiteralPath $identity -Recurse -Force
}
if ($run) {
  Get-ChildItem $run.FullName -Directory | Where-Object { $_.Name -in 'out', 'webview', 'journal-before' -or $_.Name -like 'profile-*' } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
  $verdict = Join-Path $run.FullName 'verdict.json'
  if (Test-Path $verdict) { Get-Content $verdict }
}
exit $code

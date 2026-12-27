<#
.SYNOPSIS
  The nightly timing run on the lab PC: build the app, run every timed test a few times, compare the times with
  e2e/timing-budgets.json and write a short report.

.DESCRIPTION
  1. -Refresh first moves this checkout to the newest origin/staging (only when no tracked file is changed: a changed
     checkout, or one that cannot move, is not the candidate, so nothing is timed and the report says NOT RUN), and
     runs npm ci when package-lock.json changed or node_modules is not what it says (a night whose install failed left
     the previous packages, and the lock alone would not say so). npm takes what it can from its cache and the rest
     from the registry. The working node_modules is moved aside first and put back when npm cannot finish (any npm
     failure but one to get a package is also a problem); a good install deletes the copy.
     Then, with or without -Refresh, node_modules is compared with package-lock.json (timingBudgets.mjs packages):
     when any package differs, nothing is timed, and the report says NOT RUN with the packages that differ, since a
     time taken on other packages is not the candidate's time.
     Then -Refresh, unless -SkipDesktop, runs scripts/fetch-sidecars.mjs: the build the desktop lanes time bundles
     sidecars git does not hold, and a newer staging can need new ones. It skips what is staged at its pin; when it
     fails, the desktop lanes are not run.
     When the move changes this file, its new copy runs the rest of the night, in the same report folder, so a fix to
     it takes effect the night it is pulled. The new copy goes on from the move and never moves the checkout again;
     when it ends with no report, this copy writes one, NOT RUN, and says so.
  2. -ReadyCheck names a gate script that must print READY: a time taken on a busy or battery-powered PC is noise.
  3. Desktop lanes (the timed e2e/desktop/*.desktop.mjs). They start the real app, so the script belongs inside the
     real-app slot (qa skill rule 8; see the examples); -LockFile also takes the older lock file, for a run that
     cannot use the slot. Checks that MCP port 19787, the page's port and the app itself are free (an installed
     ArtDaddy would receive the lanes' calls), finds an Edge WebDriver matching WebView2 (edgeDriver.ps1), builds the
     dev app (cargo build, debug: it loads its page from vite) under the lanes' own identifier and sign-in link scheme
     (e2e/desktop/timing/identity.mjs through TAURI_CONFIG; qa skill rule 12: a build with the shipped identity takes
     over the owner's artdaddy:// sign-in link), starts the stand-in service (standInServer.mjs on -ServicePort: it
     answers the app's build check and refuses everything else, so nothing can reach a real server or a model), serves
     the page where that identity's devUrl points, with the sign-in bypass, runs the lanes -Runs times, stops what it
     started, and reports a problem if the artdaddy:// link changed meanwhile.
  4. Browser lane (the timed e2e/ui specs): Playwright starts its own page server; no lock. @playwright/test is not in
     package.json, so right after step 1 it is installed the way CI installs it: the version CI pins in
     .github/workflows/ci.yml (npm i --no-save) and the browsers CI installs there, each only when missing. The
     package comes from the npm cache, else the registry, else three tarballs of that version in -PackageDir
     (playwright-test-, playwright- and playwright-core-<version>.tgz, made with npm pack; by default
     %LOCALAPPDATA%\ArtDaddyQa\packages\playwright-<version>). When none works, the lane is not run and the report
     says why. The lane runs once a night, whatever -Runs says, in Chromium only (CI runs it in WebKit too): a Chromium
     round took 43 minutes on the lab PC on 19 Dec 2026, 20 Dec's was stopped unfinished at the old 60-minute limit
     for the whole lane, and nothing else heavy may run while the lanes measure.
     Each spec runs under its own time limit (e2e/timing-spec-limits.json): one over it is stopped and the lane goes on
     with the specs after it, and the lane stops at its own limit (timingBudgets.mjs says how). -Calibrate still runs
     it -Runs times, since a budget needs 3 measurements.
  5. Compares with the budgets and writes <ReportRoot>\<date_time>\report.txt (also latest.txt and the console), with
     results.jsonl, results.runs.jsonl (what ran and what did not; the lanes and this script write it) and run.log
     beside it. Line 1 says PASS, FAIL or NOT RUN; line 2 is the verdict with its reasons.
  Exit 0 only on PASS: every budgeted wait measured within its budget, and every lane and test run to its end; 1 on
  FAIL or NOT RUN.

  -EndBy (else ARTDADDY_NIGHTLY_END_BY) is the time the run must have ended by, its report written: the lab's task
  gives the end of its time limit less a margin, since a run the task stops writes no report at all. The lanes end 5
  minutes before it, which keeps the time to stop them, compare and write the report. From then on nothing begins (the
  refresh, Playwright's install, the wait for the lock, the build, a desktop run, a browser spec) and a lane running
  then is stopped; the report says NOT RUN or STOPPED for each, so the verdict cannot be PASS. A step begun before
  then is not cut short (npm ci, cargo build): the 5 minutes and the task's margin are for that. An end time that is
  not a time stops the run, NOT RUN; with none, the run has no end time.

  -Calibrate gives each timed wait that has no budget one (the median of -Runs runs plus 20%) instead of only
  comparing; it never changes a budget that exists (scripts/qa/timingBudgets.mjs says why).

.EXAMPLE
  python <wiki>\scripts\dispatch.py slot real-app --item <item> -- powershell -NoProfile -ExecutionPolicy Bypass -File scripts\qa\nightlyTiming.ps1 -Runs 3 -ReadyCheck <gate script>

.EXAMPLE
  # Daily at 02:00 as the signed-in user (the app needs a desktop), from a checkout kept for this run, in the slot:
  $a = New-ScheduledTaskAction -Execute python.exe -WorkingDirectory <checkout> -Argument '<wiki>\scripts\dispatch.py slot real-app --item nightly-timing --wait 120 -- powershell.exe -NoProfile -ExecutionPolicy Bypass -File <checkout>\scripts\qa\nightlyTiming.ps1 -Refresh -ReadyCheck <gate script>'
  Register-ScheduledTask -TaskName 'ArtDaddy nightly timing' -Action $a -Trigger (New-ScheduledTaskTrigger -Daily -At 02:00) -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 3) -MultipleInstances IgnoreNew)
  # A script the task starts sets ARTDADDY_NIGHTLY_END_BY to the task's start plus those 3 hours, less a margin, before
  # the slot: then the night ends with its report even when the slot or the lanes take longer than the task allows.
#>
param(
  [ValidateRange(1, 20)][int]$Runs = 3,
  [string]$LockFile = $env:ARTDADDY_REAL_APP_LOCK,
  [ValidateRange(0, 600)][int]$LockWaitMinutes = 30,
  [string]$ReadyCheck = $env:ARTDADDY_LAB_READY,
  [string]$CargoTargetDir = $env:CARGO_TARGET_DIR,
  [string]$EdgeDriver = $env:MSEDGEDRIVER,
  [ValidateRange(1024, 65535)][int]$ServicePort = 8790,
  [string]$ReportRoot = '',
  [string]$PackageDir = '',
  [string]$EndBy = $env:ARTDADDY_NIGHTLY_END_BY,
  [switch]$Refresh,
  [switch]$SkipBrowser,
  [switch]$SkipDesktop,
  [switch]$Calibrate
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $ReportRoot) { $ReportRoot = Join-Path $repo 'reports\qa\timing' }
# A new copy of this script, started by the copy that moved the checkout (below), writes into that copy's folder.
$restarted = "$env:ARTDADDY_NIGHTLY_RESTARTED".Trim()
$outDir = if ($restarted) { $restarted } else { Join-Path $ReportRoot (Get-Date -Format 'yyyy-MM-dd_HHmm') }
# This file as this run began, to tell whether the move changed it.
$selfHash = (Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$log = Join-Path $outDir 'run.log'
$results = Join-Path $outDir 'results.jsonl'
# What did not run and what went wrong, beside the results: timingBudgets.mjs run writes each test's run there, this
# script each lane it does not run and each problem, and compare judges all of it with the times.
$runsFile = Join-Path $outDir 'results.runs.jsonl'
$utf8 = New-Object System.Text.UTF8Encoding($false)
# Problems that could not be written to the runs file: the report lists them and the run fails.
$unrecorded = New-Object System.Collections.Generic.List[string]
$runSummary = New-Object System.Collections.Generic.List[string]

function Write-Log([string]$Text) {
  $line = '[{0:HH:mm:ss}] {1}' -f (Get-Date), $Text
  Write-Host $line
  [System.IO.File]::AppendAllText($log, $line + [Environment]::NewLine, $utf8)
}

# Runs a program with its output (both streams) in the log; returns its exit code and its lines.
function Invoke-Native([string]$Exe, [string[]]$Arguments) {
  if (-not (Get-Command $Exe -ErrorAction SilentlyContinue)) { throw "$Exe is not installed or not on PATH" }
  $lines = New-Object System.Collections.Generic.List[string]
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Exe @Arguments 2>&1 | ForEach-Object {
      $text = "$_"
      $lines.Add($text)
      Write-Log "  $text"
    }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $saved
  }
  return @{ Code = $code; Lines = $lines }
}

function Add-RunRecord([System.Collections.IDictionary]$Record) {
  $Record['at'] = Get-Date -Format o
  [System.IO.File]::AppendAllText($runsFile, ($Record | ConvertTo-Json -Compress -Depth 4) + "`n", $utf8)
}

# A lane (browser, desktop or all) that is not run, and why: the verdict says NOT RUN or FAIL and names it.
function Add-LaneRecord([string]$Lane, [string]$Why, [string[]]$Details = @()) {
  Write-Log "NOT RUN, $(if ($Lane -eq 'all') { 'all lanes' } else { "the $Lane lane" }): $Why"
  $record = [ordered]@{ type = 'lane'; lane = $Lane; ran = $false; why = $Why }
  if ($Details.Count) { $record['details'] = @($Details) }
  try { Add-RunRecord $record } catch { $unrecorded.Add("$Lane lane not run: $Why ($runsFile could not be written: $($_.Exception.Message))") }
}

# Anything else the run met that a person must look at: it fails the verdict.
function Add-Problem([string]$Why) {
  Write-Log "problem: $Why"
  try { Add-RunRecord ([ordered]@{ type = 'problem'; why = $Why }) } catch { $unrecorded.Add("$Why ($runsFile could not be written: $($_.Exception.Message))") }
}

# The time the run must have ended by, its report written (-EndBy), and the lanes' end, $reserveMinutes before it: from
# the lanes' end on nothing begins, which keeps the reserve for stopping what runs, the compare and the report.
$reserveMinutes = 5
$endAt = $null
$lanesEnd = $null
$badEnd = $null
if ("$EndBy".Trim()) {
  $parsed = [DateTimeOffset]::MinValue
  if ([DateTimeOffset]::TryParse("$EndBy".Trim(), [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$parsed)) {
    $endAt = $parsed.ToLocalTime()
    $lanesEnd = $endAt.AddMinutes(-$reserveMinutes)
  } else {
    $badEnd = "the end time given (-EndBy or ARTDADDY_NIGHTLY_END_BY) is not a time: $EndBy"
  }
}

# The time now, for the end time. A test sets ARTDADDY_NIGHTLY_CLOCK to a file holding a time, which its stand-ins
# move, to try a night's end in seconds; the lab never sets it.
function Get-Now {
  if ($env:ARTDADDY_NIGHTLY_CLOCK) {
    $text = [System.IO.File]::ReadAllText($env:ARTDADDY_NIGHTLY_CLOCK).Trim()
    return [DateTimeOffset]::Parse($text, [Globalization.CultureInfo]::InvariantCulture).ToLocalTime()
  }
  return [DateTimeOffset]::Now
}

# Why nothing more may begin, or $null while there is time.
function Get-TimeUp {
  if ($null -eq $lanesEnd) { return $null }
  $now = Get-Now
  if ($now -lt $lanesEnd) { return $null }
  $hhmm = { param($Time) $Time.ToString('HH:mm', [Globalization.CultureInfo]::InvariantCulture) }
  return "not begun: it was $(& $hhmm $now), and the lanes had to end by $(& $hhmm $lanesEnd) " +
    "(the run ends by $(& $hhmm $endAt), its last $reserveMinutes minutes kept for the report)"
}

# Throws why when nothing more may begin.
function Assert-TimeLeft {
  $late = Get-TimeUp
  if ($late) { throw $late }
}

# Past the lanes' end, the lanes still to run are written NOT RUN with the time, and the run goes on to its report.
function Stop-AtEndTime {
  if ($script:stopped -or ($script:SkipDesktop -and $script:SkipBrowser)) { return }
  $late = Get-TimeUp
  if (-not $late) { return }
  $lane = if ($script:SkipDesktop) { 'browser' } elseif ($script:SkipBrowser) { 'desktop' } else { 'all' }
  Add-LaneRecord $lane $late
  $script:SkipDesktop = $true
  $script:SkipBrowser = $true
  $script:stopped = $true
}

function Invoke-Timing([string[]]$Arguments) {
  # The lanes end at the lanes' end; timingBudgets.mjs reads the PC's clock, so it gets that time on the PC's clock.
  if ($null -ne $lanesEnd) { $Arguments += @('--end-by', [DateTimeOffset]::Now.Add($lanesEnd.Subtract((Get-Now))).ToString('o')) }
  $run = Invoke-Native 'node' (@((Join-Path $repo 'scripts\qa\timingBudgets.mjs')) + $Arguments)
  foreach ($line in $run.Lines) {
    if ($line -match '^(Timed runs:|  ADDED|  KEPT|  SKIPPED|Wrote |No budget added)') { $runSummary.Add($line) }
  }
  # 1 is a test that failed or a lane that could not run, which run wrote into the runs file; anything else is the script.
  if ($run.Code -ne 0 -and $run.Code -ne 1) { Add-Problem "timingBudgets $($Arguments[0]) --lanes $($Arguments[2]) exited $($run.Code)" }
}

# Whether node_modules is what package-lock.json says (timingBudgets.mjs packages: exit 0 yes, 3 no or it cannot tell,
# anything else the script failed). With -Results a no is written into the runs file for all lanes, with the list.
function Test-Packages([string]$Results = '') {
  $arguments = @((Join-Path $repo 'scripts\qa\timingBudgets.mjs'), 'packages')
  if ($Results) { $arguments += @('--results', $Results) }
  return Invoke-Native 'node' $arguments
}

function Get-ListenerPid([int]$Port) {
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) { return $listener.OwningProcess }
  return $null
}

function Stop-Tree([int]$ProcessId) {
  & taskkill.exe /PID $ProcessId /T /F 2>&1 | Out-Null
}

# Where Windows sends artdaddy:// links (the owner's sign-in link). A run under the lanes' own identity leaves it alone.
function Get-SignInLink {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Classes\artdaddy\shell\open\command')
  if (-not $key) { return '(none)' }
  try { return [string]$key.GetValue('') } finally { $key.Close() }
}

function Get-InstalledVersion([string]$Manifest) {
  if (-not (Test-Path -LiteralPath $Manifest)) { return $null }
  try { return [string](Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json).version } catch { return $null }
}

# Why a step failed, from its output: the first line matching $First when given, else npm's last failed request or
# its reason, Playwright's error, else the last line; said plainly first when that is a network failure.
function Get-Reason($Lines, [string]$Server, [string]$First = '') {
  $why = 'it printed nothing'
  $last = @($Lines | Where-Object { $_.Trim() } | Select-Object -Last 1)
  if ($last.Count) { $why = $last[0].Trim() }
  $lead = @()
  if ($First) { $lead = @($Lines | Where-Object { $_ -match $First } | Select-Object -First 1) }
  $retry = @($Lines | Where-Object { $_ -match 'attempt \d+ failed with' } | Select-Object -Last 1)
  if ($lead.Count) { $why = $lead[0].Trim() } elseif ($retry.Count) { $why = $retry[0].Trim() } else {
    foreach ($pattern in @('reason:', 'No matching version', '^Error: ', '^npm (ERR!|error) code ')) {
      $hit = @($Lines | Where-Object { $_ -match $pattern } | Select-Object -First 1)
      if ($hit.Count) {
        $why = $hit[0].Trim()
        break
      }
    }
  }
  if ($why -match 'ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPROTO|getaddrinfo|socket hang up|SSL|handshake') {
    return "the PC could not reach $Server ($why)"
  }
  return $why
}

# Why npm could not GET a package, from what an npm run printed, or $null when it failed for another reason (a corrupt
# lock, a disk error, a package's own script). Only npm's own error lines count: ETARGET, ENOTCACHED, ECONNRESET, a TLS
# or handshake code, an E404 on a fetch, or "request to ... failed".
function Get-NpmFetchFailure($Lines) {
  $errors = @($Lines | ForEach-Object { if ("$_" -match '^npm (?:error|ERR!)(?: (.*))?$') { "$($Matches[1])".Trim() } })
  $code = ''
  $codeLine = @($errors | Where-Object { $_ -like 'code *' } | Select-Object -First 1)
  if ($codeLine.Count) { $code = $codeLine[0].Substring(5).Trim() }
  if ($errors -contains 'command failed' -or $code -match '^\d+$|^ELIFECYCLE$') { return $null }
  $request = @($errors | Where-Object { $_ -match '\brequest to https?://\S+ failed\b|\b404 Not Found - GET https?://' } | Select-Object -First 1)
  $fetch = $code -in @('ETARGET', 'ENOTCACHED', 'ECONNRESET') -or
    $code -match '(?:^|_)(?:SSL|TLS|CERT|HANDSHAKE|SIGNATURE)(?:_|$)|^EPROTO$' -or
    ($code -eq 'E404' -and ($request.Count -and $request[0] -match '404 Not Found')) -or
    ($request.Count -and $request[0] -match 'request to')
  if (-not $fetch) { return $null }
  $detail = if ($request.Count) { $request[0] } else { @($errors | Where-Object { $_ -and $_ -notmatch '^(code |errno |A complete log)' } | Select-Object -First 1) -join '' }
  if ($detail.Length -gt 240) { $detail = $detail.Substring(0, 237) + '...' }
  return "npm error code $code$(if ($detail) { ": $detail" })".Trim()
}

function Remove-Tree([string]$Path) {
  if (Test-Path -LiteralPath $Path) { & cmd.exe /c rmdir /s /q "`"$Path`"" 2>&1 | Out-Null }
}

# One npm i --no-save of Playwright from $From. npm has exited 0 after a failed download, so what counts is the
# version it left. Returns why it did not install that version, or $null when it did.
function Install-PlaywrightFrom([string]$Pin, [string]$From, [string[]]$Specs, [string[]]$Flags) {
  Write-Log "installing it from $($From): npm i --no-save $(($Specs | ForEach-Object { if (Test-Path -LiteralPath $_) { Split-Path $_ -Leaf } else { $_ } }) -join ' ') $($Flags -join ' ')"
  $npm = Invoke-Native 'cmd.exe' (@('/c', 'npm', 'i', '--no-save') + $Specs + @('--os=win32', '--cpu=x64', '--no-audit', '--no-fund') + $Flags)
  $have = Get-InstalledVersion (Join-Path $repo 'node_modules\@playwright\test\package.json')
  if ($npm.Code -eq 0 -and $have -eq $Pin -and (Test-Path -LiteralPath (Join-Path $repo 'node_modules\@playwright\test\cli.js'))) {
    Write-Log "Playwright $Pin is installed, from $From"
    return $null
  }
  $state = if ($npm.Code -ne 0) { "npm exited $($npm.Code)" } elseif ($have) { "npm left version $have" } else { 'npm installed nothing' }
  return "$($state): $(Get-Reason $npm.Lines 'the npm registry')"
}

# The browser lane needs @playwright/test, which package.json leaves out: CI installs it in each run with --no-save,
# and the refresh's npm ci removes anything installed that way. So it is installed here as CI installs it: the version
# CI pins in .github/workflows/ci.yml (the one place it is written) and the browsers CI installs there, without
# --with-deps (Linux system packages), each only when missing. Returns why the lane cannot run, or $null when it can.
function Install-Playwright {
  $ci = Join-Path $repo '.github\workflows\ci.yml'
  if (-not (Test-Path -LiteralPath $ci)) { return "there is no $ci to read CI's Playwright version from" }
  $workflow = [System.IO.File]::ReadAllText($ci)
  $pins = @([regex]::Matches($workflow, 'npm\s+i(?:nstall)?\s+--no-save\s+@playwright/test@([^\s''"]+)') |
      ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
  if ($pins.Count -ne 1) {
    return "$ci should pin one Playwright version (npm i --no-save @playwright/test@<version>) but pins $($pins.Count)"
  }
  $pin = $pins[0]
  $browsers = @([regex]::Matches($workflow, '(?m)npx\s+playwright\s+install\s([^\r\n#]*)') |
      ForEach-Object { $_.Groups[1].Value -split '\s+' } | Where-Object { $_ -match '^[a-z][a-z0-9-]*$' } | Select-Object -Unique)
  if (-not $browsers.Count) { return "$ci names no browsers to install (npx playwright install <browsers>)" }

  $cli = Join-Path $repo 'node_modules\@playwright\test\cli.js'
  $manifest = Join-Path $repo 'node_modules\@playwright\test\package.json'
  $have = Get-InstalledVersion $manifest
  if ($have -eq $pin -and (Test-Path -LiteralPath $cli)) {
    Write-Log "Playwright $pin (CI's version) is installed"
  } else {
    # From the npm cache first, as the refresh installs; then from the registry, with the retries this PC's connection
    # to it needs; last, offline from three tarballs of that version kept on this PC, for the nights the registry
    # refuses the connection.
    Write-Log "Playwright $pin (CI's version) is not installed (this checkout has $(if ($have) { $have } else { 'none' }))"
    $failed = Install-PlaywrightFrom $pin 'the npm cache' @("@playwright/test@$pin") @('--offline')
    if ($failed) {
      $failed = Install-PlaywrightFrom $pin 'the npm registry' @("@playwright/test@$pin") @('--fetch-retries=8', '--maxsockets=2', '--loglevel=http')
    }
    if ($failed) {
      $registry = $failed
      $folder = if ($PackageDir) { $PackageDir } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "ArtDaddyQa\packages\playwright-$pin" } else { '' }
      if (-not $folder) { return "Playwright $pin could not be installed: from the registry, $registry; and no -PackageDir was given" }
      $tarballs = @("playwright-test-$pin.tgz", "playwright-$pin.tgz", "playwright-core-$pin.tgz")
      $absent = @($tarballs | Where-Object { -not (Test-Path -LiteralPath (Join-Path $folder $_)) })
      if ($absent.Count) { return "Playwright $pin could not be installed: from the registry, $registry; from $folder, it lacks $($absent -join ', ')" }
      $failed = Install-PlaywrightFrom $pin $folder @($tarballs | ForEach-Object { Join-Path $folder $_ }) @('--offline')
      if ($failed) { return "Playwright $pin could not be installed: from the registry, $registry; from $folder, $failed" }
    }
  }
  Write-Log "the browsers CI installs for the lane, $($browsers -join ', '): playwright install fetches only those missing"
  # Every checkout on this PC shares the browsers folder, and most use its browsers without ever running playwright
  # install, so Playwright's clean-up (it deletes the browsers no install of its own uses) is turned off here.
  $env:PLAYWRIGHT_SKIP_BROWSER_GC = '1'
  try {
    $fetch = Invoke-Native 'node' (@($cli, 'install') + $browsers)
  } finally {
    Remove-Item Env:PLAYWRIGHT_SKIP_BROWSER_GC -ErrorAction SilentlyContinue
  }
  if ($fetch.Code -ne 0) {
    return "the Playwright browsers ($($browsers -join ', ')) could not be installed, playwright install exited $($fetch.Code): $(Get-Reason $fetch.Lines "Playwright's download server")"
  }
  return $null
}

Write-Log "nightly timing in $repo, $Runs run(s) per test$(if ($Calibrate) { ', calibrating' } else { ', the browser lane once' })"

# --- 1. the checkout -------------------------------------------------------------------------------------------
Push-Location $repo
try {
  # Set when this run cannot time the candidate, staging's newest commit on its own packages: nothing is timed, and
  # the runs file says why, so the verdict is NOT RUN.
  $stopped = $false
  if ($badEnd) {
    $stopped = $true
    Add-LaneRecord 'all' $badEnd
  }
  # From the lanes' end on nothing begins: checked here, before the refresh, and again before each later step.
  Stop-AtEndTime
  if ($Refresh -and -not $stopped) {
    $changed = @()
    if (-not $restarted) {
      $changed = @((Invoke-Native 'git' @('status', '--porcelain', '--untracked-files=no')).Lines | Where-Object { "$_".Trim() })
    }
    if ($restarted) {
      # The copy before this one moved the checkout, saw this file change with it and started this copy (below).
      $lockBefore = "$env:ARTDADDY_NIGHTLY_LOCK_BEFORE"
      Write-Log 'this new copy of the script goes on from the move'
    } elseif ($changed.Count) {
      $stopped = $true
      $shown = @($changed | Select-Object -First 20 | ForEach-Object { "$_".Trim() })
      if ($changed.Count -gt 20) { $shown += "... and $($changed.Count - 20) more" }
      Add-LaneRecord 'all' "tracked files are changed in this checkout, so it was not moved to origin/staging and is not the candidate" $shown
    } else {
      $lockBefore = (Invoke-Native 'git' @('rev-parse', 'HEAD:package-lock.json')).Lines -join ''
      $fetch = Invoke-Native 'git' @('fetch', '--quiet', 'origin', 'staging')
      if ($fetch.Code -ne 0) {
        $stopped = $true
        Add-LaneRecord 'all' "this checkout could not be moved to the newest origin/staging: git fetch exited $($fetch.Code) ($(Get-Reason $fetch.Lines 'GitHub' '^fatal: '))"
      } else {
        $checkout = Invoke-Native 'git' @('checkout', '--quiet', '--detach', 'origin/staging')
        if ($checkout.Code -ne 0) {
          $stopped = $true
          Add-LaneRecord 'all' "this checkout could not be moved to the newest origin/staging: git checkout exited $($checkout.Code) ($(Get-Reason $checkout.Lines 'GitHub' '^(fatal|error): '))"
        }
      }
    }
    if (-not $stopped -and -not $restarted -and (Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash -ne $selfHash) {
      # The move changed this file: its new copy runs the rest of the night, in this run's folder, so a fix to it takes
      # effect the night it is pulled. It goes on from the move and never moves the checkout itself, so it cannot start
      # a third copy. When it writes no report, this copy writes one, NOT RUN.
      $movedTo = ((Invoke-Native 'git' @('rev-parse', '--short=12', 'HEAD')).Lines -join '').Trim()
      Write-Log "this script changed with the move to $($movedTo): its new copy runs the rest of the night"
      $forward = @()
      foreach ($bound in $PSBoundParameters.GetEnumerator()) {
        if ($bound.Value -is [System.Management.Automation.SwitchParameter]) {
          if ($bound.Value.IsPresent) { $forward += "-$($bound.Key)" }
        } elseif ("$($bound.Value)") {
          $forward += @("-$($bound.Key)", "$($bound.Value)")
        }
      }
      $env:ARTDADDY_NIGHTLY_RESTARTED = $outDir
      $env:ARTDADDY_NIGHTLY_LOCK_BEFORE = $lockBefore
      $copyLines = New-Object System.Collections.Generic.List[string]
      $saved = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath @forward 2>&1 | ForEach-Object {
          $copyLines.Add("$_")
          Write-Host "$_"
        }
        $copyCode = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $saved
        Remove-Item Env:ARTDADDY_NIGHTLY_RESTARTED, Env:ARTDADDY_NIGHTLY_LOCK_BEFORE -ErrorAction SilentlyContinue
      }
      if (Test-Path -LiteralPath (Join-Path $outDir 'report.txt')) { exit $copyCode }
      $stopped = $true
      # PowerShell's own error is the last line that is not where it happened ("At ...", "+ ...").
      $said = @($copyLines | Where-Object { $_.Trim() -and $_ -notmatch '^\s*\+|^At ' } | Select-Object -Last 1)
      $said = if ($said.Count) { $said[0].Trim() } else { 'it printed nothing' }
      if ($said.Length -gt 240) { $said = $said.Substring(0, 237) + '...' }
      Add-LaneRecord 'all' "the new copy of this script, from the move to $movedTo, ended with no report (it exited $($copyCode): $said)"
    }
    Stop-AtEndTime
    if (-not $stopped) {
      $lockAfter = (Invoke-Native 'git' @('rev-parse', 'HEAD:package-lock.json')).Lines -join ''
      # npm ci when the lock changed, and also when node_modules is not what an unchanged lock says: a night whose
      # install failed put the previous packages back, and the lock alone would not say so the night after.
      $reinstall = if ($lockBefore -ne $lockAfter) { 'package-lock.json changed' } else {
        $before = Test-Packages
        if ($before.Code -ne 0) { 'node_modules is not what package-lock.json says' }
      }
      if ($reinstall) {
        Write-Log "$($reinstall): npm ci, from the npm cache where it can"
        # npm ci deletes node_modules first, so the working copy is moved aside and put back when npm cannot finish.
        $modules = Join-Path $repo 'node_modules'
        $keep = Join-Path $repo 'node_modules.nightly-keep'
        if ((Test-Path -LiteralPath $keep) -and (Test-Path -LiteralPath (Join-Path $modules '.package-lock.json'))) {
          Remove-Tree $keep  # left by a run that died after its install worked
        }
        if ((Test-Path -LiteralPath $keep) -and -not (Test-Path -LiteralPath $modules)) {
          Move-Item -LiteralPath $keep -Destination $modules  # left by a run that died during its install
          Write-Log 'put back the node_modules an earlier run moved aside'
        }
        $haveKeep = $false
        if (Test-Path -LiteralPath $modules) {
          Move-Item -LiteralPath $modules -Destination $keep
          $haveKeep = $true
        }
        $install = Invoke-Native 'cmd.exe' @('/c', 'npm', 'ci', '--os=win32', '--cpu=x64', '--prefer-offline', '--no-audit', '--no-fund')
        if ($install.Code -eq 0 -and (Test-Path -LiteralPath (Join-Path $modules '.package-lock.json'))) {
          if ($haveKeep) { Remove-Tree $keep }
        } else {
          $fetchWhy = Get-NpmFetchFailure $install.Lines
          if ($haveKeep) {
            Remove-Tree $modules  # what npm left of its own install
            if (Test-Path -LiteralPath $modules) {
              Add-Problem "refresh: npm ci did not finish and its partial node_modules could not be removed; the previous packages are in $keep"
            } else {
              Move-Item -LiteralPath $keep -Destination $modules
              Write-Log 'npm ci did not finish: put the previous node_modules back'
            }
          }
          # When npm could not get a package, the package check below lists what differs and nothing is timed.
          if ($fetchWhy) { Write-Log "npm could not get a package ($fetchWhy): the package check decides" }
          else { Add-Problem "refresh: npm ci did not finish ($(Get-Reason $install.Lines 'the npm registry'))" }
        }
      }
    }
  }
  # A time taken on other packages is not the candidate's time: when node_modules is not what package-lock.json says,
  # timingBudgets.mjs packages writes the NOT RUN line, with each package that differs, and nothing is timed.
  if (-not $stopped) {
    $packages = Test-Packages $results
    if ($packages.Code -ne 0) {
      $stopped = $true
      if ($packages.Code -ne 3) {
        $last = @($packages.Lines | Where-Object { "$_".Trim() } | Select-Object -Last 1)
        Add-LaneRecord 'all' "the packages could not be compared with package-lock.json (timingBudgets.mjs packages exited $($packages.Code)$(if ($last.Count) { ": $($last[0].Trim())" }))"
      }
    }
  }
  # The build the desktop lanes time bundles sidecars git does not hold, and the moved checkout can need new ones.
  # fetch-sidecars.mjs skips what is staged at its pin; when it fails, the desktop lanes are not run.
  Stop-AtEndTime
  if ($Refresh -and -not $stopped -and -not $SkipDesktop) {
    Write-Log 'sidecars: node scripts/fetch-sidecars.mjs'
    $sidecars = Invoke-Native 'node' @((Join-Path $repo 'scripts\fetch-sidecars.mjs'))
    if ($sidecars.Code -ne 0) {
      $SkipDesktop = $true
      $why = Get-Reason $sidecars.Lines 'the sidecar downloads' '\bFAILED\b|MISSING|is not the pinned|unusable'
      Add-LaneRecord 'desktop' "the sidecars could not be fetched, fetch-sidecars.mjs exited $($sidecars.Code): $why"
    }
  }
  $commit = ((Invoke-Native 'git' @('rev-parse', 'HEAD')).Lines -join '').Trim()
  $clean = -not (Invoke-Native 'git' @('status', '--porcelain', '--untracked-files=no')).Lines.Count
  $env:ARTDADDY_BUILD = if ($clean) { $commit } else { "$commit+dirty" }
  if ($stopped) {
    $SkipDesktop = $true
    $SkipBrowser = $true
  }

  # The browser lane's Playwright, before anything is timed. When it cannot be installed the lane is not run.
  Stop-AtEndTime
  if (-not $SkipBrowser) {
    try { $noPlaywright = Install-Playwright } catch { $noPlaywright = $_.Exception.Message }
    if ($noPlaywright) {
      $SkipBrowser = $true
      Add-LaneRecord 'browser' $noPlaywright
    }
  }

  # --- 2. is the PC quiet enough to time anything (asked again after a wait for the lock) -------------------------
  function Get-NotReady {
    if (-not $ReadyCheck) { return $null }
    $ready = ((& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ReadyCheck 2>&1) | Out-String).Trim()
    Write-Log "ready check: $ready"
    if ($ready -match '^READY') { return $null }
    return "the PC is not ready ($ready)"
  }
  $notReady = if ($stopped) { $null } else { Get-NotReady }
  if ($notReady) {
    $SkipDesktop = $true
    $SkipBrowser = $true
    Add-LaneRecord 'all' $notReady
  }

  # --- 3. desktop lanes, under the real-app lock -----------------------------------------------------------------
  Stop-AtEndTime
  if (-not $SkipDesktop) {
    $conf = Get-Content (Join-Path $repo 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
    $name = if ($conf.PSObject.Properties['mainBinaryName'] -and $conf.mainBinaryName) { $conf.mainBinaryName } else { $conf.productName }
    $target = if ($CargoTargetDir) { $CargoTargetDir } else { Join-Path $repo 'src-tauri\target' }
    $binary = Join-Path $target "debug\$name.exe"
    $linkBefore = Get-SignInLink
    $haveLock = $false
    $vite = $null
    $service = $null
    $driver = $null
    try {
      if ($LockFile) {
        if (-not (Test-Path (Split-Path $LockFile))) { throw "the lock folder $(Split-Path $LockFile) does not exist" }
        $deadline = (Get-Date).AddMinutes($LockWaitMinutes)
        $waited = $false
        while (-not $haveLock) {
          try {
            New-Item -ItemType File -Path $LockFile -Value "nightly timing ($repo) took it at $(Get-Date -Format o)" -ErrorAction Stop | Out-Null
            $haveLock = $true
          } catch {
            $holder = (Get-Content -LiteralPath $LockFile -ErrorAction SilentlyContinue) -join ' '
            if ((Get-Date) -ge $deadline) { throw "the real-app lock stayed taken for $LockWaitMinutes min ($holder)" }
            Assert-TimeLeft
            Write-Log "the real-app lock is taken ($holder); trying again in 2 minutes"
            $waited = $true
            Start-Sleep -Seconds 120
          }
        }
        Write-Log "took the real-app lock $LockFile"
        if ($waited) {
          $notReady = Get-NotReady
          if ($notReady) {
            $SkipBrowser = $true
            throw $notReady
          }
        }
      } else {
        Write-Log 'no -LockFile: the real-app slot this runs in (dispatch.py slot real-app) keeps other real-app runs out'
      }

      $mcp = Get-ListenerPid 19787
      if ($mcp) {
        $holder = Get-Process -Id $mcp -ErrorAction SilentlyContinue
        throw "MCP port 19787 is held by process $($mcp) ($(if ($holder) { $holder.Path })): the lanes would drive that app"
      }
      # The app is built under the lanes' own identifier and sign-in link scheme, never the installed app's (qa skill,
      # rule 12), and loads its page from where that identity's devUrl points.
      $identity = Join-Path $repo 'e2e\desktop\timing\identity.mjs'
      $tauriConfig = ((& node $identity) | Out-String).Trim()
      $pagePort = [int](((& node $identity --port) | Out-String).Trim())
      if (-not $tauriConfig -or -not $pagePort) { throw "could not read the lanes' identity from $identity" }
      $page = Get-ListenerPid $pagePort
      if ($page) { throw "port $pagePort is held by process $($page): the app would load another checkout's page" }
      $taken = Get-ListenerPid $ServicePort
      if ($taken) { throw "port $ServicePort (the stand-in service) is held by process $($taken)" }
      $running = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
      if ($running.Count) { throw "$name is already running (process $($running[0].Id)): the app is single-instance, so a launch would hand over to it" }
      if (-not (Get-Command tauri-driver -ErrorAction SilentlyContinue)) { throw 'tauri-driver is not installed (cargo install tauri-driver --locked)' }
      $driver = & (Join-Path $PSScriptRoot 'edgeDriver.ps1') -Candidate $EdgeDriver
      $env:MSEDGEDRIVER = $driver

      if ($CargoTargetDir) { $env:CARGO_TARGET_DIR = $CargoTargetDir }
      Assert-TimeLeft
      Write-Log "building the dev app into $target under its own identity: $tauriConfig"
      $env:TAURI_CONFIG = $tauriConfig
      try {
        $build = Invoke-Native 'cargo' @('build', '--locked', '--manifest-path', (Join-Path $repo 'src-tauri\Cargo.toml'))
      } finally {
        Remove-Item Env:TAURI_CONFIG -ErrorAction SilentlyContinue
      }
      if ($build.Code -ne 0 -or -not (Test-Path $binary)) { throw "cargo build exited $($build.Code)" }
      Assert-TimeLeft
      # No model key may reach the app or anything it starts: an AI request must fail, never bill.
      Get-ChildItem Env: | Where-Object { $_.Name -match 'AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }

      # The app checks its build with the service before it opens anything; the stand-in answers that check and
      # refuses every other request, so nothing can reach a real server (scripts/qa/standInServer.mjs).
      $serviceLog = Join-Path $outDir 'service.log'
      $service = Start-Process -FilePath 'node' -WorkingDirectory $repo -WindowStyle Hidden -PassThru `
        -ArgumentList @('scripts\qa\standInServer.mjs', '--port', "$ServicePort", '--log', "`"$serviceLog`"") `
        -RedirectStandardOutput (Join-Path $outDir 'service.out.log') -RedirectStandardError (Join-Path $outDir 'service.err.log')
      $env:VITE_API_BASE_URL = "http://127.0.0.1:$ServicePort"
      $env:VITE_E2E_AUTH_BYPASS = '1'
      $viteLog = Join-Path $outDir 'vite.log'
      $vite = Start-Process -FilePath 'node' -WorkingDirectory $repo -WindowStyle Hidden -PassThru `
        -ArgumentList @('node_modules\vite\bin\vite.js', '--host', '127.0.0.1', '--port', "$pagePort", '--strictPort') `
        -RedirectStandardOutput $viteLog -RedirectStandardError "$viteLog.err"
      $served = $false
      for ($i = 0; $i -lt 120 -and -not $served; $i++) {
        try {
          $served = (Invoke-WebRequest -Uri "http://127.0.0.1:$pagePort/" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200
        } catch {
          Start-Sleep -Seconds 1
        }
      }
      if (-not $served) { throw "vite did not serve http://127.0.0.1:$pagePort within 2 minutes (see vite.log)" }
      if (-not (Get-ListenerPid $ServicePort)) { throw "the stand-in service did not start on port $ServicePort (see service.err.log)" }

      $env:ARTDADDY_APP_BINARY = $binary
      # A cold dev server takes far longer than the lanes' default 40 s to boot the app the first time.
      $env:ARTDADDY_E2E_TIMEOUT_MS = '180000'
      Write-Log "desktop lanes with $binary"
      Invoke-Timing @($(if ($Calibrate) { 'calibrate' } else { 'run' }), '--lanes', 'desktop', '--runs', "$Runs", '--results', $results)
    } catch {
      # A PC that stopped being ready while the desktop lanes waited for the lock keeps the browser lane out too.
      $why = $_.Exception.Message
      if ($notReady -and $why -eq $notReady) { Add-LaneRecord 'all' $why } else { Add-LaneRecord 'desktop' $why }
    } finally {
      if ($vite) { Stop-Tree $vite.Id }
      if ($service) { Stop-Tree $service.Id }
      # Whatever a lane left behind, found by its exact program file: never the installed app, never by name alone.
      foreach ($exe in @($binary, $driver)) {
        if (-not $exe) { continue }
        Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | ForEach-Object {
          Write-Log "stopping leftover process $($_.Id) ($exe)"
          Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        }
      }
      if ($haveLock) {
        Remove-Item -LiteralPath $LockFile -Force -ErrorAction SilentlyContinue
        Write-Log 'released the real-app lock'
      }
      $linkAfter = Get-SignInLink
      if ($linkAfter -ne $linkBefore) {
        Add-Problem "the artdaddy:// sign-in link changed during the run (was $linkBefore, now $linkAfter)"
      }
    }
  }

  # --- 4. browser lane ------------------------------------------------------------------------------------------
  # The desktop lanes have had their turn, so from here the end time can stop only the browser lane.
  $SkipDesktop = $true
  Stop-AtEndTime
  if (-not $SkipBrowser) {
    Write-Log 'browser lane'
    # Once a night, each spec under its own time limit and the lane under its own (e2e/timing-spec-limits.json, the
    # header says why); -Calibrate needs -Runs rounds.
    $browserRuns = if ($Calibrate) { $Runs } else { 1 }
    Invoke-Timing @($(if ($Calibrate) { 'calibrate' } else { 'run' }), '--lanes', 'browser', '--runs', "$browserRuns", '--results', $results)
  }

  # --- 5. compare and report ------------------------------------------------------------------------------------
  # compare judges the times together with what ran and what did not (the runs file beside the results): its Verdict
  # line says PASS, FAIL or NOT RUN, with the reasons, and line 1 of the report says the same word.
  $compare = Invoke-Native 'node' @((Join-Path $repo 'scripts\qa\timingBudgets.mjs'), 'compare', $results)
  $verdictPattern = '^Verdict[^:]*: (PASS|FAIL|NOT RUN)\b'
  $verdictLines = @($compare.Lines | Where-Object { $_ -match $verdictPattern } | Select-Object -First 1)
  if ($verdictLines.Count) {
    $verdictLine = $verdictLines[0]
    $verdict = [regex]::Match($verdictLine, $verdictPattern).Groups[1].Value
  } else {
    $verdict = 'FAIL'
    $verdictLine = "Verdict: FAIL (the compare step printed no verdict: it exited $($compare.Code))"
  }
  if ($verdict -eq 'PASS' -and $unrecorded.Count) {
    $verdict = 'FAIL'
    $verdictLine = "Verdict: FAIL ($($unrecorded.Count) problem(s) the runs file could not take, listed below)"
  } elseif ($verdict -eq 'PASS' -and $compare.Code -ne 0) {
    $verdict = 'FAIL'
    $verdictLine = "Verdict: FAIL (the compare step said PASS but exited $($compare.Code))"
  }
  $report = New-Object System.Collections.Generic.List[string]
  $report.Add("ArtDaddy nightly timing $(Get-Date -Format 'yyyy-MM-dd HH:mm') on $($env:COMPUTERNAME): $verdict")
  $report.Add($verdictLine)
  $report.Add("Build: $env:ARTDADDY_BUILD (checkout $repo)")
  $report.Add('')
  foreach ($line in $compare.Lines) { if ($line -notmatch $verdictPattern) { $report.Add($line) } }
  if ($runSummary.Count) {
    $report.Add('')
    foreach ($line in $runSummary) { $report.Add($line) }
  }
  if ($unrecorded.Count) {
    $report.Add('')
    foreach ($line in $unrecorded) { $report.Add("Problem: $line") }
  }
  $report.Add('')
  $report.Add("Results: $results")
  $report.Add("Log: $log")
  $text = ($report -join [Environment]::NewLine) + [Environment]::NewLine
  [System.IO.File]::WriteAllText((Join-Path $outDir 'report.txt'), $text, $utf8)
  [System.IO.File]::WriteAllText((Join-Path $ReportRoot 'latest.txt'), $text, $utf8)
  Write-Host ''
  Write-Host $text
  exit $(if ($verdict -eq 'PASS') { 0 } else { 1 })
} finally {
  Pop-Location
}

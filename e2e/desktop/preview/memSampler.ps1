# Memory of one process and every process under it (the app, its WebView2 browser, renderers and GPU process), one
# JSON line per sample: private bytes and working set summed over the tree, the private bytes again by kind of process
# (`kinds`: the app; the web view's browser, renderer, gpu and utility processes; everything else, the app's own ffmpeg
# for one, is "other"), and the GPU memory Windows charges to those processes (the "GPU Process Memory" counters:
# dedicated and shared). Runs until the root process ends or it is stopped. Used by the preview lane
# (e2e/desktop/preview/app.mjs, startMemSampler).
#
# -StopAtMB is for a build that may take more memory than the PC has: between samples the private bytes are then read
# every 200 ms (`peakMB` is the highest reading of the sample's second, and `kinds` are that reading's), and once they
# reach the limit the sampler writes a last line with `stopped` and ends the root process with everything under it.
param(
  [Parameter(Mandatory = $true)][int]$RootPid,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$IntervalMs = 1000,
  [int]$StopAtMB = 0
)
$ErrorActionPreference = 'SilentlyContinue'
$kindOf = @{}

function Get-Kinds($list) {
  $kinds = [ordered]@{ app = 0; browser = 0; renderer = 0; gpu = 0; utility = 0; other = 0 }
  foreach ($p in $list) {
    $p.Refresh()
    $kind = if ($kindOf.ContainsKey($p.Id)) { $kindOf[$p.Id] } else { 'other' }
    $kinds[$kind] += $p.PrivateMemorySize64
  }
  foreach ($kind in @($kinds.Keys)) { $kinds[$kind] = [math]::Round($kinds[$kind] / 1MB) }
  return $kinds
}

while ($true) {
  if (-not (Get-Process -Id $RootPid -ErrorAction SilentlyContinue)) { break }
  $kids = @{}
  foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId)) {
    $parent = [int]$p.ParentProcessId
    if (-not $kids.ContainsKey($parent)) { $kids[$parent] = New-Object System.Collections.Generic.List[int] }
    $kids[$parent].Add([int]$p.ProcessId)
  }
  $tree = New-Object System.Collections.Generic.HashSet[int]
  $queue = New-Object System.Collections.Generic.Queue[int]
  $queue.Enqueue($RootPid)
  while ($queue.Count -gt 0) {
    $x = $queue.Dequeue()
    if (-not $tree.Add($x)) { continue }
    if ($kids.ContainsKey($x)) { foreach ($c in $kids[$x]) { $queue.Enqueue($c) } }
  }
  foreach ($gone in @($kindOf.Keys | Where-Object { -not $tree.Contains($_) })) { $kindOf.Remove($gone) }
  $unknown = @($tree | Where-Object { -not $kindOf.ContainsKey($_) })
  if ($unknown.Count -gt 0) {
    $filter = ($unknown | ForEach-Object { "ProcessId=$_" }) -join ' OR '
    foreach ($p in (Get-CimInstance Win32_Process -Filter $filter -Property ProcessId, Name, CommandLine)) {
      $id = [int]$p.ProcessId
      $kindOf[$id] = if ($id -eq $RootPid) { 'app' }
      elseif ($p.Name -notmatch 'webview2') { 'other' }
      elseif ($p.CommandLine -match '--type=gpu-process') { 'gpu' }
      elseif ($p.CommandLine -match '--type=renderer') { 'renderer' }
      elseif ($p.CommandLine -match '--type=') { 'utility' }
      else { 'browser' }
    }
  }
  $procs = @(Get-Process -Id ([int[]]@($tree)) -ErrorAction SilentlyContinue)
  $priv = ($procs | Measure-Object PrivateMemorySize64 -Sum).Sum
  $ws = ($procs | Measure-Object WorkingSet64 -Sum).Sum
  $ded = 0.0
  $shared = 0.0
  $samples = (Get-Counter -Counter '\GPU Process Memory(*)\Dedicated Usage', '\GPU Process Memory(*)\Shared Usage' -ErrorAction SilentlyContinue).CounterSamples
  foreach ($s in $samples) {
    if ($s.InstanceName -match '^pid_(\d+)_' -and $tree.Contains([int]$Matches[1])) {
      if ($s.Path -match 'dedicated usage') { $ded += $s.CookedValue } else { $shared += $s.CookedValue }
    }
  }
  $line = [ordered]@{
    t        = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
    n        = $procs.Count
    privMB   = [math]::Round($priv / 1MB)
    wsMB     = [math]::Round($ws / 1MB)
    gpuDedMB = [math]::Round($ded / 1MB)
    gpuShMB  = [math]::Round($shared / 1MB)
    kinds    = Get-Kinds $procs
  }
  if ($StopAtMB -le 0) {
    Add-Content -Path $Out -Value ($line | ConvertTo-Json -Compress)
    Start-Sleep -Milliseconds $IntervalMs
    continue
  }
  $line.peakMB = ($line.kinds.Values | Measure-Object -Sum).Sum
  $next = [DateTime]::UtcNow.AddMilliseconds($IntervalMs)
  while ($line.peakMB -lt $StopAtMB -and [DateTime]::UtcNow -lt $next) {
    Start-Sleep -Milliseconds 200
    $kinds = Get-Kinds $procs
    $sum = ($kinds.Values | Measure-Object -Sum).Sum
    if ($sum -gt $line.peakMB) { $line.peakMB = $sum; $line.kinds = $kinds }
  }
  if ($line.peakMB -ge $StopAtMB) { $line.stopped = $true }
  Add-Content -Path $Out -Value ($line | ConvertTo-Json -Compress)
  if ($line.stopped) {
    taskkill.exe /PID $RootPid /T /F | Out-Null
    break
  }
}

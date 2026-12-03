# Memory of one process and every process under it (the app, its WebView2 browser, renderers and GPU process), one
# JSON line per sample: private bytes and working set summed over the tree, and the GPU memory Windows charges to those
# processes (the "GPU Process Memory" counters: dedicated and shared). Runs until the root process ends or it is
# stopped. Used by the preview lane (e2e/desktop/preview/app.mjs, startMemSampler).
param(
  [Parameter(Mandatory = $true)][int]$RootPid,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$IntervalMs = 1000
)
$ErrorActionPreference = 'SilentlyContinue'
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
  } | ConvertTo-Json -Compress
  Add-Content -Path $Out -Value $line
  Start-Sleep -Milliseconds $IntervalMs
}

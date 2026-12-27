# Once a second, one CSV line about the machine and one app's window: "Not Responding" now, total CPU busy, processor
# queue, free memory, the window thread's CPU time and state (Running/Ready = starved or busy, Wait = blocked), the app
# process's CPU time, and how many of its ffmpeg run. Every line is appended, so the caller may just kill this.
param([int]$Id, [string]$Out, [string]$Stage, [int]$Seconds = 900)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win {
  [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
}
"@
$queue = New-Object System.Diagnostics.PerformanceCounter "System", "Processor Queue Length"
$avail = New-Object System.Diagnostics.PerformanceCounter "Memory", "Available MBytes"
Set-Content -Path $Out -Value "utc,elapsedMs,hung,cpuPct,queue,availMB,uiMs,uiState,uiWait,appMs,ffmpeg" -Encoding ascii
$deadline = (Get-Date).AddSeconds($Seconds)
$idle0 = 0L; $kernel0 = 0L; $user0 = 0L
[void][Win]::GetSystemTimes([ref]$idle0, [ref]$kernel0, [ref]$user0)
$clock = [Diagnostics.Stopwatch]::StartNew()
$uiLast = $null; $appLast = $null; $uiTid = 0
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 1000
  $p = Get-Process -Id $Id -ErrorAction SilentlyContinue
  if (-not $p) { break }
  $elapsed = $clock.ElapsedMilliseconds; $clock.Restart()
  $idle = 0L; $kernel = 0L; $user = 0L
  [void][Win]::GetSystemTimes([ref]$idle, [ref]$kernel, [ref]$user)
  $total = ($kernel - $kernel0) + ($user - $user0)
  $cpu = if ($total -gt 0) { [math]::Round(100 * ($total - ($idle - $idle0)) / $total, 1) } else { 0 }
  $idle0 = $idle; $kernel0 = $kernel; $user0 = $user
  $hung = 0; $uiMs = ""; $state = ""; $wait = ""
  if ($p.MainWindowHandle -ne 0) {
    if ([Win]::IsHungAppWindow($p.MainWindowHandle)) { $hung = 1 }
    if (-not $uiTid) { $owner = 0; $uiTid = [int][Win]::GetWindowThreadProcessId($p.MainWindowHandle, [ref]$owner) }
    $t = $p.Threads | Where-Object { $_.Id -eq $uiTid }
    if ($t) {
      try {
        $ui = $t.TotalProcessorTime.TotalMilliseconds
        if ($null -ne $uiLast) { $uiMs = [math]::Round($ui - $uiLast) }
        $uiLast = $ui
        $state = "$($t.ThreadState)"
        if ($state -eq "Wait") { $wait = "$($t.WaitReason)" }
      } catch { }
    }
  }
  $appMs = ""
  try {
    $app = $p.TotalProcessorTime.TotalMilliseconds
    if ($null -ne $appLast) { $appMs = [math]::Round($app - $appLast) }
    $appLast = $app
  } catch { }
  $ff = @(Get-Process artdaddy-ffmpeg, artdaddy-ffprobe -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Stage\*" }).Count
  Add-Content -Path $Out -Value "$((Get-Date).ToUniversalTime().ToString('o')),$elapsed,$hung,$cpu,$([math]::Round($queue.NextValue())),$([math]::Round($avail.NextValue())),$uiMs,$state,$wait,$appMs,$ff" -Encoding ascii
}

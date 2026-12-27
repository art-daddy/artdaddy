# Windows' own "Not Responding" (IsHungAppWindow) of one process id's window, sampled every 200 ms. The running
# result is rewritten after each sample, so the caller may just kill this. Each finished episode is one line.
param([int]$Id, [string]$Out, [int]$Seconds = 3600)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Hung { [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr hWnd); }
"@
$deadline = (Get-Date).AddSeconds($Seconds)
$longest = 0.0; $start = $null; $samples = 0; $hung = 0
while ((Get-Date) -lt $deadline) {
  $p = Get-Process -Id $Id -ErrorAction SilentlyContinue
  if (-not $p) { break }
  if ($p.MainWindowHandle -ne 0) {
    $samples++
    if ([Hung]::IsHungAppWindow($p.MainWindowHandle)) {
      $hung++
      if (-not $start) { $start = Get-Date }
      $span = ((Get-Date) - $start).TotalSeconds
      if ($span -gt $longest) { $longest = $span }
    } else {
      if ($start) { Add-Content -Path "$Out.episodes" -Value "$($start.ToUniversalTime().ToString('o')) $([math]::Round(((Get-Date) - $start).TotalSeconds,1))" }
      $start = $null
    }
    Set-Content -Path $Out -Value "samples=$samples hung=$hung longestHangSec=$([math]::Round($longest,1))" -Encoding ascii
  }
  Start-Sleep -Milliseconds 200
}

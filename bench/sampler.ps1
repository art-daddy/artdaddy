# Export speed bench (12 Dec 2026, temporary branch): the memory sampler on GitHub's Windows runner. Every 2 s one line "HH:mm:ss
# rssKB freeKB": the summed working set of the processes named like ffmpeg or artdaddy (the ffmpeg the app ships and its native render
# program) and the machine's available memory. Ends when the stop file exists.
param([Parameter(Mandatory = $true)][string]$Out, [Parameter(Mandatory = $true)][string]$Stop)
Add-Type -AssemblyName Microsoft.VisualBasic
$info = New-Object Microsoft.VisualBasic.Devices.ComputerInfo
while (-not (Test-Path -LiteralPath $Stop)) {
  $rss = (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match 'ffmpeg|artdaddy' } | Measure-Object WorkingSet64 -Sum).Sum
  $line = '{0} {1:F0} {2:F0}' -f (Get-Date).ToUniversalTime().ToString('HH:mm:ss'), ([double]$rss / 1KB), ([double]$info.AvailablePhysicalMemory / 1KB)
  Add-Content -LiteralPath $Out -Value $line -Encoding ascii
  Start-Sleep -Seconds 2
}

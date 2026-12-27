# Holds this run's own ffmpeg/ffprobe (by their path next to the app under test) at normal priority. The app runs them
# below normal, and on a PC loaded by other work they then hardly finish. The same for every build measured.
param([string]$Stage, [string]$Out, [int]$Seconds = 3600)
$deadline = (Get-Date).AddSeconds($Seconds)
$raised = 0
while ((Get-Date) -lt $deadline) {
  foreach ($p in @(Get-Process artdaddy-ffmpeg, artdaddy-ffprobe -ErrorAction SilentlyContinue)) {
    try {
      if ($p.Path -like "$Stage\*" -and $p.PriorityClass -ne 'Normal') { $p.PriorityClass = 'Normal'; $raised++ }
    } catch { }
  }
  Set-Content -Path $Out -Value "raised=$raised" -Encoding ascii
  Start-Sleep -Milliseconds 200
}

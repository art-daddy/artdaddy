param([int]$AppPid, [string]$Out, [string]$StopFile, [int]$IntervalMs = 250)
# The looks QA lanes' process probe (looksTimeline.desktop.mjs, looksMedia.desktop.mjs): every process this run's app
# starts (its sidecars, `artdaddy-*.exe`, and theirs), one JSON line when each is first seen and one when it is gone.
# Each first sight carries the command line, the priority class, whether it is in a job and Windows' power setting
# (ProcessPowerThrottling: control 1 and state 0 is a process set to run at full speed; control 0 is Windows deciding).
# Local and read-only: each process is opened for query only. It ends when the app ends or the stop file appears.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class LooksProbe {
  [StructLayout(LayoutKind.Sequential)]
  public struct STATE { public uint Version; public uint ControlMask; public uint StateMask; }
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessInformation(IntPtr h, int cls, ref STATE info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool IsProcessInJob(IntPtr h, IntPtr job, out bool result);
  [DllImport("kernel32.dll")] public static extern uint GetPriorityClass(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  public static string Read(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "\"open_error\":" + Marshal.GetLastWin32Error();
    try {
      STATE s = new STATE(); s.Version = 1;
      bool ok = GetProcessInformation(h, 4, ref s, Marshal.SizeOf(typeof(STATE)));
      bool inJob = false; IsProcessInJob(h, IntPtr.Zero, out inJob);
      uint prio = GetPriorityClass(h);
      return "\"control\":" + (ok ? s.ControlMask.ToString() : "null") + ",\"state\":" + (ok ? s.StateMask.ToString() : "null")
        + ",\"injob\":" + (inJob ? "true" : "false") + ",\"priority\":" + prio;
    } finally { CloseHandle(h); }
  }
}
"@
$alive = @{}
function Stamp { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
while ($true) {
  if ($StopFile -and (Test-Path -LiteralPath $StopFile)) { break }
  if (-not (Get-Process -Id $AppPid -ErrorAction SilentlyContinue)) { break }
  $procs = @(Get-CimInstance Win32_Process -Filter "Name LIKE 'artdaddy-%'" -Property ProcessId, ParentProcessId, Name, CommandLine -ErrorAction SilentlyContinue)
  $tree = @{ $AppPid = $true }
  $grew = $true
  while ($grew) {
    $grew = $false
    foreach ($p in $procs) {
      if (-not $tree.ContainsKey([int]$p.ProcessId) -and $tree.ContainsKey([int]$p.ParentProcessId)) { $tree[[int]$p.ProcessId] = $true; $grew = $true }
    }
  }
  $now = @{}
  foreach ($p in $procs) {
    $id = [int]$p.ProcessId
    if ($id -eq $AppPid -or -not $tree.ContainsKey($id)) { continue }
    $now[$id] = $true
    if ($alive.ContainsKey($id)) { continue }
    $alive[$id] = $true
    $facts = [LooksProbe]::Read($id)
    $line = '{"ev":"seen","t":' + (Stamp) + ',"pid":' + $id + ',"ppid":' + [int]$p.ParentProcessId + ',"name":' + (ConvertTo-Json ([string]$p.Name) -Compress) + ',"cmd":' + (ConvertTo-Json ([string]$p.CommandLine) -Compress) + ',' + $facts + '}'
    Add-Content -LiteralPath $Out -Value $line -Encoding UTF8
  }
  foreach ($id in @($alive.Keys)) {
    if (-not $now.ContainsKey($id)) {
      $alive.Remove($id)
      Add-Content -LiteralPath $Out -Value ('{"ev":"gone","t":' + (Stamp) + ',"pid":' + $id + '}') -Encoding UTF8
    }
  }
  Start-Sleep -Milliseconds $IntervalMs
}
Add-Content -LiteralPath $Out -Value ('{"ev":"end","t":' + (Stamp) + '}') -Encoding UTF8

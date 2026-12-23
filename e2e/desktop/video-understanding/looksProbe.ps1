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
# The lines go through one stream that shares the file: the lane reads it while the probe runs, and Add-Content shared
# nothing, so a read during a write failed (EBUSY) and a line written during a read was lost (art-daddy/backlog#859).
# Each line is one write of whole bytes; a reader that meets a cut last line skips it and reads it whole next time.
$utf8 = New-Object System.Text.UTF8Encoding($false)
$writer = $null
for ($try = 0; -not $writer; $try++) {
  try {
    $writer = New-Object System.IO.FileStream($Out, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]'ReadWrite, Delete', 4096)
  } catch {
    # Another process holds the file and shares nothing with us: wait for it, a bounded while.
    if ($try -ge 100) { throw }
    Start-Sleep -Milliseconds 50
  }
}
function Emit([string]$line) {
  $bytes = $utf8.GetBytes($line + "`n")
  $writer.Write($bytes, 0, $bytes.Length)
  $writer.Flush()
}
try {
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
      Emit ('{"ev":"seen","t":' + (Stamp) + ',"pid":' + $id + ',"ppid":' + [int]$p.ParentProcessId + ',"name":' + (ConvertTo-Json ([string]$p.Name) -Compress) + ',"cmd":' + (ConvertTo-Json ([string]$p.CommandLine) -Compress) + ',' + $facts + '}')
    }
    foreach ($id in @($alive.Keys)) {
      if (-not $now.ContainsKey($id)) {
        $alive.Remove($id)
        Emit ('{"ev":"gone","t":' + (Stamp) + ',"pid":' + $id + '}')
      }
    }
    Start-Sleep -Milliseconds $IntervalMs
  }
  Emit ('{"ev":"end","t":' + (Stamp) + '}')
} finally {
  $writer.Dispose()
}

# -Do place: restore the window of one process id, bring it to the screen's top left and above the others, and print
# the screen position (physical pixels) of its page's top left. -Do idle: print the seconds since the last input.
param([int]$ProcessId = 0, [ValidateSet('place', 'idle', 'at')][string]$Do = 'place', [int]$X = 0, [int]$Y = 0)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUT { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static uint PidAt(int x, int y) { var p = new POINT(); p.X = x; p.Y = y; uint pid; GetWindowThreadProcessId(GetAncestor(WindowFromPoint(p), 2), out pid); return pid; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUT i);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  public static double Idle() { var i = new LASTINPUT(); i.cbSize = 8; GetLastInputInfo(ref i); return (GetTickCount() - i.dwTime) / 1000.0; }
}
"@
if ($Do -eq 'idle') { [math]::Floor([Win]::Idle()); exit 0 }
[void][Win]::SetProcessDPIAware()
if ($Do -eq 'at') { [Win]::PidAt($X, $Y); exit 0 }
$p = Get-Process -Id $ProcessId
$h = $p.MainWindowHandle
[void][Win]::ShowWindow($h, 9)
[void][Win]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x41)
[void][Win]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x43)
[void][Win]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 300
$pt = New-Object Win+POINT
[void][Win]::ClientToScreen($h, [ref]$pt)
"$($pt.X) $($pt.Y)"

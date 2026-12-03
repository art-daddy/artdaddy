# The app's own window, for the MCP export-confirm lane: minimize it (a person working in another program), restore it
# (they click its flashing taskbar button), or say its state. Only the visible top-level windows of -ProcessId whose title
# starts with -Title are touched: never another program's window.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File window.ps1 -ProcessId <pid> -Title "ArtDaddy QA (test)" -Action minimize|restore|state
#
# Prints one JSON line: {"ok":true,"hwnd":...,"minimized":bool,"foreground":bool} or {"ok":false,"reason":"..."}.
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Title,
  [ValidateSet("minimize", "restore", "state")][string]$Action = "state"
)
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class QaAppWindow {
  delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static IntPtr Find(uint processId, string prefix) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (pid != processId || !IsWindowVisible(h)) return true;
      var t = new StringBuilder(256);
      GetWindowText(h, t, 256);
      if (t.ToString().StartsWith(prefix)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$h = [QaAppWindow]::Find([uint32]$ProcessId, $Title)
if ($h -eq [IntPtr]::Zero) {
  Write-Output (@{ ok = $false; reason = "no visible window of process $ProcessId titled '$Title*'" } | ConvertTo-Json -Compress)
  exit 0
}
switch ($Action) {
  # What the title bar's buttons send: the window minimizes itself and Windows hands the focus to the next window, as
  # when the person clicks minimize (a ShowWindow from here can leave it the active window, which then never flashes).
  "minimize" { [void][QaAppWindow]::PostMessage($h, 0x0112, [IntPtr]0xF020, [IntPtr]::Zero) }   # WM_SYSCOMMAND, SC_MINIMIZE
  "restore" { [void][QaAppWindow]::PostMessage($h, 0x0112, [IntPtr]0xF120, [IntPtr]::Zero) }    # WM_SYSCOMMAND, SC_RESTORE
}
Start-Sleep -Milliseconds 600
Write-Output (@{
    ok         = $true
    hwnd       = $h.ToInt64()
    minimized  = [QaAppWindow]::IsIconic($h)
    foreground = ([QaAppWindow]::GetForegroundWindow() -eq $h)
  } | ConvertTo-Json -Compress)

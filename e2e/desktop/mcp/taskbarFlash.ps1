# Watches for a taskbar button being told to flash, the way Windows' own taskbar hears it: a hidden window registered
# as a shell hook window (RegisterShellHookWindow) is sent HSHELL_FLASH (0x8006) with the window that asked
# (FlashWindowEx, which is what the app's "request user attention" becomes on Windows). Only windows of -ProcessId are
# reported, by their handle and title; another program's flash is counted, never named.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File taskbarFlash.ps1 -ProcessId <pid> [-Seconds 900]
#
# Prints one JSON line per event: {"ready":true} once listening, {"flash":...} for each flash of the process's
# windows, {"others":n} at the end. It reads nothing else and changes nothing: a watcher, not a driver.
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [int]$Seconds = 900
)
$ErrorActionPreference = "Stop"
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class QaShellHookWatcher : NativeWindow, IDisposable {
  [DllImport("user32.dll")] static extern bool RegisterShellHookWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool DeregisterShellHookWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessage(string s);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  const int HSHELL_FLASH = 0x8006;
  readonly uint shellMessage;
  readonly uint target;
  public int Others;
  public QaShellHookWatcher(uint processId) {
    target = processId;
    CreateHandle(new CreateParams());
    shellMessage = RegisterWindowMessage("SHELLHOOK");
    if (!RegisterShellHookWindow(Handle)) throw new Exception("RegisterShellHookWindow failed");
  }
  protected override void WndProc(ref Message m) {
    if ((uint)m.Msg == shellMessage && ((int)m.WParam.ToInt64() & 0xFFFF) == (HSHELL_FLASH & 0xFFFF)) {
      uint pid;
      GetWindowThreadProcessId(m.LParam, out pid);
      if (pid == target) {
        var title = new StringBuilder(256);
        GetWindowText(m.LParam, title, 256);
        Console.WriteLine("{\"flash\":{\"at\":\"" + DateTime.UtcNow.ToString("o") + "\",\"hwnd\":" + m.LParam.ToInt64()
          + ",\"title\":\"" + title.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}}");
        Console.Out.Flush();
      } else Others++;
    }
    base.WndProc(ref m);
  }
  public void Dispose() { DeregisterShellHookWindow(Handle); DestroyHandle(); }
}
"@
$watcher = New-Object QaShellHookWatcher ([uint32]$ProcessId)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(1, $Seconds) * 1000
$timer.add_Tick({ $timer.Stop(); [System.Windows.Forms.Application]::ExitThread() })
$timer.Start()
[Console]::WriteLine('{"ready":true}')
[Console]::Out.Flush()
[System.Windows.Forms.Application]::Run()
[Console]::WriteLine('{"others":' + $watcher.Others + '}')
$watcher.Dispose()

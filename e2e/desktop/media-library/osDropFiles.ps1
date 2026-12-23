# A REAL Windows shell drag-drop of one or more files onto the app's window, for the media lanes.
#
# The pattern of ../osDrop.ps1 (an OLE drag from a helper window, the release point checked before the drag and
# again before the button is released, a watchdog that never leaves the button down), with three changes:
#   * several files in one drag (-Files, separated by |), as a person drops a selection from Explorer;
#   * the target is judged by PROCESS ID, not by name: every ArtDaddy build is called artdaddy.exe, and the drop
#     must never land in another copy (the owner's installed app, another run);
#   * it prints when the button was released (releasedAt=<Unix ms>), so a lane can time the person's wait from
#     the drop to what the app shows.
# -Raise puts the window of -ProcessId on top, wholly inside the primary screen's work area (right of the drag
# source's corner where there is room, at most 1600x1100), and prints its client-area origin ("x,y,fg|bg"), as
# ../raise.ps1 does for a process name. A drop point on no screen is refused before any drag ("ABORT: the drop
# point ... is off screen"): the cursor cannot go there, so the button would be let go somewhere else.
#
#   powershell -File osDropFiles.ps1 -ProcessId <pid> -Raise
#   powershell -File osDropFiles.ps1 -ProcessId <pid> -Files "<a>|<b>" -X <screenX> -Y <screenY>
#
# It moves the PC's mouse and holds its button for about two seconds: run it only inside the real-app slot.
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [switch]$Raise,
  [string]$Files = "",
  [int]$X = 0,
  [int]$Y = 0,
  [int]$TimeoutSec = 25
)

Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$src = @"
using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public class QaShellDrag {
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint x, uint y, uint d, int e);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int t, uint f);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr h, bool alt);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004;
  static StringBuilder log = new StringBuilder();
  static void Log(string s) { lock (log) { log.Append(s).Append("; "); } }
  static bool dragStarted = false;

  // The window under the cursor is the WebView2 child, which lives in msedgewebview2: walk to the root (GA_ROOT)
  // and judge the process that owns it.
  public static uint ProcessAt(int x, int y) {
    POINT p; p.X = x; p.Y = y;
    IntPtr h = WindowFromPoint(p);
    if (h == IntPtr.Zero) return 0;
    IntPtr root = GetAncestor(h, 2);
    if (root != IntPtr.Zero) h = root;
    uint pid; GetWindowThreadProcessId(h, out pid);
    return pid;
  }

  // Where the app's window goes in the work area left,top,right,bottom: x, y, width, height. Right of the drag
  // source's corner (the source form sits at 4,4, 200x120) and at most 1600x1100 where there is room, and always
  // wholly inside the work area, so every point of the window is on the screen: a 1600x1100 window on a 1024x768
  // desktop put the chat box where the cursor cannot go. A window that is never smaller than minW x minH (the app
  // keeps a minimum size) gets that size, moved left and up as far as it must.
  public static int[] Fit(int left, int top, int right, int bottom, int minW, int minH) {
    int w = Math.Min(Math.Max(minW, Math.Min(1600, right - 260)), right - left);
    int h = Math.Min(Math.Max(minH, Math.Min(1100, bottom - 40)), bottom - top);
    int x = Math.Max(left, Math.Min(260, right - w));
    int y = Math.Max(top, Math.Min(40, bottom - h));
    return new int[] { x, y, w, h };
  }

  public static string RaiseWindow(int pid) {
    SetProcessDPIAware();
    Process p;
    try { p = Process.GetProcessById(pid); } catch { return "0,0,noapp"; }
    IntPtr h = p.MainWindowHandle;
    if (h == IntPtr.Zero) return "0,0,nowindow";
    ShowWindow(h, 9);
    Rectangle area = Screen.PrimaryScreen.WorkingArea;
    int[] f = Fit(area.Left, area.Top, area.Right, area.Bottom, 0, 0);
    SetWindowPos(h, new IntPtr(-1), f[0], f[1], f[2], f[3], 0x0040);
    // The window keeps its own minimum size, larger than a small desktop leaves right of the source: place it again by
    // the size it took.
    RECT r;
    if (GetWindowRect(h, out r) && (r.Right - r.Left > f[2] || r.Bottom - r.Top > f[3])) {
      f = Fit(area.Left, area.Top, area.Right, area.Bottom, r.Right - r.Left, r.Bottom - r.Top);
      SetWindowPos(h, new IntPtr(-1), f[0], f[1], f[2], f[3], 0x0040);
    }
    IntPtr fg = GetForegroundWindow();
    uint ignored;
    uint fgThread = GetWindowThreadProcessId(fg, out ignored);
    uint me = GetCurrentThreadId();
    bool attached = AttachThreadInput(me, fgThread, true);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    SwitchToThisWindow(h, true);
    if (attached) AttachThreadInput(me, fgThread, false);
    Thread.Sleep(900);
    POINT pt; pt.X = 0; pt.Y = 0;
    ClientToScreen(h, ref pt);
    return pt.X + "," + pt.Y + "," + (GetForegroundWindow() == h ? "fg" : "bg");
  }

  // The screens' bounds, "left,top widthxheight" each, and whether the point x,y is on one of them.
  public static bool OnScreen(int x, int y, out string screens) {
    bool on = false;
    StringBuilder all = new StringBuilder();
    foreach (Screen s in Screen.AllScreens) {
      Rectangle b = s.Bounds;
      if (b.Contains(x, y)) on = true;
      if (all.Length > 0) all.Append("; ");
      all.Append(b.Left).Append(",").Append(b.Top).Append(" ").Append(b.Width).Append("x").Append(b.Height);
    }
    screens = all.ToString();
    return on;
  }

  public static string Drop(string[] files, int tx, int ty, int expect, int timeoutSec) {
    SetProcessDPIAware();
    // Off every screen the cursor stops at the edge and the button would be let go there, while a window that runs
    // past the edge still owns the point: refuse it before any drag.
    string screens;
    if (!OnScreen(tx, ty, out screens))
      return "ABORT: the drop point " + tx + "," + ty + " is off screen (screens: " + screens + ")";
    uint at = ProcessAt(tx, ty);
    if (at != (uint)expect) return "ABORT: target point belongs to process " + at + ", expected " + expect;

    var form = new Form();
    form.StartPosition = FormStartPosition.Manual;
    form.Location = new Point(4, 4);
    form.Size = new Size(200, 120);
    form.TopMost = true;
    form.Text = "artdaddy QA drag source";
    form.FormBorderStyle = FormBorderStyle.FixedToolWindow;
    form.BackColor = Color.DarkRed;

    form.MouseDown += delegate(object s, MouseEventArgs e) {
      if (dragStarted) return;
      dragStarted = true;
      Log("mousedown");
      DataObject data = new DataObject(DataFormats.FileDrop, files);
      // Move and release on another thread: DoDragDrop runs a modal loop on this one.
      Thread mover = new Thread(delegate() {
        Thread.Sleep(350);
        int sx = form.Left + form.Width / 2, sy = form.Top + form.Height / 2;
        for (int i = 1; i <= 30; i++) {
          SetCursorPos(sx + (tx - sx) * i / 30, sy + (ty - sy) * i / 30);
          Thread.Sleep(30);
        }
        Thread.Sleep(600);
        uint now = ProcessAt(tx, ty);
        Log("release over process " + now);
        if (now != (uint)expect) {
          // Not our window any more: let go far from it, where nothing takes a drop.
          Log("ABORT mid-drag");
          SetCursorPos(form.Left + form.Width / 2, form.Top + form.Height / 2);
          Thread.Sleep(100);
        }
        Log("releasedAt=" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        mouse_event(LEFTUP, 0, 0, 0, 0);
      });
      mover.IsBackground = true;
      mover.Start();
      string effect = form.DoDragDrop(data, DragDropEffects.Copy | DragDropEffects.Link).ToString();
      Log("effect=" + effect);
      try { form.BeginInvoke((MethodInvoker)delegate() { form.Close(); }); } catch { }
    };

    form.Shown += delegate(object s, EventArgs e) {
      // A helper started hidden (a parent's windowsHide) has its first show turned into a hide by Windows: show it
      // again, on top, so the press lands on it.
      ShowWindow(form.Handle, 5);
      SetWindowPos(form.Handle, new IntPtr(-1), 4, 4, 200, 120, 0x0040);
      Thread clicker = new Thread(delegate() {
        Thread.Sleep(600);
        SetForegroundWindow(form.Handle);
        Thread.Sleep(250);
        // A click on an inactive window can be spent activating it: press until the handler runs. Press only
        // when the point is this helper's own form: anything else there would take the click.
        int own = Process.GetCurrentProcess().Id;
        for (int i = 0; i < 3 && !dragStarted; i++) {
          int cx = form.Left + form.Width / 2, cy = form.Top + form.Height / 2;
          SetCursorPos(cx, cy);
          Thread.Sleep(150);
          uint under = ProcessAt(cx, cy);
          if (under != (uint)own) { Log("the drag source is covered by process " + under); break; }
          mouse_event(LEFTDOWN, 0, 0, 0, 0);
          Thread.Sleep(400);
          if (!dragStarted) mouse_event(LEFTUP, 0, 0, 0, 0);
        }
        if (!dragStarted) {
          Log("no mousedown reached the form");
          try { form.BeginInvoke((MethodInvoker)delegate() { form.Close(); }); } catch { }
        }
      });
      clicker.IsBackground = true;
      clicker.Start();

      // Watchdog: a modal drag that never ends would hold the left button down for the whole PC.
      Thread dog = new Thread(delegate() {
        Thread.Sleep(timeoutSec * 1000);
        Log("TIMEOUT");
        mouse_event(LEFTUP, 0, 0, 0, 0);
        Console.Out.WriteLine(log.ToString());
        Console.Out.Flush();
        Thread.Sleep(400);
        mouse_event(LEFTUP, 0, 0, 0, 0);
        Environment.Exit(2);
      });
      dog.IsBackground = true;
      dog.Start();
    };

    Application.Run(form);
    mouse_event(LEFTUP, 0, 0, 0, 0);
    lock (log) { return log.ToString(); }
  }
}
"@

Add-Type -TypeDefinition $src -ReferencedAssemblies System.Windows.Forms, System.Drawing -Language CSharp
if ($Raise) {
  Write-Output ([QaShellDrag]::RaiseWindow($ProcessId))
  exit 0
}
$list = @($Files.Split('|') | Where-Object { $_ -ne '' })
if (-not $list.Count) { Write-Output "ABORT: no files"; exit 1 }
foreach ($f in $list) { if (-not (Test-Path -LiteralPath $f)) { Write-Output "ABORT: no file at $f"; exit 1 } }
Write-Output ([QaShellDrag]::Drop([string[]]$list, $X, $Y, $ProcessId, $TimeoutSec))

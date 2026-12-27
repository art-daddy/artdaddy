# A test window for the attention check (run.mjs beside this file): it stands in front of the app the way another
# program would, and it hears what the Windows shell is told about windows.
#
# - It registers as a shell hook window, so it receives HSHELL_FLASH (0x8006) when a window asks the taskbar to flash
#   (FlashWindowEx, which is what the app's attention request comes to on Windows) and HSHELL_WINDOWACTIVATED when a
#   window comes to the front. Each is written as one JSON line, to stdout and to -Log, with the window's handle,
#   process id and title.
# - It reads commands on stdin, one per line: `front` (this window takes the front), `give <hwnd>` (that window takes
#   the front, as when the person clicks it), `fg` (which window is in front), `find <pid>` (the top-level windows of a
#   process), `selfflash` (this window flashes its own taskbar button, so a run can see the shell report a flash
#   before it relies on one), `closebox <pid>` (that process's system message boxes are closed as their X button
#   does: Cancel), `quit`. The front is moved with SetForegroundWindow, joined to the input of the window
#   in front for the moment it takes; no key is pressed and the pointer is not moved.
# - A command may end with `#<n>`, the run's number for it: its answer then carries `"id":<n>`, so the run matches each
#   answer to its command without comparing this window's clock, whose grain is coarser, with its own
#   (art-daddy/backlog#863). A command with no number is answered as before.
#
#   powershell -NoProfile -STA -ExecutionPolicy Bypass -File e2e/desktop/attention/window.ps1 -Log <file>
param([Parameter(Mandatory = $true)][string]$Log)
$ErrorActionPreference = "Stop"

$source = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public class AttentionWatch : Form {
  [DllImport("user32.dll")] static extern bool RegisterShellHookWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool DeregisterShellHookWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessage(string name);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint to, bool on);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
  [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FLASHWINFO info);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

  const int HSHELL_WINDOWACTIVATED = 4;
  const int HSHELL_RUDEAPPACTIVATED = 0x8004;
  const int HSHELL_FLASH = 0x8006;

  uint shellMessage;
  readonly string logPath;
  readonly object gate = new object();

  public AttentionWatch(string logPath) {
    this.logPath = logPath;
    Text = "ArtDaddy QA: attention check (test window)";
    Width = 480;
    Height = 140;
    StartPosition = FormStartPosition.Manual;
    Left = 60;
    Top = 60;
    Controls.Add(new Label {
      Dock = DockStyle.Fill,
      Padding = new Padding(12),
      Text = "A test window of the attention check (art-daddy/backlog#333). It closes by itself when the check ends."
    });
  }

  protected override bool ShowWithoutActivation { get { return true; } }

  static long Now() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds; }

  // ASCII only: a title with a bullet or an accent must not depend on the code page of the console that carries the
  // line (the OEM one turns VS Code's bullet into 0x07, which no JSON parser accepts in a string).
  static string Json(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s ?? "") {
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c < ' ' || c > '~') b.Append("\\u").Append(((int)c).ToString("x4"));
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }

  static string Describe(IntPtr hWnd) {
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    var title = new StringBuilder(256);
    GetWindowText(hWnd, title, 256);
    return "\"hwnd\":" + hWnd.ToInt64() + ",\"pid\":" + pid + ",\"title\":" + Json(title.ToString());
  }

  void Write(string json) {
    lock (gate) {
      File.AppendAllText(logPath, json + "\n");
      Console.Out.WriteLine(json);
      Console.Out.Flush();
    }
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    shellMessage = RegisterWindowMessage("SHELLHOOK");
    bool hooked = RegisterShellHookWindow(Handle);
    Write("{\"t\":" + Now() + ",\"event\":\"ready\",\"hooked\":" + (hooked ? "true" : "false") + "," + Describe(Handle) + "}");
  }

  protected override void OnFormClosed(FormClosedEventArgs e) {
    DeregisterShellHookWindow(Handle);
    base.OnFormClosed(e);
  }

  protected override void WndProc(ref Message m) {
    if (shellMessage != 0 && m.Msg == (int)shellMessage) {
      long code = m.WParam.ToInt64();
      string kind = code == HSHELL_FLASH ? "flash"
        : code == HSHELL_WINDOWACTIVATED || code == HSHELL_RUDEAPPACTIVATED ? "activated" : null;
      if (kind != null)
        Write("{\"t\":" + Now() + ",\"event\":\"" + kind + "\",\"code\":" + code + "," + Describe(m.LParam) + "}");
    }
    base.WndProc(ref m);
  }

  void Report(string what, string idField) {
    Write("{\"t\":" + Now() + ",\"event\":\"" + what + "\"" + idField + ",\"foreground\":{" + Describe(GetForegroundWindow()) + "}}");
  }

  void ToFront(IntPtr target) {
    IntPtr front = GetForegroundWindow();
    uint frontPid;
    uint frontThread = GetWindowThreadProcessId(front, out frontPid);
    uint me = GetCurrentThreadId();
    bool joined = frontThread != 0 && frontThread != me && AttachThreadInput(me, frontThread, true);
    try {
      if (IsIconic(target)) ShowWindow(target, 9);
      BringWindowToTop(target);
      SetForegroundWindow(target);
    } finally {
      if (joined) AttachThreadInput(me, frontThread, false);
    }
  }

  // The words of a command, without its trailing "#<n>"; `idField` is what its answer carries for that number (empty
  // when the command has none).
  public static string[] Bare(string line, out string idField) {
    idField = "";
    var parts = new List<string>((line ?? "").Trim().Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries));
    long id;
    string last = parts.Count > 1 ? parts[parts.Count - 1] : "";
    if (last.Length > 1 && last[0] == '#' && long.TryParse(last.Substring(1), out id)) {
      idField = ",\"id\":" + id;
      parts.RemoveAt(parts.Count - 1);
    }
    return parts.ToArray();
  }

  public void Command(string line) {
    string idField;
    string[] parts = Bare(line, out idField);
    if (parts.Length == 0) return;
    try {
      switch (parts[0]) {
        case "find": {
          uint want = uint.Parse(parts[1]);
          var found = new List<string>();
          EnumWindows((h, l) => {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (pid == want && IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero) found.Add("{" + Describe(h) + "}");
            return true;
          }, IntPtr.Zero);
          Write("{\"t\":" + Now() + ",\"event\":\"found\"" + idField + ",\"windows\":[" + string.Join(",", found) + "]}");
          break;
        }
        case "front":
          ToFront(Handle);
          Report("front", idField);
          break;
        case "give":
          ToFront(new IntPtr(long.Parse(parts[1])));
          Report("give", idField);
          break;
        case "fg":
          Report("fg", idField);
          break;
        case "selfflash": {
          // The check of the check: this window flashes its own taskbar button twice, which the shell must report.
          var info = new FLASHWINFO { hwnd = Handle, dwFlags = 2, uCount = 2, dwTimeout = 0 };
          info.cbSize = (uint)Marshal.SizeOf(info);
          FlashWindowEx(ref info);
          Report("selfflash", idField);
          break;
        }
        case "closebox": {
          // The system's message boxes of that process (dialog class #32770) are closed as their X button does,
          // which a box with Cancel answers as Cancel.
          uint owner = uint.Parse(parts[1]);
          var closed = new List<string>();
          EnumWindows((h, l) => {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            var cls = new StringBuilder(64);
            GetClassName(h, cls, 64);
            if (pid == owner && IsWindowVisible(h) && cls.ToString() == "#32770") {
              closed.Add("{" + Describe(h) + "}");
              PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
            }
            return true;
          }, IntPtr.Zero);
          Write("{\"t\":" + Now() + ",\"event\":\"closebox\"" + idField + ",\"windows\":[" + string.Join(",", closed) + "]}");
          break;
        }
        case "quit":
          Report("quit", idField);
          Close();
          break;
      }
    } catch (Exception ex) {
      Write("{\"t\":" + Now() + ",\"event\":\"error\"" + idField + ",\"command\":" + Json(line) + ",\"message\":" + Json(ex.Message) + "}");
    }
  }

  public static void Run(string logPath) {
    var form = new AttentionWatch(logPath);
    var reader = new Thread(() => {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        string command = line;
        try { form.BeginInvoke(new Action(() => form.Command(command))); } catch { return; }
        string ignored;
        string[] words = Bare(command, out ignored);
        if (words.Length == 1 && words[0] == "quit") return;
      }
      try { form.BeginInvoke(new Action(() => form.Close())); } catch { }
    });
    reader.IsBackground = true;
    form.Shown += (s, e) => reader.Start();
    Application.Run(form);
  }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms, System.Drawing
[AttentionWatch]::Run($Log)

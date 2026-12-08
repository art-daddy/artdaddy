# The system's own message boxes of the app, and its taskbar button, for the attention QA lane (qa.mjs beside this file).
# Nothing here moves the pointer, presses a key or takes the front: a box is read through UI Automation and answered with
# the message its button sends, so the app's window stays behind whatever window is in front.
#
#   -Kind list    -ProcessId <pid>                       the boxes of that process (window class #32770): handle, title, text, buttons
#   -Kind press   -ProcessId <pid> -Hwnd <h> -Id <n>     press button <n> of that box: a task dialog (what the dialog plugin shows)
#                                                        is told TDM_CLICK_BUTTON, a plain message box WM_COMMAND. The plugin's ids
#                                                        (rfd 0.16): OK 1, Cancel 2, a button with its own label 1000 (the OK one)
#                                                        and 1001 (the Cancel one). Waits up to 5 s for the box to close.
#   -Kind taskbar -Name <text>                           the taskbar buttons whose name contains <text>, and where they are on screen
#   -Kind echo    -Name <text>                           prints the text back as the line the lane reads (the encoding check, encoding.check.mjs)
#   -Kind grabs   -Rect x,y,w,h -Count n -EveryMs ms [-OutDir dir]
#                                                        n pictures of that part of the screen, one every ms: when each was taken, a
#                                                        hash of its pixels and its mean colour (and the pictures, when -OutDir)
#   -Kind serve                                          stays up and answers one JSON line for each line read, without the cost of
#                                                        starting PowerShell each time: "thread <hwnd>" is the input state of the
#                                                        thread that owns that window (its active and focus windows, from
#                                                        GetGUIThreadInfo) and the system's foreground window; "quit" ends it.
#                                                        Tao asks Windows for no flash when the calling thread's active window is
#                                                        the window to flash (GetActiveWindow), so this is what the lane samples.
#
# Prints one JSON line. Only what the lane asked about is printed: the other programs' taskbar buttons are never listed.
param(
  [Parameter(Mandatory = $true)][ValidateSet('list', 'press', 'taskbar', 'grabs', 'serve', 'echo')][string]$Kind,
  [int]$ProcessId = 0,
  [long]$Hwnd = 0,
  [int]$Id = 0,
  [string]$Name = '',
  [string]$Rect = '',
  [int]$Count = 6,
  [int]$EveryMs = 250,
  [string]$OutDir = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace QaAttention -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
[DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr lParam);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder name, int max);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int max);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO {
  public int cbSize; public int flags; public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture;
  public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret; public RECT rcCaret;
}
[DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
/// ok, thread, active, focus, foreground, flags
public static long[] ThreadState(IntPtr hwnd) {
  uint pid;
  uint thread = GetWindowThreadProcessId(hwnd, out pid);
  var info = new GUITHREADINFO();
  info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
  bool ok = thread != 0 && GetGUIThreadInfo(thread, ref info);
  return new long[] { ok ? 1 : 0, thread, info.hwndActive.ToInt64(), info.hwndFocus.ToInt64(), GetForegroundWindow().ToInt64(), info.flags };
}
public static string[] Children(IntPtr parent) {
  var found = new System.Collections.Generic.List<string>();
  EnumChildWindows(parent, (h, l) => {
    var cls = new System.Text.StringBuilder(128); GetClassName(h, cls, 128);
    var txt = new System.Text.StringBuilder(512); GetWindowText(h, txt, 512);
    found.Add(cls.ToString() + "\t" + txt.ToString());
    return true;
  }, IntPtr.Zero);
  return found.ToArray();
}
'@
# Screen pixels, not scaled ones: UI Automation's rectangles and the screen grab must agree on a scaled display.
[void][QaAttention.Native]::SetProcessDPIAware()
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing

$AE = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
# ASCII only: a title or a button's name with a bullet or an accent must not depend on the code page of the console
# that carries the line (the OEM one turns a bullet into 0x07, which no JSON parser accepts in a string).
function ConvertTo-AsciiJson($value) {
  $json = $value | ConvertTo-Json -Compress -Depth 5
  return [regex]::Replace($json, '[^\u0020-\u007e]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
}
function Out-Result($result, [int]$code) {
  ConvertTo-AsciiJson $result
  exit $code
}
function Prop($property, $value) { New-Object System.Windows.Automation.PropertyCondition($property, $value) }
function Now() { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

# The boxes of the process: a box is a top-level window (owned by the app's window), or a child of one.
function Get-Boxes {
  $found = @()
  foreach ($window in $AE::RootElement.FindAll($Scope::Children, (Prop $AE::ProcessIdProperty $ProcessId))) {
    try {
      if ($window.Current.ClassName -eq '#32770') { $found += $window }
      $found += @($window.FindAll($Scope::Children, (Prop $AE::ClassNameProperty '#32770')))
    } catch {}
  }
  return $found
}
function Describe($box) {
  $texts = @()
  $buttons = @()
  foreach ($e in $box.FindAll($Scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
    try {
      $c = $e.Current
      if ($c.ControlType -eq $CT::Button) {
        if ($c.Name -and $c.Name -ne 'Close') { $buttons += $c.Name.Replace('&', '') }
      } elseif ($c.Name -and ($c.ControlType -eq $CT::Text -or $c.ClassName -eq 'Static')) {
        $texts += $c.Name
      }
    } catch {}
  }
  # The window tree itself: a task dialog draws inside a DirectUIHWND, and its buttons are Win32 buttons in there,
  # which UI Automation does not always list.
  $kids = [QaAttention.Native]::Children([IntPtr][long]$box.Current.NativeWindowHandle)
  $task = @($kids | Where-Object { $_.StartsWith("DirectUIHWND`t") }).Count -gt 0
  foreach ($k in $kids) {
    $parts = $k.Split("`t", 2)
    if ($parts[0] -eq 'Button' -and $parts[1] -and $buttons -notcontains $parts[1].Replace('&', '')) { $buttons += $parts[1].Replace('&', '') }
  }
  return [ordered]@{ hwnd = [long]$box.Current.NativeWindowHandle; title = $box.Current.Name; text = ($texts -join "`n"); buttons = $buttons; task = $task }
}

if ($Kind -eq 'list') {
  $boxes = @()
  foreach ($b in Get-Boxes) { try { $boxes += (Describe $b) } catch {} }
  Out-Result @{ ok = $true; at = (Now); boxes = $boxes } 0
}

if ($Kind -eq 'echo') { Out-Result @{ ok = $true; name = $Name } 0 }

if ($Kind -eq 'press') {
  $target = $null
  foreach ($b in Get-Boxes) { if ([long]$b.Current.NativeWindowHandle -eq $Hwnd) { $target = $b } }
  if (-not $target) { Out-Result @{ ok = $false; reason = "no box $Hwnd of process $ProcessId" } 1 }
  $h = [IntPtr]$Hwnd
  # A task dialog takes TDM_CLICK_BUTTON (WM_USER + 102) with the button's id; a plain message box ignores it and is
  # answered with WM_COMMAND and the id, so that goes second, once the first has had a moment.
  [void][QaAttention.Native]::PostMessage($h, 0x0466, [IntPtr]$Id, [IntPtr]::Zero)
  $pressedAt = Now
  $via = 'task dialog'
  $deadline = [DateTime]::UtcNow.AddMilliseconds(1500)
  while ([DateTime]::UtcNow -lt $deadline -and [QaAttention.Native]::IsWindow($h)) { Start-Sleep -Milliseconds 100 }
  if ([QaAttention.Native]::IsWindow($h)) {
    [void][QaAttention.Native]::PostMessage($h, 0x0111, [IntPtr]$Id, [IntPtr]::Zero)
    $via = 'message box'
    $deadline = [DateTime]::UtcNow.AddMilliseconds(3500)
    while ([DateTime]::UtcNow -lt $deadline -and [QaAttention.Native]::IsWindow($h)) { Start-Sleep -Milliseconds 100 }
  }
  $closed = -not [QaAttention.Native]::IsWindow($h)
  Out-Result @{ ok = $closed; at = $pressedAt; id = $Id; via = $via; closed = $closed } $(if ($closed) { 0 } else { 1 })
}

if ($Kind -eq 'serve') {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line -or $line.Trim() -eq 'quit') { break }
    $parts = $line.Trim().Split(' ')
    if ($parts[0] -eq 'thread' -and $parts.Count -ge 2) {
      $s = [QaAttention.Native]::ThreadState([IntPtr][long]$parts[1])
      $r = [ordered]@{ ok = ($s[0] -eq 1); at = (Now); thread = $s[1]; active = $s[2]; focus = $s[3]; foreground = $s[4]; flags = $s[5] }
    } else {
      $r = @{ ok = $false; reason = 'unknown command' }
    }
    [Console]::Out.WriteLine((ConvertTo-AsciiJson $r))
    [Console]::Out.Flush()
  }
  exit 0
}

if ($Kind -eq 'taskbar') {
  $hits = @()
  foreach ($bar in $AE::RootElement.FindAll($Scope::Children, (Prop $AE::ClassNameProperty 'Shell_TrayWnd'))) {
    foreach ($e in $bar.FindAll($Scope::Descendants, (Prop $AE::ControlTypeProperty $CT::Button))) {
      try {
        $n = $e.Current.Name
        if ($n -and $n.IndexOf($Name, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
          $r = $e.Current.BoundingRectangle
          $hits += [ordered]@{ name = $n; x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
        }
      } catch {}
    }
  }
  Out-Result @{ ok = ($hits.Count -gt 0); buttons = $hits } 0
}

# -Kind grabs
$p = $Rect.Split(',') | ForEach-Object { [int]$_ }
if ($p.Count -ne 4 -or $p[2] -le 0 -or $p[3] -le 0) { Out-Result @{ ok = $false; reason = "bad -Rect '$Rect'" } 1 }
if ($OutDir) { [void](New-Item -ItemType Directory -Force -Path $OutDir) }
$bmp = New-Object System.Drawing.Bitmap $p[2], $p[3], ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$sha = [System.Security.Cryptography.SHA1]::Create()
$frames = @()
try {
  for ($i = 0; $i -lt $Count; $i++) {
    $t = Now
    $g.CopyFromScreen($p[0], $p[1], 0, 0, $bmp.Size)
    $lock = $bmp.LockBits((New-Object System.Drawing.Rectangle 0, 0, $p[2], $p[3]), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, $bmp.PixelFormat)
    $bytes = New-Object byte[] ($lock.Stride * $p[3])
    [System.Runtime.InteropServices.Marshal]::Copy($lock.Scan0, $bytes, 0, $bytes.Length)
    $bmp.UnlockBits($lock)
    $sum = @(0, 0, 0)
    for ($k = 0; $k -lt $bytes.Length; $k += 4) { $sum[0] += $bytes[$k + 2]; $sum[1] += $bytes[$k + 1]; $sum[2] += $bytes[$k] }
    $n = [Math]::Max(1, $bytes.Length / 4)
    $hash = ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').Substring(0, 16)
    if ($OutDir) { $bmp.Save((Join-Path $OutDir ('frame-{0:d2}.png' -f $i)), [System.Drawing.Imaging.ImageFormat]::Png) }
    $frames += [ordered]@{ t = $t; hash = $hash; mean = @([int]($sum[0] / $n), [int]($sum[1] / $n), [int]($sum[2] / $n)) }
    if ($i -lt $Count - 1) { Start-Sleep -Milliseconds $EveryMs }
  }
} finally {
  $g.Dispose()
  $bmp.Dispose()
}
$distinct = @($frames | ForEach-Object { $_.hash } | Sort-Object -Unique).Count
Out-Result @{ ok = $true; frames = $frames; distinct = $distinct } 0

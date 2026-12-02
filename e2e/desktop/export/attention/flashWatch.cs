// The export lane's taskbar witness (art-daddy/backlog#286): writes down every taskbar-button flash the Windows shell
// announces, so a scenario can tell that the app's question really flashed its taskbar button, not only that the page
// asked for it.
//
// A window that asks for attention (FlashWindowEx, which Tauri's requestUserAttention calls) makes the shell flash its
// taskbar button and tell every shell-hook window HSHELL_FLASH with the flashing window's handle. This program is such a
// window (hidden, never on screen, no taskbar button of its own) and appends one line per notice to the log it is given:
//   <UTC time> flash hwnd=<handle> pid=<the flashing window's process> foreground_pid=<the window in front> title=<title>
// It runs until it is ended (by process id). Nothing else is read or written.
//
//   flashWatch.exe <log file>              watch
//   flashWatch.exe <log file> --selftest   watch, and flash a minimized window of its own three times, so a run can show that
//                                          the shell's notices reach it on this PC before it trusts a silence
//
// Built with the C# compiler every Windows PC has (.NET Framework 4, as slowpc/ffmpegShim.cs). C# 5 only.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public class FlashWatch : Form
{
    [DllImport("user32.dll")] static extern bool RegisterShellHookWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool DeregisterShellHookWindow(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessage(string message);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();

    const int HSHELL_FLASH = 0x8006;
    readonly uint shellMessage;
    readonly string log;
    readonly object gate = new object();

    public FlashWatch(string log)
    {
        this.log = log;
        ShowInTaskbar = false;
        FormBorderStyle = FormBorderStyle.None;
        Opacity = 0;
        shellMessage = RegisterWindowMessage("SHELLHOOK");
    }

    // Never shown: Application.Run asks for the form to be visible, and the handle is all the shell hook needs.
    protected override void SetVisibleCore(bool value)
    {
        if (!IsHandleCreated) CreateHandle();
        base.SetVisibleCore(false);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        Write(RegisterShellHookWindow(Handle) ? "ready pid=" + System.Diagnostics.Process.GetCurrentProcess().Id : "could not register a shell hook window");
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        DeregisterShellHookWindow(Handle);
        base.OnHandleDestroyed(e);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == (int)shellMessage && m.WParam.ToInt64() == HSHELL_FLASH)
        {
            IntPtr window = m.LParam;
            uint pid;
            GetWindowThreadProcessId(window, out pid);
            uint front;
            GetWindowThreadProcessId(GetForegroundWindow(), out front);
            StringBuilder title = new StringBuilder(256);
            GetWindowText(window, title, title.Capacity);
            Write("flash hwnd=" + window.ToInt64() + " pid=" + pid + " foreground_pid=" + front + " title=" + title);
        }
        base.WndProc(ref m);
    }

    void Write(string line)
    {
        lock (gate) File.AppendAllText(log, DateTime.UtcNow.ToString("o") + " " + line + Environment.NewLine);
    }

    /// The self-test's window: minimized from the start (a taskbar button, nothing on screen), it flashes its button three
    /// times and closes.
    class Flasher : Form
    {
        [StructLayout(LayoutKind.Sequential)]
        struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
        [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FLASHWINFO info);

        public Flasher()
        {
            Text = "ArtDaddy QA taskbar self-test";
            WindowState = FormWindowState.Minimized;
            ShowInTaskbar = true;
            System.Windows.Forms.Timer flash = new System.Windows.Forms.Timer { Interval = 1500 };
            flash.Tick += (s, e) =>
            {
                flash.Stop();
                FLASHWINFO info = new FLASHWINFO { hwnd = Handle, dwFlags = 2 /* FLASHW_TRAY */, uCount = 3, dwTimeout = 0 };
                info.cbSize = (uint)Marshal.SizeOf(info);
                FlashWindowEx(ref info);
                System.Windows.Forms.Timer close = new System.Windows.Forms.Timer { Interval = 3000 };
                close.Tick += (s2, e2) => { close.Stop(); Close(); };
                close.Start();
            };
            flash.Start();
        }
    }

    [STAThread]
    public static void Main(string[] args)
    {
        if (args.Length < 1) { Console.Error.WriteLine("usage: flashWatch.exe <log file> [--selftest]"); Environment.Exit(2); }
        FlashWatch watch = new FlashWatch(Path.GetFullPath(args[0]));
        if (args.Length > 1 && args[1] == "--selftest")
        {
            Thread other = new Thread(() => Application.Run(new Flasher()));
            other.SetApartmentState(ApartmentState.STA);
            other.IsBackground = true;
            other.Start();
        }
        Application.Run(watch);
    }
}

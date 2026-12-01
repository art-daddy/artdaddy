// The export lane's slow PC (art-daddy/backlog#286): a stand-in for the bundled ffmpeg that lets a scenario make the
// REAL app's export slow, hung or starved of its disk, the way the builder's real-ffmpeg repro does
// (src/timeline/exportStall.smoke.e2e.ts), while the app's own job object, sampler, output broker and page do everything
// else.
//
// stage.mjs puts it in a COPY of a built app folder as `artdaddy-ffmpeg.exe`, beside the shipped ffmpeg renamed
// `artdaddy-ffmpeg-real.exe`; never in the shared build folder. Every ffmpeg the app starts goes through it:
// - A command that is not an export (a probe, a thumbnail, the finished-file check) runs as it came, unchanged.
// - An export (its output is the app's own broker, `ftp://export:<secret>@127.0.0.1:<port>/...`) runs pinned to the
//   processors in `slowpc\config.txt` (`affinity=0x3`) with `-threads N` added before the output (`threads=2`): the
//   repro's small PC. Its output goes through a relay in this process to the app's broker, so every byte the broker
//   takes, and counts, came through the relay. `slowpc\control.txt` says what the relay and the encoder do now, read
//   every quarter second:
//     open              the relay passes everything (the default)
//     trickle <B/s>     the relay takes at most that many bytes a second from ffmpeg: a slow disk
//     blocked           the relay takes nothing: a disk that takes nothing
//     suspend           the encoder is suspended (NtSuspendProcess): a hung export
//     duty <run> <per>  the encoder runs <run> ms of every <per> ms: a slow phase
// - The real ffmpeg is in a job of this process's own that kills it when this process ends, so a cancel that ends this
//   process ends it too. It inherits this process's standard handles: the app reads its progress and errors directly.
// - Nothing is printed: what it did goes to slowpc\logs\shim-<pid>.log (the broker's secret is never written).
//
// Its own cost inside the export's job is kept near nothing (a quarter-second look at the control file's time, threads
// that wait on sockets), so an idle export still reads as idle to the app.
//
// Built with the C# compiler every Windows PC has (.NET Framework 4): stage.mjs runs it. C# 5 only.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public static class FfmpegShim
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    struct BASIC_LIMIT
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong R, W, O, RB, WB, OB; }
    [StructLayout(LayoutKind.Sequential)]
    struct EXTENDED_LIMIT
    {
        public BASIC_LIMIT Basic; public IO_COUNTERS Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref EXTENDED_LIMIT info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessAffinityMask(IntPtr process, UIntPtr mask);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr process);
    [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr process);

    const uint CREATE_SUSPENDED = 0x4, CREATE_NO_WINDOW = 0x08000000, STARTF_USESTDHANDLES = 0x100;
    const uint KILL_ON_JOB_CLOSE = 0x2000;

    static readonly string Here = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string SlowDir = Path.Combine(Here, "slowpc");
    static readonly Encoding Latin1 = Encoding.GetEncoding(28591);
    // What the relay takes from ffmpeg: -1 everything, 0 nothing, >0 bytes a second.
    static volatile int rate = -1;
    static long relayed;
    static int brokerPort;
    static StreamWriter log;
    static readonly object logLock = new object();

    static void Log(string text)
    {
        if (log == null) return;
        lock (logLock)
        {
            try { log.WriteLine(DateTime.UtcNow.ToString("o") + " " + text); log.Flush(); } catch (Exception) { }
        }
    }

    public static int Main()
    {
        string rest = AfterProgram(Environment.CommandLine);
        Match url = Regex.Match(rest, "ftp://export:[^@\\s\"]+@127\\.0\\.0\\.1:(\\d+)/");
        bool export = url.Success;
        try
        {
            Directory.CreateDirectory(Path.Combine(SlowDir, "logs"));
            log = new StreamWriter(new FileStream(Path.Combine(SlowDir, "logs",
                "shim-" + Process.GetCurrentProcess().Id + ".log"), FileMode.Create, FileAccess.Write, FileShare.Read));
        }
        catch (Exception) { log = null; }
        Log((export ? "export" : "plain") + " run");

        TcpListener relay = null;
        ulong affinity = 0;
        if (export)
        {
            string config = ReadAll(Path.Combine(SlowDir, "config.txt"));
            affinity = ParseNumber(Setting(config, "affinity", "0x3"));
            int threads = (int)ParseNumber(Setting(config, "threads", "2"));
            brokerPort = int.Parse(url.Groups[1].Value);
            relay = new TcpListener(IPAddress.Loopback, 0);
            relay.Start(16);
            // The real ffmpeg inherits this process's inheritable handles: never this listener.
            SetHandleInformation(relay.Server.Handle, 1, 0);
            int relayPort = ((IPEndPoint)relay.LocalEndpoint).Port;
            Group port = url.Groups[1];
            rest = rest.Substring(0, port.Index) + relayPort + rest.Substring(port.Index + port.Length);
            int at = url.Index;
            if (at > 0 && rest[at - 1] == '"') at--;
            if (threads > 0) rest = rest.Substring(0, at) + "-threads " + threads + " " + rest.Substring(at);
            Log("broker port " + brokerPort + ", relay port " + relayPort + ", threads " + threads + ", affinity 0x" +
                affinity.ToString("x"));
        }

        string real = Path.Combine(Here, "artdaddy-ffmpeg-real.exe");
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        EXTENDED_LIMIT limits = new EXTENDED_LIMIT();
        limits.Basic.LimitFlags = KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(EXTENDED_LIMIT))))
            Log("could not set the shim's own job: error " + Marshal.GetLastWin32Error());

        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = (int)STARTF_USESTDHANDLES;
        si.hStdInput = GetStdHandle(-10);
        si.hStdOutput = GetStdHandle(-11);
        si.hStdError = GetStdHandle(-12);
        foreach (IntPtr h in new[] { si.hStdInput, si.hStdOutput, si.hStdError })
            if (h != IntPtr.Zero && h != new IntPtr(-1)) SetHandleInformation(h, 1, 1);
        PROCESS_INFORMATION pi;
        StringBuilder line = new StringBuilder("\"" + real + "\"" + rest);
        if (!CreateProcess(real, line, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW,
                IntPtr.Zero, null, ref si, out pi))
        {
            Log("could not start the real ffmpeg: error " + Marshal.GetLastWin32Error());
            return 1;
        }
        if (!AssignProcessToJobObject(job, pi.hProcess))
            Log("could not put the real ffmpeg in the shim's job: error " + Marshal.GetLastWin32Error());
        if (export && affinity != 0 && !SetProcessAffinityMask(pi.hProcess, new UIntPtr(affinity)))
            Log("could not pin the real ffmpeg: error " + Marshal.GetLastWin32Error());
        ResumeThread(pi.hThread);
        Log("real ffmpeg pid " + pi.dwProcessId);

        bool[] ended = new bool[1];
        if (export)
        {
            TcpListener listening = relay;
            Start(delegate () { AcceptControl(listening); });
            IntPtr process = pi.hProcess;
            Start(delegate () { Control(process, ended); });
        }
        WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
        ended[0] = true;
        uint code;
        GetExitCodeProcess(pi.hProcess, out code);
        Log("real ffmpeg exited " + code + "; relayed " + Interlocked.Read(ref relayed) + " bytes to the broker");
        Thread.Sleep(200);
        return (int)code;
    }

    /// The command line after the program's own name, as the app wrote it.
    static string AfterProgram(string raw)
    {
        raw = raw.TrimStart();
        if (raw.StartsWith("\""))
        {
            int close = raw.IndexOf('"', 1);
            return close < 0 ? "" : raw.Substring(close + 1);
        }
        int space = raw.IndexOfAny(new[] { ' ', '\t' });
        return space < 0 ? "" : raw.Substring(space);
    }

    static string ReadAll(string file)
    {
        try { return File.ReadAllText(file); } catch (Exception) { return ""; }
    }

    static string Setting(string text, string name, string fallback)
    {
        Match m = Regex.Match(text, "(?m)^\\s*" + name + "\\s*=\\s*(\\S+)");
        return m.Success ? m.Groups[1].Value : fallback;
    }

    static ulong ParseNumber(string s)
    {
        s = s.Trim();
        return s.StartsWith("0x", StringComparison.OrdinalIgnoreCase)
            ? Convert.ToUInt64(s.Substring(2), 16)
            : Convert.ToUInt64(s, 10);
    }

    static int Word(string[] words, int i)
    {
        int value;
        return words.Length > i && int.TryParse(words[i], out value) ? value : 0;
    }

    /// The control file, a quarter second at a time (only its time is read until it changes), and what it asks of the
    /// encoder: suspended, a duty cycle, or running.
    static void Control(IntPtr process, bool[] ended)
    {
        string file = Path.Combine(SlowDir, "control.txt");
        long stamp = -1;
        string mode = "open";
        int run = 1, period = 2;
        bool suspended = false;
        Stopwatch clock = Stopwatch.StartNew();
        long dutyFrom = 0, nextLog = 5000, lastLogged = -1, nextLook = 0;
        while (!ended[0])
        {
            long now = clock.ElapsedMilliseconds;
            long seen = stamp;
            if (now >= nextLook)
            {
                nextLook = now + 250;
                try { seen = File.Exists(file) ? File.GetLastWriteTimeUtc(file).Ticks : 0; } catch (Exception) { }
            }
            if (seen != stamp)
            {
                stamp = seen;
                string[] words = ReadAll(file).Trim().Split(new[] { ' ', '\t', '\r', '\n' },
                    StringSplitOptions.RemoveEmptyEntries);
                string next = words.Length > 0 ? words[0].ToLowerInvariant() : "open";
                if (next != "trickle" && next != "blocked" && next != "suspend" && next != "duty") next = "open";
                rate = next == "trickle" ? Math.Max(1, Word(words, 1)) : next == "blocked" ? 0 : -1;
                if (next == "duty")
                {
                    run = Math.Max(1, Word(words, 1));
                    period = Math.Max(run + 1, Word(words, 2));
                    dutyFrom = now;
                }
                Log("mode " + string.Join(" ", words) + " (relayed so far " + Interlocked.Read(ref relayed) + ")");
                mode = next;
            }
            bool wantRunning = mode == "suspend" ? false
                : mode == "duty" ? ((now - dutyFrom) % period) < run
                : true;
            if (!wantRunning && !suspended) { NtSuspendProcess(process); suspended = true; }
            else if (wantRunning && suspended) { NtResumeProcess(process); suspended = false; }
            if (now >= nextLog)
            {
                nextLog = now + 5000;
                long total = Interlocked.Read(ref relayed);
                if (total != lastLogged) { Log("relayed " + total); lastLogged = total; }
            }
            Thread.Sleep(mode == "duty" ? 10 : 250);
        }
        if (suspended) NtResumeProcess(process);
    }

    static void AcceptControl(TcpListener relay)
    {
        while (true)
        {
            Socket client;
            try { client = relay.AcceptSocket(); } catch (Exception) { return; }
            Socket up = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
            try
            {
                up.NoDelay = true;
                client.NoDelay = true;
                up.Connect(IPAddress.Loopback, brokerPort);
            }
            catch (Exception e) { Log("control connection to the broker failed: " + e.Message); client.Close(); continue; }
            Socket c = client, u = up;
            Start(delegate () { Pump(c, u, false); });
            Start(delegate () { Replies(u, c); });
        }
    }

    static void Start(ThreadStart body)
    {
        Thread t = new Thread(body);
        t.IsBackground = true;
        t.Start();
    }

    /// The broker's replies to ffmpeg, line by line: a passive-mode reply names a data port of the relay's own instead
    /// of the broker's, and the relay joins the two when ffmpeg connects.
    static void Replies(Socket up, Socket client)
    {
        byte[] buf = new byte[4096];
        string pending = "";
        try
        {
            while (true)
            {
                int n = up.Receive(buf);
                if (n <= 0) break;
                pending += Latin1.GetString(buf, 0, n);
                int end;
                while ((end = pending.IndexOf('\n')) >= 0)
                {
                    string reply = pending.Substring(0, end + 1);
                    pending = pending.Substring(end + 1);
                    Match pasv = Regex.Match(reply, "^227 .*\\((\\d+),(\\d+),(\\d+),(\\d+),(\\d+),(\\d+)\\)");
                    Match epsv = Regex.Match(reply, "^229 .*\\(\\|\\|\\|(\\d+)\\|\\)");
                    if (pasv.Success)
                    {
                        int local = Passive(int.Parse(pasv.Groups[5].Value) * 256 + int.Parse(pasv.Groups[6].Value));
                        reply = "227 Entering Passive Mode (127,0,0,1," + (local >> 8) + "," + (local & 255) + ")\r\n";
                    }
                    else if (epsv.Success)
                    {
                        int local = Passive(int.Parse(epsv.Groups[1].Value));
                        reply = "229 Entering Extended Passive Mode (|||" + local + "|)\r\n";
                    }
                    byte[] bytes = Latin1.GetBytes(reply);
                    client.Send(bytes);
                }
            }
        }
        catch (Exception) { }
        try { client.Shutdown(SocketShutdown.Send); } catch (Exception) { }
    }

    /// A data port of the relay's own for one transfer to or from the broker's `brokerData` port.
    static int Passive(int brokerData)
    {
        TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
        // A small window: ffmpeg is held back by what the relay takes, not by megabytes the PC buffers for it.
        listener.Server.ReceiveBufferSize = 8192;
        listener.Start(1);
        int local = ((IPEndPoint)listener.LocalEndpoint).Port;
        Start(delegate ()
        {
            Socket client;
            try { client = listener.AcceptSocket(); } catch (Exception) { return; } finally { listener.Stop(); }
            Socket up = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
            try
            {
                client.ReceiveBufferSize = 8192;
                up.SendBufferSize = 8192;
                up.Connect(IPAddress.Loopback, brokerData);
            }
            catch (Exception e) { Log("data connection to the broker failed: " + e.Message); client.Close(); return; }
            Start(delegate () { Pump(client, up, true); });
            Start(delegate () { Pump(up, client, false); });
        });
        return local;
    }

    /// Copy one direction until it ends. Toward the broker on a data connection, at most what the control file allows.
    static void Pump(Socket from, Socket to, bool toBroker)
    {
        byte[] buf = new byte[65536];
        double tokens = 0;
        Stopwatch clock = Stopwatch.StartNew();
        double last = 0;
        try
        {
            while (true)
            {
                int allow = buf.Length;
                int r = toBroker ? rate : -1;
                if (r == 0) { tokens = 0; Thread.Sleep(100); last = clock.Elapsed.TotalSeconds; continue; }
                if (r > 0)
                {
                    double now = clock.Elapsed.TotalSeconds;
                    // A tenth of a second's worth at a time: a few wake-ups a second, not a busy loop in the export's job.
                    double chunk = Math.Max(1.0, r / 10.0);
                    tokens = Math.Min(tokens + r * (now - last), chunk);
                    last = now;
                    allow = (int)Math.Floor(tokens);
                    if (allow < (int)chunk) { Thread.Sleep(50); continue; }
                }
                else last = clock.Elapsed.TotalSeconds;
                int n = from.Receive(buf, 0, Math.Min(allow, buf.Length), SocketFlags.None);
                if (n <= 0) break;
                int sent = 0;
                while (sent < n) sent += to.Send(buf, sent, n - sent, SocketFlags.None);
                if (toBroker) Interlocked.Add(ref relayed, n);
                if (r > 0) tokens -= n;
            }
        }
        catch (Exception) { }
        try { to.Shutdown(SocketShutdown.Send); } catch (Exception) { }
    }
}

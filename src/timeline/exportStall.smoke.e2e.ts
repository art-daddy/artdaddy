// Does the no-progress stop, and the stall signal the card and the assistant read, tell a SLOW export from a HUNG one?
// art-daddy/backlog#286 (a slow Intel PC lost five exports of one film to the 3-minute stop) and #284 (the assistant
// cancelled a working export after its time left jumped from 2 min to 75 min).
//
// It runs the export's own command (buildRenderCommand: a 1080x1920 section with the watermark and the end card) on the
// SHIPPED ffmpeg and writes the file through a local FTP sink that speaks the protocol of the app's own writer on Windows
// (src-tauri/src/jobs/stream/output/broker.rs), so ffmpeg blocks on a slow disk the way it does in the app. Every 5 s it
// reads the process's processor time, bytes read and page faults (the counters src-tauri/src/jobs/stream/activity.rs
// reads from the export's job) and the bytes that reached the file, and prints them into the progress stream as the
// app process does. All of it goes to the page's own code on the real clock: the watch that stops an export (RunWatch),
// the store and its time-left rule, and the card's words.
//
// OFF unless ARTDADDY_STALL_REPRO=1, Windows only: every case takes minutes.
//   ARTDADDY_STALL_REPRO=1 npx vitest run --config vitest.smoke.config.ts src/timeline/exportStall.smoke.e2e.ts
// ARTDADDY_STALL_DIR keeps the media and each run's log (default: a folder under the system's temporary folder).
// ARTDADDY_STALL_CASES picks cases by name (comma-separated). ARTDADDY_STALL_AFFINITY (a processor mask, default 0x3: two
// logical processors) and ARTDADDY_STALL_THREADS (default 2) hold ffmpeg to a small PC; ARTDADDY_STALL_FREE_GB, when set,
// starts a process that holds memory until only that much is free.
//
// The cases assert what the app must do. On a checkout before this change the slow cases fail: that is the repro.
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { brandRatio, endcardFile, watermarkFile } from "./branding";
import * as activity from "./exportActivity";
import { ExportTrace, RunWatch, type StallKind } from "./exportTrace";
import {
  QUIET_SECONDS,
  describeStageLine,
  describeTimeLeft,
  quietSeconds,
  timeLeftNow,
} from "./exportWords";
import type { Timeline } from "./model";
import { buildRenderCommand, exportProgressReporter } from "./render";
import { useExportJob } from "../store/exportJob";
import { shippedSidecar } from "../test/sidecars";

const ON = process.env.ARTDADDY_STALL_REPRO === "1" && process.platform === "win32";
const FF = ON ? shippedSidecar("ffmpeg") : null;
const FP = ON ? shippedSidecar("ffprobe") : null;
const CASES = (process.env.ARTDADDY_STALL_CASES ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
const wanted = (name: string) => CASES.length === 0 || CASES.includes(name);
const AFFINITY = BigInt(process.env.ARTDADDY_STALL_AFFINITY ?? "0x3");
const THREADS = Number(process.env.ARTDADDY_STALL_THREADS ?? "2");
const FREE_GB = process.env.ARTDADDY_STALL_FREE_GB
  ? Number(process.env.ARTDADDY_STALL_FREE_GB)
  : null;
const ROOT = process.env.ARTDADDY_STALL_DIR ?? path.join(os.tmpdir(), "artdaddy-stall-repro");
// This checkout's marks carry four numbers (processor, reads, page faults, bytes written to the file) where it reads them; two before.
const FOUR_NUMBERS = "BUSY_WINDOW_SECONDS" in activity;
const TICK_MS = 5_000;
const W = 1080;
const H = 1920;
const FPS = 30;

/** One sample of the export's process, as the app process reads it from the export's job. */
interface Used {
  cpuMs: number;
  readBytes: number;
  faults: number;
  workingSet: number;
}

/** A PowerShell that reads ffmpeg's counters and suspends, resumes and pins it, one line in and one line out. */
class ProcessDesk {
  private readonly ps: ChildProcessWithoutNullStreams;
  private pending: ((line: string) => void)[] = [];
  private buffer = "";

  constructor(dir: string) {
    const script = path.join(dir, "desk.ps1");
    fs.writeFileSync(script, DESK_SCRIPT);
    this.ps = spawn(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
      { windowsHide: true },
    );
    this.ps.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let at: number;
      while ((at = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, at).trim();
        this.buffer = this.buffer.slice(at + 1);
        this.pending.shift()?.(line);
      }
    });
  }

  private ask(command: string): Promise<string> {
    return new Promise((resolve) => {
      this.pending.push(resolve);
      this.ps.stdin.write(`${command}\n`);
    });
  }

  async sample(pid: number): Promise<Used | null> {
    const [cpuMs, readBytes, faults, workingSet] = (await this.ask(`sample ${pid}`))
      .split(" ")
      .map(Number);
    return Number.isFinite(cpuMs) ? { cpuMs, readBytes, faults, workingSet } : null;
  }
  suspend = (pid: number) => this.ask(`suspend ${pid}`);
  resume = (pid: number) => this.ask(`resume ${pid}`);
  pin = (pid: number, mask: bigint) => this.ask(`affinity ${pid} ${mask}`);
  close(): void {
    this.ps.stdin.end();
    this.ps.kill();
  }
}

const DESK_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Desk {
  [StructLayout(LayoutKind.Sequential)] public struct IO { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] public struct MEM { public uint cb; public uint PageFaultCount; public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage, QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage; }
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] public static extern bool GetProcessIoCounters(IntPtr h, out IO io);
  [DllImport("kernel32.dll")] public static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
  [DllImport("psapi.dll")] public static extern bool GetProcessMemoryInfo(IntPtr h, out MEM mem, uint cb);
  [DllImport("kernel32.dll")] public static extern bool SetProcessAffinityMask(IntPtr h, UIntPtr mask);
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
  public static string Sample(IntPtr h) {
    long created, exited, kernel, user; IO io; MEM mem;
    if (!GetProcessTimes(h, out created, out exited, out kernel, out user)) return "x";
    if (!GetProcessIoCounters(h, out io)) return "x";
    if (!GetProcessMemoryInfo(h, out mem, (uint)Marshal.SizeOf(typeof(MEM)))) return "x";
    return String.Format("{0} {1} {2} {3}", (kernel + user) / 10000, io.ReadBytes, mem.PageFaultCount, (ulong)mem.WorkingSetSize);
  }
}
"@
$handles = @{}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $parts = $line.Split(' ')
  $id = [int]$parts[1]
  if (-not $handles.ContainsKey($id)) { $handles[$id] = [Desk]::OpenProcess(0x1F0FFF, $false, $id) }
  $h = $handles[$id]
  $answer = switch ($parts[0]) {
    'sample' { [Desk]::Sample($h) }
    'suspend' { [Desk]::NtSuspendProcess($h) }
    'resume' { [Desk]::NtResumeProcess($h) }
    'affinity' { [Desk]::SetProcessAffinityMask($h, [UIntPtr][uint64]$parts[2]) }
    default { 'x' }
  }
  [Console]::Out.WriteLine([string]$answer)
  [Console]::Out.Flush()
}
`;

type SinkMode =
  { kind: "open" } | { kind: "trickle"; bytesPerSecond: number } | { kind: "blocked" };

/** One file, written by ffmpeg over FTP the way the app's own writer takes it on Windows (the same replies to the same
 *  commands), that can be told to take the bytes slowly or not at all. `written` is what reached the file. */
class FtpSink {
  readonly password = `pw${Math.random().toString(36).slice(2, 12)}`;
  written = 0;
  extent = 0;
  uploads = 0;
  readbacks = 0;
  mode: SinkMode = { kind: "open" };
  private readonly fd: number;
  private readonly server = net.createServer((socket) => this.control(socket));
  private readonly pumps = new Set<() => void>();
  private budget = 0;
  private readonly timer: ReturnType<typeof setInterval>;
  private port = 0;

  constructor(readonly file: string) {
    this.fd = fs.openSync(file, "w+");
    this.timer = setInterval(() => {
      const mode = this.mode;
      this.budget =
        mode.kind === "trickle"
          ? Math.min(this.budget + mode.bytesPerSecond / 10, mode.bytesPerSecond)
          : 0;
      for (const pump of this.pumps) pump();
    }, 100);
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  url(): string {
    return `ftp://export:${this.password}@127.0.0.1:${this.port}/output.mp4`;
  }

  close(): void {
    clearInterval(this.timer);
    this.server.close();
    fs.closeSync(this.fd);
  }

  /** How many bytes may be written now. */
  private allowance(): number {
    return this.mode.kind === "open"
      ? Number.POSITIVE_INFINITY
      : this.mode.kind === "trickle"
        ? Math.floor(this.budget)
        : 0;
  }

  private control(socket: net.Socket): void {
    socket.setNoDelay(true);
    socket.on("error", () => {});
    const send = (code: number, text: string) => {
      if (!socket.destroyed) socket.write(`${code} ${text}\r\n`);
    };
    send(220, "Native single-file output");
    let user = false;
    let allowed = false;
    let restart = 0;
    // ffmpeg connects to the data port as soon as it is told it, before it sends STOR: the connection is taken when it comes.
    let passive: { listener: net.Server; accepted: Promise<net.Socket> } | null = null;
    let transfer: { finish: (abort: boolean) => Promise<void> } | null = null;
    const lines: string[] = [];
    let text = "";
    let working = false;
    const work = async () => {
      if (working) return;
      working = true;
      try {
        while (lines.length > 0) {
          const line = lines.shift()!;
          const space = line.indexOf(" ");
          const verb = (space < 0 ? line : line.slice(0, space)).toUpperCase();
          const value = space < 0 ? "" : line.slice(space + 1);
          if (verb === "USER") {
            user = value === "export";
            allowed = false;
            send(user ? 331 : 530, "User status");
          } else if (verb === "PASS") {
            allowed = user && value === this.password;
            send(allowed ? 230 : 530, "Authentication status");
          } else if (!allowed) send(530, "Authentication required");
          else if (verb === "TYPE") send(value === "I" ? 200 : 504, "Binary transfer required");
          else if (verb === "FEAT")
            socket.write("211-Features\r\n SIZE\r\n REST STREAM\r\n211 End\r\n");
          else if (verb === "PWD") send(257, '"/"');
          else if (verb === "CWD") send(value === "/" ? 250 : 550, "Virtual root only");
          else if (verb === "SYST") send(215, "UNIX Type: L8");
          else if (verb === "SIZE") send(213, String(this.extent));
          else if (verb === "REST") {
            restart = Number(value);
            send(350, "Bounded restart accepted");
          } else if (verb === "EPSV" || verb === "PASV") {
            passive?.listener.close();
            const listener = net.createServer({ pauseOnConnect: true });
            const accepted = new Promise<net.Socket>((resolve) =>
              listener.once("connection", resolve),
            );
            await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
            passive = { listener, accepted };
            const port = (listener.address() as net.AddressInfo).port;
            if (verb === "EPSV") send(229, `Entering Extended Passive Mode (|||${port}|)`);
            else send(227, `Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`);
          } else if (verb === "STOR" || verb === "RETR") {
            const channel = passive;
            passive = null;
            if (!channel) {
              send(550, "Unknown virtual file or missing data channel");
              continue;
            }
            if (transfer) await transfer.finish(false);
            const data = await channel.accepted;
            channel.listener.close();
            send(150, "Opening bounded data channel");
            transfer =
              verb === "STOR"
                ? this.upload(data, restart, send)
                : this.readback(data, restart, send);
            restart = 0;
          } else if (verb === "ABOR") {
            if (transfer) {
              const ending = transfer;
              transfer = null;
              await ending.finish(true);
            } else send(225, "Data transfer aborted");
          } else if (verb === "QUIT") {
            send(221, "Done");
            socket.end();
            return;
          } else send(502, "Command not supported");
        }
      } finally {
        working = false;
      }
    };
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      let at: number;
      while ((at = text.indexOf("\n")) >= 0) {
        lines.push(text.slice(0, at).replace(/\r$/, ""));
        text = text.slice(at + 1);
      }
      void work();
    });
  }

  private upload(
    data: net.Socket,
    from: number,
    send: (code: number, text: string) => void,
  ): { finish: (abort: boolean) => Promise<void> } {
    this.uploads++;
    data.on("error", () => {});
    const queue: Buffer[] = [];
    let queued = 0;
    let offset = from;
    let ended = false;
    let terminal = false;
    let abortRequested = false;
    let settle: () => void = () => {};
    const done = new Promise<void>((resolve) => (settle = resolve));
    const HIGH = 256 * 1024;
    const pump = () => {
      let allowance = this.allowance();
      while (queued > 0 && allowance > 0) {
        const head = queue[0];
        const count = Math.min(head.length, allowance);
        fs.writeSync(this.fd, head, 0, count, offset);
        offset += count;
        this.written += count;
        this.extent = Math.max(this.extent, offset);
        queued -= count;
        allowance -= count;
        if (this.mode.kind === "trickle") this.budget -= count;
        if (count === head.length) queue.shift();
        else queue[0] = head.subarray(count);
      }
      if (queued < HIGH / 2 && data.isPaused() && !ended) data.resume();
      if (ended && queued === 0 && !terminal) {
        terminal = true;
        this.pumps.delete(pump);
        send(abortRequested ? 225 : 226, "Transfer complete");
        data.end();
        settle();
      }
    };
    this.pumps.add(pump);
    data.on("data", (chunk: Buffer) => {
      queue.push(chunk);
      queued += chunk.length;
      if (queued >= HIGH) data.pause();
      pump();
    });
    const end = () => {
      ended = true;
      pump();
    };
    data.on("end", end);
    data.on("close", end);
    data.resume();
    return {
      finish: async (abort) => {
        const before = terminal;
        if (abort) abortRequested = true;
        await done;
        if (abort && before) send(225, "Data transfer aborted");
      },
    };
  }

  private readback(
    data: net.Socket,
    from: number,
    send: (code: number, text: string) => void,
  ): { finish: (abort: boolean) => Promise<void> } {
    this.readbacks++;
    data.on("error", () => {});
    const end = this.extent;
    let stop = false;
    const done = (async () => {
      data.resume();
      for (let at = from; at < end && !stop;) {
        const chunk = Buffer.alloc(Math.min(65536, end - at));
        const count = fs.readSync(this.fd, chunk, 0, chunk.length, at);
        if (count <= 0) break;
        if (!data.write(chunk.subarray(0, count)))
          await new Promise<void>((resolve) => data.once("drain", resolve));
        at += count;
      }
      data.end();
      send(226, "Transfer complete");
    })();
    return {
      finish: async (abort) => {
        if (abort) {
          stop = true;
          data.destroy();
        }
        await done.catch(() => {});
      },
    };
  }
}

/** What is done to the export once it has made `atFraction` of the file, for `seconds`. */
interface Interference {
  readonly atFraction: number;
  readonly seconds: number;
  readonly kind: "trickle" | "blocked" | "suspend";
  readonly bytesPerSecond?: number;
}

/** One look every 5 s: what the page would say, from what it was fed. */
interface Look {
  t: number;
  frame: number;
  percent: number | null;
  written: number;
  cpuMsPerS: number | null;
  faultsPerS: number | null;
  readKiBPerS: number | null;
  workingSetMiB: number | null;
  busy: boolean | null;
  quietS: number;
  card: string;
  timeLeft: string;
  timeLeftS: number | null;
  /** What the assistant's list says of the quiet: the field each version gives (exportQueue.ts, listExportOutcomes). */
  assistant: string;
  interfering: boolean;
}

interface Outcome {
  name: string;
  args: string[];
  code: number | null;
  stopped: { kind: StallKind; seconds: number; percent: number; atS: number } | null;
  looks: Look[];
  trace: ReturnType<ExportTrace["snapshot"]>;
  /** When the main timeline's last frame, the end card's last frame, ffmpeg's `progress=end` and the exit came, in s from the start. */
  times: { firstFrame?: number; mainDone?: number; cardDone?: number; end?: number; exit?: number };
  interference: { from?: number; to?: number };
  fileBytes: number;
  probedSeconds: number | null;
  plannedSeconds: number;
  /** The processor ffmpeg used while it was held back and made no new picture, ms a second (null when not measured). */
  heldCpuMsPerS: number | null;
}

function run(
  program: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("error", (e) => resolve({ code: -1, stdout, stderr: String(e) }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function seconds(file: string): Promise<number | null> {
  const r = await run(FP!, [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "csv=p=0",
    file,
  ]);
  const d = Number(r.stdout.trim());
  return r.code === 0 && Number.isFinite(d) ? d : null;
}

/** A source clip heavy enough to make big frames: moving test pattern with grain, and a tone. */
async function makeSource(dir: string, duration: number): Promise<string> {
  const file = path.join(dir, `source-${duration}s.mp4`);
  if (fs.existsSync(file) && ((await seconds(file)) ?? 0) >= duration - 0.1) return file;
  const r = await run(FF!, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${W}x${H}:rate=${FPS}:duration=${duration}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:sample_rate=48000:duration=${duration}`,
    "-vf",
    "noise=alls=14:allf=t+u",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "26",
    "-g",
    "60",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    file,
  ]);
  if (r.code !== 0) throw new Error(`source render failed: ${r.stderr.slice(-600)}`);
  return file;
}

function section(src: string, duration: number): Timeline {
  const clip = (id: string, kind?: "audio") => ({
    id,
    ...(kind ? { kind } : {}),
    media_ref: src,
    source_in: 0,
    source_out: duration,
    timeline_in: 0,
    timeline_out: duration,
  });
  return {
    canvas: { width: W, height: H, fps: FPS },
    tracks: [
      { id: "v0", kind: "video", z: 0, clips: [clip("picture")] },
      { id: "a0", kind: "audio", z: 0, clips: [clip("sound", "audio")] },
    ],
  } as unknown as Timeline;
}

/** Hold memory until only `freeGb` is free (no more than 40 GiB). */
function holdMemory(freeGb: number): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const os=require("os");const keep=[];while(os.freemem()/2**30>${freeGb}+1&&keep.length<40)keep.push(Buffer.alloc(2**30,1));` +
        `console.log("held "+keep.length+" GiB, free "+(os.freemem()/2**30).toFixed(1)+" GiB");setInterval(()=>{},1<<30);`,
    ],
    { windowsHide: true },
  );
  return new Promise((resolve) => {
    child.stdout!.once("data", (line) => {
      console.log(`[stall repro] memory: ${String(line).trim()}`);
      resolve(child);
    });
  });
}

/** Render `timeline` the way the app does, with the page's own watch, store and words reading it, and `interference`
 *  done to it on the way. */
async function exportOnce(
  name: string,
  dir: string,
  desk: ProcessDesk,
  timeline: Timeline,
  interference?: Interference,
): Promise<Outcome> {
  const runDir = path.join(dir, name);
  fs.mkdirSync(runDir, { recursive: true });
  const out = path.join(runDir, "film.mp4");
  const brand = path.resolve(process.cwd(), "src-tauri/resources/brand");
  const ratio = brandRatio(W, H);
  const endcard = path.join(brand, endcardFile(ratio));
  const plan = buildRenderCommand(timeline, out, {
    branding: {
      watermark: path.join(brand, watermarkFile(ratio)),
      endcard,
      endcardDuration: (await seconds(endcard))!,
    },
  });
  const sink = new FtpSink(path.join(runDir, "written.mp4"));
  await sink.listen();
  // As the app's writer does: the last argument is the file, and ffmpeg is pointed at the sink instead.
  const args = [...plan.args];
  args.splice(
    args.length - 1,
    1,
    "-threads",
    String(THREADS),
    "-ftp-write-seekable",
    "1",
    "-protocol_whitelist",
    "ftp,tcp",
    sink.url(),
  );
  const jobId = `stall-${name}`;
  const store = useExportJob.getState;
  store().reset();
  store().beginLive(jobId);
  const trace = new ExportTrace();
  const started = Date.now();
  const at = () => Math.round((Date.now() - started) / 100) / 10;
  const outcome: Outcome = {
    name,
    args: args.map((arg) => arg.replace(sink.password, "<pw>")),
    code: null,
    stopped: null,
    looks: [],
    trace: [],
    times: {},
    interference: {},
    fileBytes: 0,
    probedSeconds: null,
    plannedSeconds: plan.duration,
    heldCpuMsPerS: null,
  };
  const child = spawn(FF!, args, { cwd: runDir, windowsHide: true });
  const pid = child.pid!;
  await desk.pin(pid, AFFINITY);
  let held = false;
  const watch = new RunWatch(
    trace,
    plan.duration * 1000,
    Date.now,
    () => store().setLiveStage(jobId, "rendering"),
    {
      enforce: () => true,
      idleRule: () => true,
      onStall: (kind, s, percent) => {
        outcome.stopped = { kind, seconds: s, percent, atS: at() };
        void (async () => {
          if (held) await desk.resume(pid);
          child.kill();
        })();
      },
    },
  );
  const read = exportProgressReporter(plan);
  const mainFrames = Math.round(
    Math.max(...timeline.tracks.flatMap((t) => (t.clips ?? []).map((c) => c.timeline_out))) * FPS,
  );
  const allFrames = Math.round(plan.duration * FPS);
  let stdoutText = "";
  const feed = (text: string) => {
    watch.chunk(text);
    read(text);
  };
  child.stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    feed(text);
    stdoutText = (stdoutText + text).slice(-4096);
    for (const m of text.matchAll(/^frame=(\d+)/gm)) {
      const frame = Number(m[1]);
      if (frame >= 1) outcome.times.firstFrame ??= at();
      if (frame >= mainFrames) outcome.times.mainDone ??= at();
      if (frame >= allFrames) outcome.times.cardDone ??= at();
    }
    if (/^progress=end/m.test(text)) outcome.times.end ??= at();
  });
  let stderr = "";
  child.stderr.on(
    "data",
    (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-8192)),
  );
  const exited = new Promise<number | null>((resolve) =>
    child.on("close", (code) => resolve(code)),
  );

  let last: { t: number; used: Used } | null = null;
  const look = async () => {
    const now = Date.now();
    const used = await desk.sample(pid);
    if (used) {
      // The app process's mark, in this checkout's form.
      feed(
        `${activity.formatActivityMark(
          FOUR_NUMBERS
            ? ({
                cpuMs: used.cpuMs,
                readBytes: used.readBytes,
                faults: used.faults,
                outBytes: sink.written,
              } as Parameters<typeof activity.formatActivityMark>[0])
            : { cpuMs: used.cpuMs, readBytes: used.readBytes },
        )}\n`,
      );
    }
    watch.tick();
    store().setLiveBusy(jobId, watch.busy());
    const live = store().live;
    const left = live ? timeLeftNow(live, now) : null;
    const quietS = live ? quietSeconds(live, now) : 0;
    const busy = live?.busy ?? null;
    const dt = last && used ? (now - last.t) / 1000 : null;
    outcome.looks.push({
      t: at(),
      frame: live?.frame ?? 0,
      percent: live?.fraction == null ? null : Math.round(live.fraction * 1000) / 10,
      written: sink.written,
      cpuMsPerS:
        dt && used && last ? Math.round(((used.cpuMs - last.used.cpuMs) / dt) * 10) / 10 : null,
      faultsPerS:
        dt && used && last ? Math.round(((used.faults - last.used.faults) / dt) * 10) / 10 : null,
      readKiBPerS:
        dt && used && last ? Math.round((used.readBytes - last.used.readBytes) / dt / 1024) : null,
      workingSetMiB: used ? Math.round(used.workingSet / 2 ** 20) : null,
      busy,
      quietS,
      card: live ? describeStageLine(live, now) : "",
      timeLeft: left ? describeTimeLeft(left) : "",
      timeLeftS: left?.kind === "left" ? left.seconds : null,
      assistant:
        quietS < QUIET_SECONDS
          ? ""
          : busy === true
            ? "working"
            : busy === false || !FOUR_NUMBERS
              ? "stalled_for_s"
              : "quiet_for_s",
      interfering: interferenceOn,
    });
    if (used) last = { t: now, used };
    // The interference starts once the export has made its share of the file, and ends when its time is up.
    if (
      interference &&
      outcome.interference.from === undefined &&
      (live?.fraction ?? 0) >= interference.atFraction
    ) {
      outcome.interference.from = at();
      interferenceOn = true;
      if (interference.kind === "suspend") {
        await desk.suspend(pid);
        held = true;
      } else
        sink.mode =
          interference.kind === "trickle"
            ? { kind: "trickle", bytesPerSecond: interference.bytesPerSecond ?? 300 }
            : { kind: "blocked" };
    } else if (
      interference &&
      interferenceOn &&
      outcome.interference.from !== undefined &&
      at() - outcome.interference.from >= interference.seconds
    ) {
      outcome.interference.to = at();
      interferenceOn = false;
      if (held) {
        await desk.resume(pid);
        held = false;
      }
      sink.mode = { kind: "open" };
    }
  };
  let interferenceOn = false;
  await look();
  const timer = setInterval(() => void look(), TICK_MS);
  outcome.code = await exited;
  outcome.times.exit = at();
  clearInterval(timer);
  // What the process used while it was held and made no new picture: the looks of the hold whose frame count stood still.
  const still = outcome.looks.filter(
    (l, i) =>
      l.interfering && i > 0 && l.frame === outcome.looks[i - 1].frame && l.cpuMsPerS !== null,
  );
  if (still.length > 0)
    outcome.heldCpuMsPerS =
      Math.round((still.reduce((sum, l) => sum + l.cpuMsPerS!, 0) / still.length) * 100) / 100;
  watch.finish();
  outcome.trace = trace.snapshot();
  sink.close();
  store().endLive(jobId);
  if (outcome.code === 0) {
    fs.renameSync(path.join(runDir, "written.mp4"), out);
    outcome.fileBytes = fs.statSync(out).size;
    outcome.probedSeconds = await seconds(out);
  }
  fs.writeFileSync(
    path.join(runDir, "outcome.json"),
    JSON.stringify(
      { ...outcome, checkout: FOUR_NUMBERS ? "change" : "before", stderr, stdout: stdoutText },
      null,
      1,
    ),
  );
  console.log(`[stall repro] ${name}: ${summary(outcome)}`);
  return outcome;
}

function summary(o: Outcome): string {
  const said = new Set(o.looks.map((l) => l.card.replace(/\d+/g, "#")));
  return JSON.stringify({
    code: o.code,
    stopped: o.stopped,
    times: o.times,
    interference: o.interference,
    heldCpuMsPerS: o.heldCpuMsPerS,
    stalls: o.trace
      .filter((e) => e.e === "stall_detected")
      .map((e) => `${e.v || "logged"}@${e.n}s`),
    probed: o.probedSeconds,
    planned: o.plannedSeconds,
    cards: [...said],
    assistant: [...new Set(o.looks.map((l) => l.assistant).filter(Boolean))],
  });
}

/** The time left as the assistant reads it a minute apart: the largest step up from one reading to the next. */
function largestStepUp(o: Outcome): number {
  const figures = o.looks.filter((_, i) => i % 12 === 0).map((l) => l.timeLeftS);
  let largest = 1;
  for (let i = 1; i < figures.length; i++) {
    const before = figures[i - 1];
    const now = figures[i];
    if (before && now) largest = Math.max(largest, now / before);
  }
  return largest;
}

describe.runIf(ON && FF && FP)("an export on a slow PC (art-daddy/backlog#286, #284)", () => {
  let dir = "";
  let desk: ProcessDesk;
  let memory: ChildProcess | null = null;
  let src = "";
  // The section of #284: 48 s of timeline (ARTDADDY_STALL_SECONDS for a quick look at the harness itself).
  const DURATION = Number(process.env.ARTDADDY_STALL_SECONDS ?? "48");

  beforeAll(async () => {
    dir = ROOT;
    fs.mkdirSync(dir, { recursive: true });
    desk = new ProcessDesk(dir);
    src = await makeSource(dir, DURATION);
    if (FREE_GB !== null) memory = await holdMemory(FREE_GB);
    console.log(
      `[stall repro] checkout: ${FOUR_NUMBERS ? "this change" : "before it"}; ffmpeg pinned to mask 0x${AFFINITY.toString(16)} with -threads ${THREADS}` +
        `; ${os.cpus().length} logical processors, ${(os.freemem() / 2 ** 30).toFixed(1)} of ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB free`,
    );
  }, 600_000);

  afterAll(() => {
    memory?.kill();
    desk?.close();
  });

  it.runIf(wanted("slow_disk"))(
    "keeps going while the disk takes the file at 300 bytes a second for four minutes, says nothing of a stall, and finishes",
    async () => {
      const o = await exportOnce("slow_disk", dir, desk, section(src, DURATION), {
        atFraction: 0.3,
        seconds: 240,
        kind: "trickle",
        bytesPerSecond: 300,
      });
      expect(o.stopped, "the app stopped an export that was writing its file").toBeNull();
      expect(o.code).toBe(0);
      expect(o.probedSeconds).toBeCloseTo(o.plannedSeconds, 0);
      expect(o.trace.filter((e) => e.e === "stall_detected")).toEqual([]);
      expect(o.looks.filter((l) => /^No progress/.test(l.card))).toEqual([]);
      expect(o.looks.filter((l) => l.assistant === "stalled_for_s")).toEqual([]);
      expect(largestStepUp(o)).toBeLessThanOrEqual(2);
    },
    1_800_000,
  );

  it.runIf(wanted("hung"))(
    "still stops an ffmpeg that is suspended (no processor, no reads, nothing written), at three minutes of nothing",
    async () => {
      const o = await exportOnce("hung", dir, desk, section(src, DURATION), {
        atFraction: 0.3,
        seconds: 300,
        kind: "suspend",
      });
      expect(o.stopped?.kind).toBe("frozen");
      expect(o.stopped!.seconds).toBeGreaterThanOrEqual(180);
      expect(o.stopped!.seconds).toBeLessThan(200);
      // Before the stop the card said so, and the assistant was told it stalled.
      expect(o.looks.some((l) => /^No progress/.test(l.card))).toBe(true);
      expect(o.looks.some((l) => l.assistant === "stalled_for_s")).toBe(true);
    },
    1_800_000,
  );

  it.runIf(wanted("blocked_disk"))(
    "stops an export whose file takes nothing at all for over three minutes: ffmpeg waits on it with next to no processor",
    async () => {
      const o = await exportOnce("blocked_disk", dir, desk, section(src, DURATION), {
        atFraction: 0.3,
        seconds: 300,
        kind: "blocked",
      });
      expect(o.stopped?.kind).toBe("frozen");
      // What an ffmpeg that waits on its output uses while it waits: below the idle threshold this change reads.
      expect(o.heldCpuMsPerS).not.toBeNull();
      expect(o.heldCpuMsPerS!).toBeLessThan(5);
    },
    1_800_000,
  );

  it.runIf(wanted("plain"))(
    "times the end card and the final save of an export that nothing holds back on the small PC",
    async () => {
      const o = await exportOnce("plain", dir, desk, section(src, DURATION));
      expect(o.code).toBe(0);
      expect(o.stopped).toBeNull();
      expect(o.probedSeconds).toBeCloseTo(o.plannedSeconds, 0);
      const { mainDone, cardDone, end, exit } = o.times;
      console.log(
        `[stall repro] plain: end card ${(cardDone! - mainDone!).toFixed(1)} s, final save ${(exit! - cardDone!).toFixed(1)} s (progress=end at ${end} s)`,
      );
    },
    1_800_000,
  );
});

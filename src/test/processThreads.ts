// How a running process did its work: each of its threads' processor time and the process's memory peak, read from the operating
// system while it runs. A test that must show HOW a process worked (one thread busy or several), not only what it made, reads it here:
// the work a thread did does not depend on how busy the machine is, so a share of it is a reading CI can trust where a time is not.
//
//   Windows: one PowerShell reads the process's threads (.NET Process.Threads) and its peak working set every interval.
//   Linux:   /proc/<pid>/task/<tid>/stat (utime + stime) and /proc/<pid>/status (VmHWM), read from this process.
//   macOS:   `ps -M -p <pid>` (each thread's STIME and UTIME, in the order ps lists them); no peak.
// Each thread is kept at the most it was seen to have used, so a thread that ends before the process still counts what it did.
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

export interface ThreadUse {
  /** The processor milliseconds of every thread seen, each at the most it was seen to have used. */
  threadsMs: number[];
  /** The process's memory peak in bytes as the system counts it (Windows: peak working set; Linux: VmHWM); null where it is not read. */
  peakBytes: number | null;
  /** How many readings were taken while the process ran. */
  samples: number;
}

export interface ThreadWatch {
  /** Start reading `pid`, right after it started. */
  attach(pid: number): void;
  /** What was read, once the process has ended. */
  done(): Promise<ThreadUse>;
}

/** The share of all the processor time a reading saw that its busiest thread did (1: one thread did everything). */
export function busiestShare(use: ThreadUse): number {
  const total = use.threadsMs.reduce((sum, ms) => sum + ms, 0);
  return total > 0 ? Math.max(...use.threadsMs) / total : 1;
}

/** A watch for a process this test is about to start. Awaited BEFORE the process starts: the Windows reader takes a moment to come up,
 *  and starts reading the moment it is given the pid. */
export async function threadWatch(intervalMs = 50): Promise<ThreadWatch> {
  if (process.platform === "win32") return windowsWatch(intervalMs);
  if (process.platform === "linux") return linuxWatch(intervalMs);
  return psWatch(intervalMs);
}

function keepMost(seen: Map<string, number>, key: string, ms: number): void {
  if (Number.isFinite(ms) && ms > (seen.get(key) ?? -1)) seen.set(key, ms);
}

/** The Windows reader: told the pid on its input, it prints `S <peak working set> <thread id>:<processor ms> ...` every `ms`, then `END`. */
const windowsReader = (ms: number): string => `
$ErrorActionPreference = 'Stop'
[Console]::Out.WriteLine('READY'); [Console]::Out.Flush()
$id = [int]([Console]::In.ReadLine())
try { $p = [System.Diagnostics.Process]::GetProcessById($id) } catch { [Console]::Out.WriteLine('END'); exit 0 }
while ($true) {
  try { $p.Refresh(); if ($p.HasExited) { break }; $threads = @($p.Threads); $peak = $p.PeakWorkingSet64 } catch { break }
  $parts = foreach ($t in $threads) { try { '{0}:{1}' -f $t.Id, [long]$t.TotalProcessorTime.TotalMilliseconds } catch { } }
  [Console]::Out.WriteLine(('S {0} {1}' -f $peak, ($parts -join ' '))); [Console]::Out.Flush()
  Start-Sleep -Milliseconds ${ms}
}
[Console]::Out.WriteLine('END')
`;

async function windowsWatch(intervalMs: number): Promise<ThreadWatch> {
  const script = windowsReader(Math.max(10, Math.round(intervalMs)));
  const reader: ChildProcessWithoutNullStreams = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { windowsHide: true },
  );
  let out = "";
  let ready!: () => void;
  const isReady = new Promise<void>((resolve) => (ready = resolve));
  const ended = new Promise<void>((resolve) => reader.on("close", () => resolve()));
  reader.stdin.on("error", () => undefined);
  reader.stdout.on("data", (chunk) => {
    out += String(chunk);
    if (out.includes("READY")) ready();
  });
  reader.on("error", () => ready());
  await Promise.race([isReady, ended]);
  return {
    attach(pid) {
      reader.stdin.write(`${pid}\n`);
    },
    async done() {
      await ended;
      const seen = new Map<string, number>();
      let peak: number | null = null;
      let samples = 0;
      for (const line of out.split(/\r?\n/)) {
        if (!line.startsWith("S ")) continue;
        // `S <peak> <thread>:<ms> ...`; a reading taken as the process ended can come back without its peak or its threads, and then adds
        // only what it has (a missing peak once read as NaN and turned the whole reading's peak into NaN).
        let read = false;
        for (const [index, token] of line.trim().split(/\s+/).slice(1).entries()) {
          const thread = /^(\d+):(\d+)$/.exec(token);
          if (thread) {
            keepMost(seen, thread[1], Number(thread[2]));
            read = true;
          } else if (index === 0 && /^\d+$/.test(token)) {
            peak = Math.max(peak ?? 0, Number(token));
            read = true;
          }
        }
        if (read) samples++;
      }
      return { threadsMs: [...seen.values()], peakBytes: peak, samples };
    },
  };
}

function linuxWatch(intervalMs: number): ThreadWatch {
  const seen = new Map<string, number>();
  const tick = Number(spawnSync("getconf", ["CLK_TCK"]).stdout?.toString().trim()) || 100;
  let peak: number | null = null;
  let samples = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const read = (pid: number): void => {
    try {
      for (const tid of readdirSync(`/proc/${pid}/task`)) {
        try {
          const stat = readFileSync(`/proc/${pid}/task/${tid}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          keepMost(seen, tid, ((Number(fields[11]) + Number(fields[12])) * 1000) / tick);
        } catch {
          // the thread ended between the listing and the read
        }
      }
      const hwm = /VmHWM:\s+(\d+)\s+kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
      if (hwm) peak = Math.max(peak ?? 0, Number(hwm[1]) * 1024);
      samples++;
    } catch {
      // the process has ended
    }
  };
  return {
    attach(pid) {
      read(pid);
      timer = setInterval(() => read(pid), Math.max(10, intervalMs));
    },
    async done() {
      if (timer) clearInterval(timer);
      return { threadsMs: [...seen.values()], peakBytes: peak, samples };
    },
  };
}

/** `ps -M` names no thread: a thread is its line's place in the list, which is the order the system keeps the threads in. */
function psWatch(intervalMs: number): ThreadWatch {
  const seen = new Map<string, number>();
  let samples = 0;
  let stopped = false;
  let loop: Promise<void> = Promise.resolve();
  const seconds = (text: string): number => {
    const [minutes, rest] = text.split(":");
    return Number(minutes) * 60 + Number(rest);
  };
  const read = (pid: number): Promise<boolean> =>
    new Promise((resolve) => {
      const ps = spawn("ps", ["-M", "-p", String(pid)]);
      let text = "";
      ps.stdout.on("data", (chunk) => (text += String(chunk)));
      ps.on("error", () => resolve(false));
      ps.on("close", (code) => {
        const rows = text
          .split(/\r?\n/)
          .slice(1)
          .map((row) => /(\d+:\d{2}\.\d{2})\s+(\d+:\d{2}\.\d{2})/.exec(row))
          .filter((match): match is RegExpExecArray => match !== null);
        if (code !== 0 || rows.length === 0) return resolve(false);
        rows.forEach((match, index) =>
          keepMost(seen, String(index), (seconds(match[1]) + seconds(match[2])) * 1000),
        );
        samples++;
        resolve(true);
      });
    });
  return {
    attach(pid) {
      // Read until the caller says the process ended: a reading that fails (the process not listed yet, or already gone) is skipped.
      loop = (async () => {
        while (!stopped) {
          await read(pid);
          await new Promise((resolve) => setTimeout(resolve, Math.max(10, intervalMs)));
        }
      })();
    },
    async done() {
      stopped = true;
      await loop;
      return { threadsMs: [...seen.values()], peakBytes: null, samples };
    },
  };
}

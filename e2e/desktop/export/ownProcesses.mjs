// The export's own ffmpeg among the app's (art-daddy/backlog#864).
//
// Every ffmpeg the app runs is its child, an export's and the rest alike. Once an export is Done the app goes on to work on the
// delivered file: its thumbnail (`blackframe ... thumbnail=n=40`), its loudness (`ebur128 ... volumedetect`) and the audio for its
// transcription (`-ar 16000 -ac 1 ... transcribe\...wav`), which on a 2-vCPU PC runs past 30 s. A check about the export's processes
// counts the export's own only: the ffmpeg the lane saw from the export's start to its end whose command line names a part of the
// export (17-8k-memory.mjs `roleOf`: a producer, the final, the sound), the rule journey.mjs `exportProcesses` keeps for the final.
// Each is found again by its pid and its role, since Windows gives a freed pid to a later process.
import { spawnSync } from "node:child_process";

/** The export's own among the processes the lane saw from the export's start to its end (each `{ pid, role, cmd }`, the role read
 *  from the command line). */
export function exportOwn(seen) {
  return seen.filter((p) => p.role !== "other");
}

/** Those of `own` still running among `live` (the app's children now, each `{ pid, cmd }`): the same pid whose command line reads
 *  as the same role. A command line the kernel could not read counts as the same process, so a process is never taken for gone
 *  only because it could not be read. */
export function ownLeft(own, live, roleOf) {
  const now = new Map(live.map((p) => [Number(p.pid), String(p.cmd ?? "")]));
  return own.filter((p) => {
    const cmd = now.get(Number(p.pid));
    return cmd !== undefined && (cmd.trim() === "" || roleOf(cmd) === p.role);
  });
}

/** The app's children named `name` now, from the kernel: each `{ pid, cmd }`. Throws when the kernel could not be asked, so an
 *  empty answer always means that none runs. */
export function childrenNamed(appPid, name = "artdaddy-ffmpeg.exe") {
  if (!/^[\w.-]+$/.test(name)) throw new Error(`not a process name: ${name}`);
  const query =
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(appPid)} AND Name='${name}'" -ErrorAction Stop | ` +
    `ForEach-Object { [Console]::Out.WriteLine(('{0}|{1}' -f $_.ProcessId, ($_.CommandLine -replace '[\\r\\n]+', ' '))) }`;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", query], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  if (r.error || r.status !== 0)
    throw new Error(
      `the app's processes could not be read: ${
        r.error?.message ??
        (String(r.stderr ?? "")
          .trim()
          .slice(0, 300) ||
          `exit ${r.status}`)
      }`,
    );
  return String(r.stdout ?? "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const bar = line.indexOf("|");
      return { pid: Number(line.slice(0, bar)), cmd: line.slice(bar + 1) };
    });
}

/** Waits, up to `ms`, until none of `own` runs, with `look()` (the app's children now) every `every` ms. Returns `goneMs`, how long
 *  after the start the first look that found none of them ended, or null when one still ran at `ms` or the last look failed
 *  (`error`); and `left`, those the last look found. */
export async function ownGone(
  own,
  {
    look,
    roleOf,
    ms = 30_000,
    every = 200,
    now = () => performance.now(),
    sleep = (n) => new Promise((resolve) => setTimeout(resolve, n)),
  },
) {
  const t0 = now();
  if (!own.length) return { goneMs: 0, left: [], error: null };
  let left = own;
  let error = null;
  for (;;) {
    try {
      left = ownLeft(own, await look(), roleOf);
      error = null;
      if (!left.length) return { goneMs: Math.round(now() - t0), left, error };
    } catch (e) {
      error = String(e?.message ?? e);
    }
    if (now() - t0 >= ms) return { goneMs: null, left, error };
    await sleep(every);
  }
}

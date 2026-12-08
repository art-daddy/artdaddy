// A short squeeze of the PC's memory, for the export lane (art-daddy/backlog#474): the real app stops an export for memory
// only through its own native watcher (src-tauri/src/jobs/stream.rs `Control::watch`), and nothing in the app can be told to
// stop one. The watcher stops an export at the export's own limits (resident and commit, `budget::render_limits`) or when
// the PC itself runs short: the PC's available memory under its floor (`budget::pc_floor`: 6% of the PC's memory or
// 0.75 GiB, whichever is more, never more than a quarter of what was free when the export started) on three looks a second
// apart (`FloorWatch`). A person's other programs taking the memory is that second case, and it is what this does: a child
// process allocates and touches memory until the PC's available memory is under `below`, keeps it there while one process
// runs (the export's final command), and gives all of it back the moment that process ends, or after `maxMs`.
//
// PC-wide and heavy: run it only inside the lane's real-app slot. Its callers wait while an export of another ArtDaddy process runs
// (another worker's, or the owner's: the floor of that export would stop it too; `foreignEncoders` says which), and it never takes the
// PC under `HARD_FLOOR`.
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";

const MiB = 2 ** 20;
const GiB = 2 ** 30;
/** The squeeze never leaves the PC less available memory than this, whatever it is asked. */
export const HARD_FLOOR = 1.25 * GiB;

/** The floor the app's watcher keeps for the PC (budget.rs `pc_floor`, the same integer arithmetic). */
export function pcFloor(total, freeAtStart) {
  return Math.min(Math.max(Math.floor(total / 100) * 6, (3 * GiB) / 4), Math.floor(freeAtStart / 4));
}

/** ffmpeg processes on this PC that are not children of `appPid`: another app's or another test's export. Each says whether a squeeze
 *  could STOP it: an ffmpeg started by an ArtDaddy process (another app, or a test binary of its native supervisor) runs under the
 *  same PC floor and would be stopped by it; one a script started (python, node, powershell) has no floor, a squeeze only slows it. */
export function foreignEncoders(appPid) {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "$all = @{}; Get-CimInstance Win32_Process | ForEach-Object { $all[[int]$_.ProcessId] = $_ }; $all.Values | Where-Object { $_.Name -match 'ffmpeg' } | ForEach-Object { $p = $all[[int]$_.ParentProcessId]; '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $(if ($p) { $p.Name } else { '' }) }",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  return (r.stdout || "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [pid, parent, name, parentName] = line.split("|");
      return { pid: Number(pid), parent: Number(parent), name, parentName: parentName ?? "", floor: /^artdaddy/i.test(parentName ?? "") };
    })
    .filter((p) => p.parent !== Number(appPid));
}

/** Take the PC's available memory under `below` bytes while process `targetPid` runs (at most `maxMs`), from a child process.
 *  `done` resolves when everything is given back, with what happened: the lines the child wrote, the least available memory it
 *  saw, how long it held the PC under `below`, and why it ended. */
export function squeeze({ targetPid, below, maxMs = 25_000 }) {
  const line = Math.max(below, HARD_FLOOR);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--hold", String(targetPid), String(Math.round(line)), String(maxMs)], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      try {
        lines.push(JSON.parse(part));
      } catch {
        lines.push({ text: part });
      }
    }
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const done = new Promise((resolve) => {
    child.on("exit", (code) => {
      const end = [...lines].reverse().find((l) => l.phase === "end") ?? null;
      const under = lines.find((l) => l.phase === "under") ?? null;
      resolve({ code, below: line, targetPid, end, underAtMs: under?.ms ?? null, lines, stderr: stderr.slice(-2000) });
    });
  });
  return {
    pid: child.pid,
    done,
    stop() {
      if (child.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/F"], { windowsHide: true });
    },
  };
}

/** The child: allocate and touch until the PC is under `below`, hold, then exit (which gives everything back at once). */
async function hold(targetPid, below, maxMs) {
  const t0 = Date.now();
  const cap = Math.max(0, os.totalmem() - 8 * GiB);
  const buffers = [];
  let held = 0;
  let minFree = os.freemem();
  let underSince = null;
  let underMs = 0;
  let saidUnder = false;
  let why = "time";
  let touchedAt = 0;
  const say = (fields) => process.stdout.write(`${JSON.stringify({ ms: Date.now() - t0, free: os.freemem(), held, ...fields })}\n`);
  const alive = () => {
    try {
      process.kill(targetPid, 0);
      return true;
    } catch (e) {
      return e?.code === "EPERM";
    }
  };
  say({ phase: "start", below, cap });
  while (Date.now() - t0 < maxMs) {
    if (!alive()) {
      why = "target ended";
      break;
    }
    const free = os.freemem();
    minFree = Math.min(minFree, free);
    if (free < below) {
      if (underSince === null) underSince = Date.now();
      if (!saidUnder) {
        saidUnder = true;
        say({ phase: "under" });
      }
    } else if (underSince !== null) {
      underMs += Date.now() - underSince;
      underSince = null;
    }
    // More, as fast as it can be touched, until the PC is under the line: big steps far from it, small ones near it.
    const step = free > below + 768 * MiB ? 512 * MiB : 96 * MiB;
    if (free >= below && held + step <= cap && free - step > HARD_FLOOR) {
      const b = Buffer.allocUnsafeSlow(step);
      b.fill(0x5a);
      buffers.push(b);
      held += step;
      continue;
    }
    // Keep what is held in memory: a byte of every page, once a second.
    if (Date.now() - touchedAt > 1000) {
      for (const b of buffers) for (let i = 0; i < b.length; i += 4096) b[i] ^= 1;
      touchedAt = Date.now();
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (underSince !== null) underMs += Date.now() - underSince;
  say({ phase: "end", why, minFree, underMs });
  process.exit(0);
}

if (process.argv[2] === "--hold") {
  const [targetPid, below, maxMs] = process.argv.slice(3).map(Number);
  hold(targetPid, below, maxMs).catch((e) => {
    process.stdout.write(`${JSON.stringify({ phase: "end", why: `threw: ${String(e?.message ?? e)}` })}\n`);
    process.exit(1);
  });
}

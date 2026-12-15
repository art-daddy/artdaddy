// An export that the app stops for memory while it runs with the faster settings starts again once by itself, on today's
// lean command, and delivers the file (art-daddy/backlog#474, art-daddy/artdaddy#152), in the REAL app.
//
// The faster setting today is the streamed final's read of its lossless intermediate on as many threads as it has slices, which
// only a final the graphics chip encodes uses (#140); the lean command reads it on one thread. The app's own native watcher is the
// only thing that stops an export for memory, and it cannot be told to: its limits come from the PC's free memory (budget.rs), and
// the read on the slices costs about 0.1 GiB at 4K against an 8 GiB ceiling on a PC with room, so no project sits between the two.
// So the stop here is FORCED, through the watcher's own PC-floor path: memorySqueeze.mjs takes the PC's available memory under the
// floor while the first attempt's final runs (a person's other programs taking the memory), and gives it back the moment that
// process ends. Everything else is the app's: the watcher's stop, the decision to start again, the lean command, the card.
//
//   - b474r-under-cap: the 4K project of b474-4k-cuts on the processor (a fresh profile's first export) and on the chip. Their
//     bytes are the references below, and two builds are compared on them (the same project makes the same file).
//   - b474r-over-cap: the chip export stopped by the watcher while attempt 1 runs; the app starts it again on one thread and
//     delivers. One export in the window and on the card, progress and time left after the restart, no scratch, partial or process
//     left, the stop kept on this PC, and the file is the chip reference byte for byte.
//   - b474r-learned: the next export of the same kind on a PC said to have little room is built lean at once; with room, it is not.
//     The page is told the little room by rewriting the app's answer on its way to the page (journey.mjs `pcSays`), checked in the
//     page before the export; where it cannot reach the page (Tauri sends the page's calls by postMessage once one call on its fetch
//     channel has failed, scripts/ipc-protocol.js of the tauri crate), the scenario is not run rather than judged.
//   - b474r-cancel: Cancel while attempt 1 runs; Cancel while the restart runs; then the app exports again.
//   - b474r-second-stop: the restart stops for memory too: the failure sentence of a second memory stop, and no third attempt.
//   - b474r-section: a clip exported on its own (`clip_ids` over MCP), under the cap and stopped: no automatic restart (as before).
//   - b474r-adopted: the page reloads while the export runs (a crash of the page's renderer does this in a release build), then the
//     watcher stops it: an adopted export has no way to start again, and keeps no stop.
// Each writes what it saw to <run>/<scenario>/b474r.json: the finals' command lines, read threads and memory per attempt, the
// squeeze's own record, the dialog and card samples, the export rows, the native jobs' last lines, the calibrations, the hashes.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs b474r
//   node --experimental-websocket e2e/desktop/export/run.mjs b474r,chiponly     (the processor's export of b474r-under-cap left out)
//
// Heavy and PC-wide (the squeeze): only inside the lab's real-app slot, and only on a PC with about 32 GB of memory or more (the floor
// must sit well above the squeeze's own lowest line). A squeeze waits while an export of another ArtDaddy process runs (its own floor
// would stop it); a script's ffmpeg is only slowed, and is noted.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { journalDir } from "../app.mjs";
import { mcpClient } from "../mcp.mjs";
import { cardState, dialogState, openExportDialog, pcSays, pressInDialog, startExport } from "../journey.mjs";
import { decodesCleanly, ffmpeg, ffprobe, partialsIn, probe, sha256 } from "../media.mjs";
import { foreignEncoders, HARD_FLOOR, pcFloor, squeeze } from "../memorySqueeze.mjs";
import { outDir } from "./01-dialog.mjs";
import { appEncoders, chipKnown, clipsOn, encoderOf, encodersGone, fourKProject, judged, readThreads } from "./14-streamed-read.mjs";

const MiB = 2 ** 20;
const GiB = 2 ** 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mib = (b) => (typeof b === "number" && Number.isFinite(b) ? Math.round((b / MiB) * 10) / 10 : null);

/** What the scenarios of one run share: the 4K project and the files it made under the cap. */
export const shared = { project: null, ref: {}, refFinal: {} };

const GAP_WORDS = "Starting again on a gentler setting";
const AFTER_WORDS =
  "Started again on a gentler setting because your PC ran short of memory. It may take longer; your export settings are kept.";
const FAILED_AGAIN_WORDS = "Your PC ran short of memory, even on a lighter setting. Close other programs and try again.";
const FIRST_FAILURE_WORDS = "Your PC ran short of memory. Close other programs and try again.";

function keep(t, name, value) {
  const file = path.join(t.dir, "b474r.json");
  let all = {};
  try {
    all = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* first */
  }
  all[name] = value;
  writeFileSync(file, JSON.stringify(all, null, 2));
}

/** The scratch folder of a streamed export, from its final's command line (the app names the list of parts by its full path). */
function scratchOf(cmd) {
  const m = /-i\s+"?([^"]*?segments\.ffconcat)"?(?:\s|$)/.exec(String(cmd));
  return m ? path.dirname(m[1]) : null;
}

/** A command line with what differs between any two runs of the same export taken out (folders, pipes, the broker's address and
 *  secret, the output limit), so two attempts can be compared on what they ask ffmpeg to do. */
export function normalized(cmd) {
  return String(cmd)
    .replace(/ftp:\/\/export:[^@\s"]+@127\.0\.0\.1:\d+\/[^\s"]*/g, "<broker>")
    .replace(/\\\\\.\\pipe\\[^\s"']+/gi, "<pipe>")
    .replace(/[A-Za-z]:\\[^\s"]*?(segments\.ffconcat|\.ass|\.txt|\.png|\.mp4|\.nut|\.json)/g, "<path>$1")
    .replace(/-fs\s+"?\d+"?/g, "-fs <n>")
    .replace(/\s+/g, " ")
    .trim();
}

/** The question the app asks before an export (its own window), if one is open. */
function questionOpen(d) {
  return d.eval(`(() => { const q = document.querySelector('[data-export-question] [role=dialog]'); if (!q) return null;
    return { title: q.getAttribute('aria-label'), text: q.innerText.replace(/\\s+/g, ' ').slice(0, 500), buttons: [...q.querySelectorAll('button')].map((b) => b.innerText.trim()) }; })()`);
}

/** Answer a question the way the lane does (art-daddy/backlog#501): Continue, never Start anyway; Cancel when the same question
 *  comes back (a Continue that measures the same PC again would ask it for ever). `policy` "start" presses Start anyway where it is
 *  offered: only where the question itself is what a scenario looks at, to see the command the export runs after it. */
async function answer(t, q, asked, policy = "continue") {
  const again = asked.filter((a) => a.title === q.title).length >= 1;
  const label =
    policy === "start" && q.buttons.includes("Start anyway")
      ? "Start anyway"
      : again
        ? "Cancel"
        : q.buttons.includes("Continue anyway")
          ? "Continue anyway"
          : q.buttons.includes("Continue")
            ? "Continue"
            : "Cancel";
  await t.d.clickText(label, { sel: "[data-export-question] button" });
  t.note(`the app asked "${q.title}" (${q.text.slice(0, 200)}); pressed ${label}`);
  return label;
}

/** The page's own rows of the export list for one file name. */
function exportRows(d, filename) {
  return d
    .eval(
      `import('/src/timeline/exportQueue.ts').then((m) => m.listExportRecords().filter((r) => r.filename === ${JSON.stringify(filename)}).map((r) => ({
        job_id: r.job_id, state: r.state, attempt: r.attempt ?? 1, restarted: r.restarted ?? null, restartReason: r.restartReason ?? null,
        restarting: r.restarting ?? null, canRetry: !!r.canRetry, chipFailed: !!r.chipFailed, encoder: r.encoder ?? null, rung: r.rung ?? null,
        note: r.note ?? null, error: r.error ? String(r.error).slice(-700) : null })), (e) => 'threw: ' + String(e))`,
    )
    .catch((e) => `threw: ${e.message}`);
}

/** The app process's export jobs as the page can list them (src/tools/jobSupervisor.ts `jobs_list`), each with its last lines and
 *  what the page planned for it (its job's `meta.telemetry`: the plan's free memory, basis and fit, and the shape it was measured as). */
function nativeJobs(d) {
  return d
    .eval(
      `window.__TAURI_INTERNALS__.invoke('jobs_list').then((v) => v.filter((j) => j.lane === 'export').map((j) => ({ id: j.id, state: j.state, code: j.code,
        killed: j.killed, committed: j.committed, kind: j.meta?.kind ?? null, started_at: j.started_at, ended_at: j.ended_at,
        plan: j.meta?.telemetry?.plan ?? null,
        shape: j.meta?.telemetry?.calibration ? { encoder: j.meta.telemetry.calibration.encoder, quality: j.meta.telemetry.calibration.quality, engine: j.meta.telemetry.calibration.engine, rung: j.meta.telemetry.calibration.rung ?? null, seconds: j.meta.telemetry.calibration.workload?.durationSeconds ?? null } : null,
        tail: String(j.stderr_tail ?? '').slice(-2500) })), (e) => 'threw: ' + String(e))`,
    )
    .catch((e) => `threw: ${e.message}`);
}

/** Keep, in the page, the last lines of every export job of the app process as it ends (the supervisor's own feed): a stopped
 *  attempt the app starts again is retired from the export list at once, and its job is forgotten soon after. */
function watchEndedJobs(d) {
  return d
    .eval(
      `(async () => { if (window.__qaEndedJobsOn) return 'on'; const m = await import('/src/tools/jobSupervisor.ts'); const s = await m.jobSupervisor();
        if (!s) return 'no supervisor'; window.__qaEndedJobs = window.__qaEndedJobs ?? {};
        s.subscribe((v) => { if (v && v.lane === 'export' && v.state === 'exited')
          window.__qaEndedJobs[v.id] = { id: v.id, code: v.code, killed: v.killed, ended_at: v.ended_at, tail: m.jobStderr(v).slice(-3000) }; });
        window.__qaEndedJobsOn = true; return 'on'; })()`,
    )
    .catch((e) => `threw: ${e.message}`);
}

function endedJobs(d) {
  return d.eval(`JSON.parse(JSON.stringify(window.__qaEndedJobs ?? {}))`).catch(() => ({}));
}

/** This PC's export history as the page keeps it (the estimates, the plan and the stops are read from it). */
export function calibrations(d) {
  return d
    .eval(
      `(() => { try { return JSON.parse(localStorage.getItem('artdaddy-export-calibration-v4') ?? '[]').map((c) => ({
        encoder: c.encoder ?? null, size: c.output ? c.output.width + 'x' + c.output.height : null, engine: c.engine ?? null, quality: c.quality ?? null,
        rung: c.rung ?? null, settings: c.settings ?? null, stopped: c.stopped === true, memoryBytes: c.memoryBytes ?? null,
        elapsedSeconds: c.elapsedSeconds ?? null, finalBytes: c.finalBytes ?? null })); } catch (e) { return String(e); } })()`,
    )
    .catch((e) => String(e));
}

/** Does this build have the restart of #474 phase 2 (the `frugal` override)? Read from the page's own module, for the notes only:
 *  the checks are the same on every build, and fail where it is missing (the RED run). */
function hasFrugalRestart(d) {
  return d
    .eval(`import('/src/timeline/exportRestart.ts').then((m) => m.OVERRIDE_KEYS.includes('frugal'), () => null)`)
    .catch(() => null);
}

/** What this identity's native export journal holds: each intent's state. */
function journalStates() {
  const dir = journalDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .map((name) => {
      try {
        const doc = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
        return { name, state: doc.state ?? null, dest: doc.dest_path ? path.basename(doc.dest_path) : null };
      } catch (e) {
        return { name, unreadable: String(e?.message ?? e) };
      }
    });
}

/** The memory of the app's ffmpeg processes, every `everyMs`, each process on its own (kernel counters: working set and private
 *  bytes), so each attempt's peak can be read from the samples of its own final. */
function memorySeries(appPid, everyMs = 500) {
  const script = `while ($true) { $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); Get-CimInstance Win32_Process -Filter "Name='artdaddy-ffmpeg.exe' AND ParentProcessId=${Number(appPid)}" | ForEach-Object { '{0}|{1}|{2}|{3}|{4}' -f $t, $_.ProcessId, [int64]$_.WorkingSetSize, [int64]$_.PrivatePageCount, ($(if ($_.CommandLine -match 'segments\\.ffconcat') { 'final' } elseif ($_.CommandLine -match 'ffv1|-c:v rawvideo') { 'producer' } elseif ($_.CommandLine -match 'nut') { 'sound' } else { 'other' })) }; '#' + $t; [Console]::Out.Flush(); Start-Sleep -Milliseconds ${everyMs} }`;
  const proc = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const samples = [];
  let current = [];
  let buffer = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("#")) {
        samples.push({ t: Number(line.slice(1)), procs: current, free: os.freemem() });
        current = [];
      } else {
        const [, pid, ws, pv, role] = line.split("|");
        if (role) current.push({ pid: Number(pid), ws: Number(ws), pv: Number(pv), role: role.trim() });
      }
    }
  });
  return {
    stop() {
      proc.kill();
      return samples;
    },
  };
}

/** An ffmpeg of an export that is not its final (a producer or the sound), from its command line: when it was first seen, how many finals
 *  had run by then (which attempt it belongs to), and for a producer the slices its lossless intermediate is cut into and the ffv1 encoder's
 *  threads (null where the command names none: an intermediate that is not sliced). */
function helperOf(p, firstAt, finalsSeen) {
  const cmd = String(p.cmd);
  const slices = Number(/-slices\s+"?(\d+)/.exec(cmd)?.[1] ?? NaN) || null;
  const encodeThreads = Number(/-c:v\s+"?ffv1"?(?:\s+\S+)*?\s+-threads:v\s+"?(\d+)/.exec(cmd)?.[1] ?? NaN) || null;
  return { pid: p.pid, role: p.role, firstAt, finalsSeen, slices, encodeThreads, cmd };
}

/** Each attempt's peak, from the samples taken while its final ran: the sum over the export's processes, and the final alone. */
function peaksByAttempt(samples, finals) {
  const out = {};
  for (const f of finals) {
    const mine = samples.filter((s) => s.procs.some((p) => p.pid === f.pid));
    const sum = (s) => s.procs.reduce((n, p) => n + p.ws, 0);
    const priv = (s) => s.procs.reduce((n, p) => n + p.pv, 0);
    out[`attempt${f.n}`] = {
      samples: mine.length,
      wsSumMiB: mib(Math.max(0, ...mine.map(sum))),
      privateSumMiB: mib(Math.max(0, ...mine.map(priv))),
      finalWsMiB: mib(Math.max(0, ...mine.map((s) => s.procs.find((p) => p.pid === f.pid)?.ws ?? 0))),
      // The producers' share: what the intermediate's slice count changes (art-daddy/artdaddy#148).
      producerWsMiB: mib(Math.max(0, ...mine.map((s) => s.procs.filter((p) => p.role === "producer").reduce((n, p) => n + p.ws, 0)))),
      producerPrivateMiB: mib(Math.max(0, ...mine.map((s) => s.procs.filter((p) => p.role === "producer").reduce((n, p) => n + p.pv, 0)))),
      finalPrivateMiB: mib(Math.max(0, ...mine.map((s) => s.procs.find((p) => p.pid === f.pid)?.pv ?? 0))),
      leastFreeMiB: mine.length ? mib(Math.min(...mine.map((s) => s.free))) : null,
    };
  }
  return out;
}

/** The PC's available memory a squeeze takes the PC under: 700 MiB under the floor the app's watcher keeps (from the free memory when
 *  the export started, or now if less), or null when that would be under the squeeze's own lowest line (a PC with too little memory). */
function squeezeLine(freeAtStart) {
  const floor = Math.min(pcFloor(os.totalmem(), freeAtStart), pcFloor(os.totalmem(), os.freemem()));
  const below = floor - 700 * MiB;
  return below < HARD_FLOOR ? null : { floor, below };
}

/** The ffmpeg of another app or test now: the ones a squeeze would STOP (an ArtDaddy app's or a native test's export, under the same
 *  PC floor) and the ones it would only slow (a script's: a timing rig's runs on this busy PC are slowed by every heavy job). */
function others(t) {
  const all = foreignEncoders(t.pid);
  return { stoppable: all.filter((p) => p.floor), slowed: all.filter((p) => !p.floor) };
}

/** Wait until no export a squeeze would stop runs on this PC, up to `minutes`. */
export async function noForeignEncoders(t, minutes = 20) {
  const end = Date.now() + minutes * 60_000;
  let seen = others(t);
  while (seen.stoppable.length && Date.now() < end) {
    t.note(`waiting: an export of another ArtDaddy process runs (${seen.stoppable.map((p) => `${p.name} ${p.pid} of ${p.parentName} ${p.parent}`).join(", ")})`);
    await sleep(15_000);
    seen = others(t);
  }
  if (seen.slowed.length) t.note(`a squeeze here also slows a script's ffmpeg: ${seen.slowed.map((p) => `${p.pid} of ${p.parentName} ${p.parent}`).join(", ")} at ${new Date().toISOString()}`);
  return seen.stoppable.length === 0;
}

/** One export through the Export dialog to `file`, watched to its end: every final command that ran (an automatic restart runs a
 *  new one), the memory of each attempt, the dialog and the card every second, the app's questions answered, the native jobs'
 *  last lines. `squeezeIf(final)` squeezes the PC while that final runs; `cancelIf(finals)` presses Cancel when it says so. */
export async function watchedRetry(t, file, { label, overwrite = existsSync(file), squeezeIf = null, cancelIf = null, endMs = 25 * 60_000, says = null, policy = "continue" } = {}) {
  const undoSays = says ? await pcSays(t.d, says) : null;
  const rewrittenBefore = t.d.rewritten ?? 0;
  try {
    const jobFeed = await watchEndedJobs(t.d);
    await openExportDialog(t.d);
    await t.sleep(1500);
    const estimate = await t.d.eval(`document.querySelector('[aria-label="export estimate"]')?.innerText?.trim() ?? null`).catch(() => null);
    const calBefore = await calibrations(t.d);
    const freeAtSave = os.freemem();
    const { savedAt } = await startExport(t.d, t.pid, file, { overwrite });
    const savedWall = Date.now();
    const mem = memorySeries(t.pid, 500);
    const at = () => Math.round((performance.now() - savedAt) / 100) / 10;
    const finals = new Map();
    const helpers = new Map();
    const squeezes = [];
    const jobsSeen = new Map();
    const series = [];
    const cards = [];
    const questions = [];
    const flashes = [];
    let cancelled = null;
    let polling = true;
    const startSqueeze = (f) => {
      const seen = others(t);
      if (seen.stoppable.length) {
        f.squeeze = { refused: seen.stoppable };
        t.note(`${label}: no squeeze for final ${f.n}: an export of another ArtDaddy process runs (${seen.stoppable.map((p) => p.pid).join(", ")})`);
        return;
      }
      const line = squeezeLine(freeAtSave);
      if (!line) {
        f.squeeze = { refused: `this PC keeps too little memory for itself to be squeezed under its floor safely (lowest line ${mib(HARD_FLOOR)} MiB)` };
        t.note(`${label}: no squeeze for final ${f.n}: ${f.squeeze.refused}`);
        return;
      }
      const { floor, below } = line;
      const s = squeeze({ targetPid: f.pid, below, maxMs: 30_000 });
      f.squeeze = { at: at(), wall: new Date().toISOString(), freeAtSaveMiB: mib(freeAtSave), floorEstimateMiB: mib(floor), belowMiB: mib(below), pid: s.pid, slowed: seen.slowed.map((p) => `${p.pid} of ${p.parentName}`) };
      squeezes.push(
        s.done.then((r) => {
          f.squeeze.result = { code: r.code, end: r.end, underAtMs: r.underAtMs, lines: r.lines.slice(0, 2).concat(r.lines.slice(-3)), stderr: r.stderr };
          t.note(`${label}: squeeze of final ${f.n}: ${JSON.stringify(r.end)} (under the line after ${r.underAtMs} ms)`);
        }),
      );
    };
    const watcher = (async () => {
      while (polling) {
        try {
          const procs = appEncoders(t.pid);
          // Every other ffmpeg of the export (producers, the sound), each from its own command line (helperOf).
          for (const p of procs) {
            if (p.role === "final" || helpers.has(p.pid)) continue;
            helpers.set(p.pid, helperOf(p, at(), finals.size));
          }
          for (const p of procs) {
            if (p.role !== "final") continue;
            let f = finals.get(p.pid);
            if (!f) {
              f = { n: finals.size + 1, pid: p.pid, encoder: encoderOf(p.cmd), readThreads: readThreads(p.cmd), firstAt: at(), firstWall: Date.now(), cmd: String(p.cmd), scratch: scratchOf(p.cmd) };
              finals.set(p.pid, f);
              t.note(`${label}: final ${f.n} (pid ${f.pid}) at ${f.firstAt} s: ${f.encoder}, read threads ${f.readThreads}`);
              if (squeezeIf?.(f)) startSqueeze(f);
            }
            f.lastAt = at();
            f.lastWall = Date.now();
          }
          if (cancelIf && !cancelled) {
            const why = cancelIf([...finals.values()]);
            if (why) {
              cancelled = { at: at(), wall: Date.now(), why };
              await pressInDialog(t.d, "Cancel render");
              t.note(`${label}: pressed Cancel render at ${cancelled.at} s (${why})`);
            }
          }
          // The app process's jobs, often: the line a stopped job ends with is gone once the page has read and forgotten it.
          const jobs = await nativeJobs(t.d);
          if (Array.isArray(jobs)) for (const j of jobs) jobsSeen.set(j.id, { ...j, seenAt: at() });
        } catch (e) {
          t.note(`${label}: the process watch slipped: ${String(e?.message ?? e).slice(0, 200)}`);
        }
        await sleep(400);
      }
    })();
    let end = null;
    const give = Date.now() + endMs;
    let refusedAt = null;
    try {
      for (;;) {
        const s = await dialogState(t.d);
        const q = await questionOpen(t.d).catch(() => null);
        if (q) {
          const pressed = await answer(t, q, questions, policy);
          questions.push({ at: at(), title: q.title, pressed });
          if (pressed === "Cancel") refusedAt = Date.now();
        }
        const restartedLine = await t.d
          .eval(`document.querySelector('[aria-label="export video"] [data-testid=export-dialog-restarted]')?.innerText?.trim() ?? null`)
          .catch(() => null);
        series.push({ s: at(), bar: s.bar ?? null, status: s.status, pace: s.pace, restarted: restartedLine });
        const c = await cardState(t.d).catch(() => null);
        if (c) cards.push({ s: at(), text: c.text.slice(0, 500), status: c.status, cancel: c.cancel, tryAgain: c.tryAgain });
        if (s.open && ["Done", "Failed", "Cancelled"].includes(s.status)) {
          // A failure the app is about to start again must not show: look twice more before taking it as the end.
          if (s.status === "Failed") {
            let back = null;
            for (const wait of [3000, 3000]) {
              await sleep(wait);
              const again = await dialogState(t.d);
              if (!["Failed"].includes(again.status)) back = again;
            }
            if (back) {
              flashes.push({ at: at(), status: s.status, then: back.status, error: s.error });
              t.note(`${label}: the dialog said Failed at ${at()} s, then ${back.status}`);
              continue;
            }
          }
          end = s;
          break;
        }
        // A question answered Cancel ends the export before it starts: the dialog may say nothing more.
        if (refusedAt !== null && Date.now() - refusedAt > 15_000) {
          end = { ...s, status: s.status || "Refused at a question" };
          break;
        }
        if (Date.now() > give) throw new Error(`${label}: the export did not end within ${endMs} ms (last: ${JSON.stringify(s).slice(0, 300)})`);
        await sleep(1000);
      }
    } finally {
      // A last look for a final that starts after the end (a third attempt must never come).
      await sleep(cancelled || end?.status === "Failed" ? 8000 : 1500);
      polling = false;
      await watcher;
      await Promise.all(squeezes);
    }
    const samples = mem.stop();
    // From Save to the first sample that showed the end (the looks after it, for a restart that must not come, are not the person's wait).
    const firstEnd = series.find((x) => x.status === end.status)?.s;
    const ms = typeof firstEnd === "number" ? firstEnd * 1000 : performance.now() - savedAt;
    const gone = await encodersGone(t.pid, 30_000);
    const list = [...finals.values()];
    const rows = await exportRows(t.d, path.basename(file));
    const calAfter = await calibrations(t.d);
    const jobsAfter = await nativeJobs(t.d);
    for (const j of Array.isArray(jobsAfter) ? jobsAfter : []) jobsSeen.set(j.id, { ...j, seenAt: at() });
    const ended = await endedJobs(t.d);
    for (const j of Object.values(ended ?? {})) jobsSeen.set(j.id, { ...(jobsSeen.get(j.id) ?? {}), ...j, state: "exited", fromFeed: true });
    const out = {
      label,
      file,
      status: end.status,
      saved: end.saved,
      error: end.error,
      details: (end.details ?? "").slice(-2500),
      dialogAfter: (end.all ?? "").slice(0, 900),
      saveToEndMs: Math.round(ms),
      savedWall,
      estimateBefore: estimate,
      freeAtSaveMiB: mib(freeAtSave),
      finals: list.map((f) => ({ ...f, scratchGone: f.scratch ? !existsSync(f.scratch) : null })),
      helpers: [...helpers.values()],
      cancelled,
      questions,
      flashes,
      series,
      cards,
      rows,
      jobs: [...jobsSeen.values()],
      memory: peaksByAttempt(samples, list),
      samples: samples.length,
      encodersGoneMs: gone === null ? null : Math.round(gone),
      jobFeed,
      partials: partialsIn(path.dirname(file)),
      journal: journalStates(),
      calibrationsBefore: calBefore,
      calibrationsAfter: calAfter,
    };
    t.note(
      `${label}: ${end.status} in ${(ms / 1000).toFixed(1)} s; finals ${JSON.stringify(out.finals.map((f) => ({ n: f.n, enc: f.encoder, read: f.readThreads, at: f.firstAt, to: f.lastAt })))}; memory ${JSON.stringify(out.memory)}`,
    );
    if (says) {
      out.rewritten = (t.d.rewritten ?? 0) - rewrittenBefore;
      t.note(`${label}: the page was told ${JSON.stringify(says)}; answers rewritten on their way to the page during this export: ${out.rewritten}`);
    }
    return out;
  } finally {
    if (undoSays) await undoSays();
  }
}

/** Where the app process said why an attempt stopped: the export jobs' last lines (from the supervisor's feed and its list) and the
 *  export rows' kept failure (a row that is not started again keeps it). */
export function stopLines(run) {
  const pick = (text) => (String(text ?? "").match(/[^\n]*(floor crossed|budget exceeded|Cannot allocate memory)[^\n]*/g) ?? []).slice(-3);
  const fromJobs = run.jobs
    .filter((j) => /floor crossed|memory budget exceeded|Cannot allocate memory/.test(j.tail ?? ""))
    .map((j) => ({ from: j.fromFeed ? "job feed" : "job list", id: j.id, killed: j.killed ?? null, code: j.code ?? null, lines: pick(j.tail) }));
  const fromRows = (Array.isArray(run.rows) ? run.rows : [])
    .filter((r) => /floor crossed|memory budget exceeded|Cannot allocate memory/.test(r.error ?? ""))
    .map((r) => ({ from: "export row", id: r.job_id, lines: pick(r.error) }));
  return [...fromJobs, ...fromRows];
}

/** The time-left words of a sample, in seconds, or null for words that are not a figure. */
function leftSeconds(pace) {
  const m = /(?:about )?(\d+)\s*(h|hr|hours?|min|minutes?|s|sec|seconds?)\b[^·]*left/i.exec(String(pace ?? ""));
  if (!m) return /under a minute left/i.test(String(pace ?? "")) ? 59 : null;
  const n = Number(m[1]);
  return /^h/i.test(m[2]) ? n * 3600 : /^m/i.test(m[2]) ? n * 60 : n;
}

/** The progress a person saw after the restart: the bar from the first sample of the new attempt to the end. */
export function afterRestart(run) {
  const second = run.finals.find((f) => f.n === 2);
  if (!second) return null;
  const from = second.firstAt;
  const tail = run.series.filter((s) => s.s >= from);
  const bars = tail.map((s) => s.bar).filter((b) => typeof b === "number");
  let stall = 0;
  let longest = 0;
  for (let i = 1; i < tail.length; i++) {
    if (tail[i].status === tail[i - 1].status && tail[i].bar === tail[i - 1].bar) stall += tail[i].s - tail[i - 1].s;
    else stall = 0;
    longest = Math.max(longest, stall);
  }
  const lefts = tail.map((s) => leftSeconds(s.pace)).filter((x) => x !== null);
  return {
    samples: tail.length,
    firstBar: bars[0] ?? null,
    lastBar: bars.at(-1) ?? null,
    neverBack: bars.every((b, i) => i === 0 || b >= bars[i - 1]),
    longestStandstillS: Math.round(longest * 10) / 10,
    paces: [...new Set(tail.map((s) => s.pace).filter(Boolean))].slice(0, 30),
    leftMaxS: lefts.length ? Math.max(...lefts) : null,
    leftShown: lefts.length > 0,
  };
}

/** Frame-by-frame comparison of two files (framemd5), when their bytes differ: where the pictures part, if they do. */
function framesCompare(a, b) {
  const md5 = (file) =>
    String(spawnSync(ffmpeg(), ["-v", "error", "-i", file, "-map", "0:v", "-f", "framemd5", "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true }).stdout)
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split(",").pop().trim());
  const x = md5(a);
  const y = md5(b);
  const first = x.findIndex((h, i) => h !== y[i]);
  return { frames: [x.length, y.length], firstDifferent: first === -1 && x.length === y.length ? null : first === -1 ? Math.min(x.length, y.length) : first, same: first === -1 && x.length === y.length };
}

/** The common judgement of a run that ended: nothing left behind. */
export function nothingLeft(t, how, run) {
  t.check(`${how}: no export process of the app is left within 30 s of the end`, run.encodersGoneMs !== null, `${run.encodersGoneMs} ms`);
  for (const f of run.finals)
    t.check(`${how}: attempt ${f.n}'s scratch folder is gone`, f.scratchGone !== false, f.scratch ?? "no scratch named");
  t.check(`${how}: no partial is left beside the destination`, run.partials.length === 0, run.partials.join(", "));
  const open = run.journal.filter((j) => j.dest === path.basename(run.file) && !["published", "failed", "cancelled"].includes(j.state));
  t.check(`${how}: no export of this file is left open in the app's journal`, open.length === 0, JSON.stringify(open));
}

/** The file of an attempt that was stopped and started again, against the reference this project made on the chip. */
export async function sameAsReference(t, how, file, key = "chip") {
  const ref = shared.ref[key];
  if (!ref) return t.notRun(`${how}: no ${key} reference in this run`);
  const sha = await sha256(file);
  const same = sha === ref.sha256;
  t.check(`${how}: the file is byte for byte the ${key} export of the same project (today's frames)`, same, `${sha} vs ${ref.sha256}`);
  if (!same) {
    const frames = framesCompare(file, ref.file);
    t.note(`${how}: frames ${JSON.stringify(frames)}`);
    return { sha, frames };
  }
  return { sha };
}

/** One clip of the timeline exported on its own over MCP (`clip_ids`), as an assistant asks it; the card is read meanwhile. */
export async function clipExport(t, clipId, dir, { label, squeezeFirst = false }) {
  mkdirSync(dir, { recursive: true });
  await watchEndedJobs(t.d);
  const endedBefore = Object.keys((await endedJobs(t.d)) ?? {});
  const client = await mcpClient();
  const t0 = performance.now();
  const call = client.call("export", { clip_ids: [clipId], output_dir: dir });
  let reply = null;
  call.then((r) => (reply = r), (e) => (reply = { threw: String(e?.message ?? e) }));
  const finals = new Map();
  const helpers = new Map();
  const cards = [];
  const questions = [];
  const squeezes = [];
  const mem = memorySeries(t.pid, 500);
  const at = () => Math.round((performance.now() - t0) / 100) / 10;
  const freeAtStart = os.freemem();
  const end = Date.now() + 20 * 60_000;
  let quietSince = null;
  let replyAt = null;
  while (Date.now() < end) {
    const procs = appEncoders(t.pid);
    for (const p of procs) {
      if (p.role === "final" || helpers.has(p.pid)) continue;
      helpers.set(p.pid, helperOf(p, at(), finals.size));
    }
    for (const p of procs) {
      if (p.role !== "final" || finals.has(p.pid)) continue;
      const f = { n: finals.size + 1, pid: p.pid, encoder: encoderOf(p.cmd), readThreads: readThreads(p.cmd), firstAt: at(), cmd: String(p.cmd), scratch: scratchOf(p.cmd) };
      finals.set(p.pid, f);
      t.note(`${label}: final ${f.n} (pid ${f.pid}) at ${f.firstAt} s: ${f.encoder}, read threads ${f.readThreads}`);
      if (squeezeFirst && f.n === 1) {
        const seen = others(t);
        const line = squeezeLine(freeAtStart);
        if (seen.stoppable.length || !line) f.squeeze = { refused: line ? seen.stoppable : "this PC keeps too little memory for itself" };
        else {
          const s = squeeze({ targetPid: f.pid, below: line.below, maxMs: 30_000 });
          f.squeeze = { at: at(), wall: new Date().toISOString(), floorEstimateMiB: mib(line.floor), slowed: seen.slowed.map((p) => `${p.pid} of ${p.parentName}`) };
          squeezes.push(s.done.then((r) => (f.squeeze.result = { end: r.end, underAtMs: r.underAtMs })));
        }
      }
    }
    const q = await questionOpen(t.d).catch(() => null);
    if (q) questions.push({ at: at(), title: q.title, pressed: await answer(t, q, questions) });
    const c = await cardState(t.d).catch(() => null);
    if (c) cards.push({ s: at(), text: c.text.slice(0, 500), tryAgain: c.tryAgain, cancel: c.cancel });
    if (reply && replyAt === null) replyAt = at();
    // Over once the call has answered and nothing of the export runs or is shown running, for 8 s.
    const idle = reply && procs.length === 0 && !(c?.cancel ?? []).length;
    if (!idle) quietSince = null;
    else if (quietSince === null) quietSince = Date.now();
    else if (Date.now() - quietSince > 8000) break;
    await sleep(1000);
  }
  await Promise.all(squeezes);
  const samples = mem.stop();
  const list = [...finals.values()];
  const gone = await encodersGone(t.pid, 30_000);
  return {
    label,
    reply,
    replyAtS: replyAt,
    finals: list.map((f) => ({ ...f, scratchGone: f.scratch ? !existsSync(f.scratch) : null })),
    helpers: [...helpers.values()],
    cards,
    questions,
    memory: peaksByAttempt(samples, list),
    files: existsSync(dir) ? readdirSync(dir) : [],
    partials: partialsIn(dir),
    encodersGoneMs: gone === null ? null : Math.round(gone),
    calibrations: await calibrations(t.d),
    endedJobs: Object.values((await endedJobs(t.d)) ?? {}).filter((j) => !endedBefore.includes(j.id)),
  };
}

export const scenarios = [
  {
    name: "b474r-under-cap",
    group: "b474r",
    named: true,
    needsMcp: true,
    async run(t) {
      t.note(`this build has the lean restart (#474 phase 2): ${await hasFrugalRestart(t.d)}; PC ${mib(os.totalmem())} MiB, free ${mib(os.freemem())} MiB`);
      const p = await fourKProject(t, "b474r 4k");
      shared.project = p;
      const out = outDir(t);
      // ARTDADDY_QA_B474R_CHIP_ONLY=1, or the word `chiponly` in the lane's filter, leaves the processor's export out (a short run
      // that needs only the chip's history).
      const chipOnly = process.env.ARTDADDY_QA_B474R_CHIP_ONLY === "1" || String(process.argv[2] ?? "").split(",").includes("chiponly");
      // A fresh profile's first export: no chip test is known yet, so the processor's own encoder makes it.
      const xFile = path.join(out, "b474r x264.mp4");
      const x = chipOnly ? null : await watchedRetry(t, xFile, { label: "x264" });
      if (x) {
      t.time("b474r.x264.save-to-done", x.saveToEndMs, { encoder: x.finals[0]?.encoder, readThreads: x.finals[0]?.readThreads });
      t.check("x264: the export finished", x.status === "Done" && x.saved === `Saved to ${xFile}`, x.saved ?? x.status);
      t.check("x264: one final, encoded by libx264, reading its intermediate on one thread", x.finals.length === 1 && /^libx264/.test(x.finals[0]?.encoder ?? "") && x.finals[0]?.readThreads === 1, JSON.stringify(x.finals.map((f) => [f.encoder, f.readThreads])));
      const gx = await judged(t, xFile, { width: 3840, height: 2160, seconds: 30 });
      shared.ref.x264 = { ...gx, file: xFile };
      shared.refFinal.x264 = x.finals[0]?.cmd ?? null;
      nothingLeft(t, "x264", x);
      keep(t, "x264", { ...x, file: gx });
      await pressInDialog(t.d, "Close");
      } else t.note("the processor's export is left out (ARTDADDY_QA_B474R_CHIP_ONLY=1)");
      // The chip, once this PC's chip test for a 4K picture is known.
      const chip = await chipKnown(t, "uhd");
      t.note(`chip test for uhd: ${JSON.stringify(chip)}`);
      const cFile = path.join(out, "b474r chip.mp4");
      const c = await watchedRetry(t, cFile, { label: "chip" });
      t.time("b474r.chip.save-to-done", c.saveToEndMs, { encoder: c.finals[0]?.encoder, readThreads: c.finals[0]?.readThreads });
      t.check("chip: the export finished", c.status === "Done" && c.saved === `Saved to ${cFile}`, c.saved ?? c.status);
      t.check("chip: one final, encoded by the graphics chip", c.finals.length === 1 && /_(amf|nvenc|qsv)$/.test(c.finals[0]?.encoder ?? ""), JSON.stringify(c.finals.map((f) => f.encoder)));
      t.check("chip: its final reads the intermediate on more than one thread (the faster setting)", (c.finals[0]?.readThreads ?? 0) > 1, String(c.finals[0]?.readThreads));
      const gc = await judged(t, cFile, { width: 3840, height: 2160, seconds: 30 });
      shared.ref.chip = { ...gc, file: cFile };
      shared.refFinal.chip = c.finals[0]?.cmd ?? null;
      nothingLeft(t, "chip", c);
      t.note(`references: x264 ${shared.ref.x264?.sha256 ?? "-"} (${shared.ref.x264?.bytes ?? "-"} B, ${shared.ref.x264?.frames ?? "-"} frames), chip ${gc.sha256} (${gc.bytes} B, ${gc.frames} frames)`);
      keep(t, "chip", { ...c, file: gc, chipTest: chip });
      await pressInDialog(t.d, "Close");
    },
  },
  {
    name: "b474r-over-cap",
    group: "b474r",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shared.ref.chip) return t.notRun("b474r-under-cap did not deliver its chip file in this run");
      if (!(await noForeignEncoders(t))) return t.notRun("an export of another ArtDaddy process kept running: no squeeze");
      const file = path.join(outDir(t), "b474r over cap.mp4");
      const run = await watchedRetry(t, file, { label: "over-cap", squeezeIf: (f) => f.n === 1 });
      t.time("b474r.over-cap.save-to-done", run.saveToEndMs, { finals: run.finals.length });
      const [a1, a2] = run.finals;
      t.check("attempt 1 ran the faster setting: the chip's final read its intermediate on more than one thread", (a1?.readThreads ?? 0) > 1, JSON.stringify(a1 && [a1.encoder, a1.readThreads]));
      t.check("the PC was taken under the export's floor while attempt 1 ran", a1?.squeeze?.result?.underAtMs != null, JSON.stringify(a1?.squeeze ?? null).slice(0, 400));
      t.check("attempt 1 was stopped while it ran: its final ended while the PC was short", a1?.squeeze?.result?.end?.why === "target ended", JSON.stringify(a1?.squeeze?.result?.end ?? null));
      const stops = stopLines(run);
      t.check("the app's own watcher stopped it: the native job says the PC's memory floor was crossed", stops.some((s) => s.lines.some((l) => /floor crossed/.test(l))), JSON.stringify(stops).slice(0, 700));
      t.check("the app started it again by itself, once: a second final ran, and no third", run.finals.length === 2, `${run.finals.length} final(s)`);
      t.check("the restart runs today's command: its final reads the intermediate on one thread, on the same encoder", a2?.readThreads === 1 && a2?.encoder === a1?.encoder, JSON.stringify(a2 && [a2.encoder, a2.readThreads]));
      // The producers of each attempt, read from their own commands (art-daddy/artdaddy#148: the lean attempt's producers cut today's
      // lean slices; e2e/desktop/export/scenarios/16-slices.mjs checks them).
      {
        const a1End = a1?.lastAt ?? 0;
        const prods = (run.helpers ?? []).filter((h) => h.role === "producer");
        const byAttempt = { attempt1: prods.filter((h) => h.firstAt <= a1End), attempt2: prods.filter((h) => h.firstAt > a1End) };
        run.producersByAttempt = Object.fromEntries(Object.entries(byAttempt).map(([k, v]) => [k, v.map((h) => ({ pid: h.pid, firstAt: h.firstAt, slices: h.slices, encodeThreads: h.encodeThreads }))]));
        t.note(`producers by attempt (slices, ffv1 encode threads): ${JSON.stringify(run.producersByAttempt)}`);
      }
      if (a1 && a2) {
        const one = normalized(a1.cmd).replace(/-threads:v \d+ -f concat/, "-threads:v N -f concat");
        const two = normalized(a2.cmd).replace(/-threads:v \d+ -f concat/, "-threads:v N -f concat");
        t.check("the restart's final command is attempt 1's but for the read's thread count", one === two, one === two ? "" : `${one.slice(0, 300)} ... vs ... ${two.slice(0, 300)}`);
      }
      t.check("the export ended Done and names the file", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      if (run.status === "Done" && existsSync(file)) {
        const got = await judged(t, file, { width: 3840, height: 2160, seconds: 30 });
        run.file2 = { ...got, ...(await sameAsReference(t, "over-cap", file)) };
        shared.ref.lean = { ...got, file };
      }
      // One export, as the person sees it.
      const running = run.cards.map((c) => (c.cancel ?? []).filter((x) => x === `cancel ${path.basename(file)}`).length);
      t.check("one export on the card: never two rows running for this file", Math.max(0, ...running) <= 1, JSON.stringify(running));
      const rows = Array.isArray(run.rows) ? run.rows : [];
      t.check("one row for this file in the export list at the end: done, attempt 2, started again for the extra memory", rows.length === 1 && rows[0].state === "done" && rows[0].attempt === 2 && rows[0].restartReason === "extra_memory", JSON.stringify(run.rows).slice(0, 500));
      t.check("the dialog says why it started again, in the memory restart's words", run.series.some((s) => s.restarted === AFTER_WORDS), JSON.stringify([...new Set(run.series.map((s) => s.restarted))]));
      t.check("the dialog never said Failed on the way (the failure that is started again is not shown)", run.flashes.length === 0, JSON.stringify(run.flashes));
      t.note(`the gap's words on the card (${GAP_WORDS}…): ${run.cards.some((c) => c.text.includes(GAP_WORDS)) ? "seen" : "not caught (the gap is short)"}; card texts: ${JSON.stringify([...new Set(run.cards.map((c) => c.text))].slice(0, 8))}`);
      const after = afterRestart(run);
      t.check("after the restart the bar went back to the start and rose to the end without going back", !!after && after.firstBar !== null && after.firstBar < 50 && after.neverBack && run.status === "Done", JSON.stringify(after));
      t.check("after the restart the status kept moving (no standstill of 30 s)", !!after && after.longestStandstillS < 30, JSON.stringify(after?.longestStandstillS));
      // This PC shows no time-left figure for an ordinary export of this project either (its pace stays at 0.1-0.3x): judged is that
      // no figure after the restart is out of proportion, and what was said is noted.
      t.check("after the restart every time-left figure shown was sane (15 min or less)", !!after && (after.leftMaxS ?? 0) <= 900, JSON.stringify(after?.paces));
      t.note(`time-left words after the restart: ${JSON.stringify(after?.paces)} (a figure shown: ${after?.leftShown})`);
      nothingLeft(t, "over-cap", run);
      const stopsKept = Array.isArray(run.calibrationsAfter) ? run.calibrationsAfter.filter((c) => c.stopped) : [];
      const before = Array.isArray(run.calibrationsBefore) ? run.calibrationsBefore.filter((c) => c.stopped).length : 0;
      t.check("the stop is kept on this PC: a new stop with the faster settings, its peak the stopped attempt's", stopsKept.length === before + 1 && stopsKept.at(-1)?.settings === "extra_memory" && (stopsKept.at(-1)?.memoryBytes ?? 0) > 0 && stopsKept.at(-1).memoryBytes < 8 * GiB, JSON.stringify(stopsKept));
      t.note(`memory per attempt: ${JSON.stringify(run.memory)}; free at Save ${run.freeAtSaveMiB} MiB; floor estimate ${a1?.squeeze?.floorEstimateMiB} MiB; resident ceiling ${mib(Math.min(Math.max((run.freeAtSaveMiB * MiB * 3) / 4, 3.5 * GiB), 8 * GiB))} MiB`);
      keep(t, "over-cap", { ...run, stops, after });
      await pressInDialog(t.d, "Close");
    },
  },
  {
    name: "b474r-learned",
    group: "b474r",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shared.ref.chip) return t.notRun("b474r-under-cap did not deliver its chip file in this run");
      // What the plan and the pre-start check read for this project's shape, from the app's own modules: the faster settings' peaks
      // (finished and stopped) and today's command's.
      const diag = await t.d
        .eval(`(async () => {
          const { useExportJob } = await import('/src/store/exportJob.ts');
          const o = await import('/src/timeline/exportOptions.ts');
          const p = await import('/src/timeline/exportPlan.ts');
          const cal = useExportJob.getState().calibrations;
          const d = cal.filter((c) => String(c.encoder ?? '').startsWith('chip') && c.output?.width === 3840 && c.workload?.durationSeconds === 30 && !c.stopped).at(-1);
          if (!d) return null;
          const extra = o.extraMemoryPeaks(d.workload, d.output, d.quality, d.engine, cal, d.encoder);
          const today = o.peakSamples(d.workload, d.output, d.quality, d.engine, cal, d.encoder).filter((s) => s.settings === undefined);
          return { extra, today, share: p.CEILING_SHARE, encoder: d.encoder };
        })()`)
        .catch((e) => `threw: ${e.message}`);
      t.note(`this shape's history as the plan reads it: ${JSON.stringify(diag).slice(0, 800)}`);
      if (!diag || typeof diag !== "object") return t.notRun("no chip history for this project's shape");
      const fast = Math.max(0, ...diag.extra.map((s) => s.bytes ?? 0));
      const today = Math.max(0, ...diag.today.map((s) => s.bytes ?? 0));
      if (!(fast > today && today > 0)) return t.notRun(`no room between the peaks to tell the plan apart (fast ${mib(fast)} MiB, today's ${mib(today)} MiB)`);
      // What the page is told the PC has free: the faster settings' peak does not fit the share of it an export may use, today's does.
      const said = Math.round((fast + today) / 2 / diag.share);
      // A fresh page first: once one call of the page to the app fails on its fetch channel, Tauri sends every later call by postMessage
      // for the page's life (tauri scripts/ipc-protocol.js), and pcSays rewrites only the fetch channel.
      await t.d.eval("setTimeout(() => location.reload(), 50), 'ok'").catch(() => null);
      await t.sleep(4000);
      await (await t.app.alive()).waitFor("!!document.querySelector('[data-track-id]')", 120_000).catch(() => null);
      await t.sleep(2000);
      const file = path.join(outDir(t), "b474r learned.mp4");
      const undo = await pcSays(t.d, { available_memory_bytes: said });
      let little;
      try {
        // The page must really be told: ask the app the way the plan does, and read what reaches the page.
        const seen = await t.d
          .eval(`import('/src/platform/host.ts').then((m) => m.resolveExportResources(${JSON.stringify(file)})).then((r) => r.available_memory_bytes, (e) => 'threw: ' + String(e))`)
          .catch((e) => `threw: ${e.message}`);
        t.note(`the page reads ${typeof seen === "number" ? `${mib(seen)} MiB` : seen} free (told ${mib(said)} MiB)`);
        if (seen !== said) return t.notRun(`the page could not be told the little room (it read ${JSON.stringify(seen)}), so nothing here says what the plan does with it`);
        // If the app asks about memory, Start anyway: the question is part of what is judged, and the command run after it says the rest.
        little = await watchedRetry(t, file, { label: "little room", policy: "start" });
      } finally {
        await undo();
      }
      const planSaw = little.jobs.filter((j) => j.plan).map((j) => ({ plan: j.plan, shape: j.shape }));
      t.note(`what the plan saw: ${JSON.stringify(planSaw)}`);
      t.check("with little room the next export of this kind is built on today's command at once (one read thread), and not stopped", little.finals.length === 1 && little.finals[0]?.readThreads === 1, JSON.stringify(little.finals.map((f) => [f.encoder, f.readThreads])));
      t.check("with little room: no memory question for an export the plan fitted", !little.questions.some((q) => /memory/i.test(q.title)), JSON.stringify(little.questions));
      t.check("with little room: Done", little.status === "Done", `${little.status} ${little.error ?? ""}`);
      if (little.status === "Done") await sameAsReference(t, "little room", file);
      await pressInDialog(t.d, "Close").catch(() => {});
      const roomy = await watchedRetry(t, file, { label: "with room", overwrite: existsSync(file) });
      t.check("with room the faster settings run again (more than one read thread)", roomy.finals.length === 1 && (roomy.finals[0]?.readThreads ?? 0) > 1, JSON.stringify(roomy.finals.map((f) => [f.encoder, f.readThreads])));
      t.check("with room: Done", roomy.status === "Done", `${roomy.status} ${roomy.error ?? ""}`);
      if (roomy.status === "Done") await sameAsReference(t, "with room", file);
      nothingLeft(t, "learned", roomy);
      keep(t, "learned", { said, fast, today, diag, planSaw, little, roomy });
      await pressInDialog(t.d, "Close");
    },
  },
  {
    name: "b474r-cancel",
    group: "b474r",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shared.ref.chip) return t.notRun("b474r-under-cap did not deliver its chip file in this run");
      const out = outDir(t);
      // Cancel while attempt 1 runs (the faster settings, nothing squeezed).
      const f1 = path.join(out, "b474r cancel 1.mp4");
      const one = await watchedRetry(t, f1, { label: "cancel in attempt 1", cancelIf: (finals) => (finals.length === 1 && Date.now() - finals[0].firstWall > 4000 ? "attempt 1 runs" : null) });
      t.check("cancel in attempt 1: Cancelled, within 60 s of the press", one.status === "Cancelled" && !!one.cancelled && one.saveToEndMs - (one.cancelled.wall - one.savedWall) < 60_000, `${one.status}`);
      t.check("cancel in attempt 1: no restart (one final)", one.finals.length === 1, `${one.finals.length}`);
      t.check("cancel in attempt 1: no file at the destination", !existsSync(f1), f1);
      nothingLeft(t, "cancel in attempt 1", one);
      keep(t, "cancel-1", one);
      await pressInDialog(t.d, "Close");
      // Cancel while the restart runs.
      if (!(await noForeignEncoders(t))) return t.notRun("an export of another ArtDaddy process kept running: no squeeze");
      const f2 = path.join(out, "b474r cancel 2.mp4");
      const two = await watchedRetry(t, f2, {
        label: "cancel in the restart",
        squeezeIf: (f) => f.n === 1,
        cancelIf: (finals) => (finals.length >= 2 && Date.now() - finals[1].firstWall > 4000 ? "attempt 2 runs" : null),
      });
      t.check("cancel in the restart: the app had started it again (a second final ran)", two.finals.length >= 2, `${two.finals.length} final(s)`);
      t.check("cancel in the restart: Cancelled, within 60 s of the press", two.status === "Cancelled" && !!two.cancelled && two.saveToEndMs - (two.cancelled.wall - two.savedWall) < 60_000, `${two.status} ${two.error ?? ""}`);
      t.check("cancel in the restart: no third attempt", two.finals.length <= 2, `${two.finals.length}`);
      t.check("cancel in the restart: no file at the destination", !existsSync(f2), f2);
      nothingLeft(t, "cancel in the restart", two);
      keep(t, "cancel-2", two);
      await pressInDialog(t.d, "Close");
      // The app is usable: the same export again, nothing squeezed.
      const again = await watchedRetry(t, f2, { label: "again after the cancels" });
      t.check("after the cancels the same export runs to the end", again.status === "Done", `${again.status} ${again.error ?? ""}`);
      if (again.status === "Done") await sameAsReference(t, "again after the cancels", f2);
      nothingLeft(t, "again after the cancels", again);
      keep(t, "again", again);
      await pressInDialog(t.d, "Close");
    },
  },
  {
    name: "b474r-second-stop",
    group: "b474r",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shared.ref.chip) return t.notRun("b474r-under-cap did not deliver its chip file in this run");
      if (!(await noForeignEncoders(t))) return t.notRun("an export of another ArtDaddy process kept running: no squeeze");
      const file = path.join(outDir(t), "b474r second stop.mp4");
      const run = await watchedRetry(t, file, { label: "second stop", squeezeIf: () => true });
      const [a1, a2] = run.finals;
      t.check("attempt 1 ran the faster setting and was stopped while it ran", (a1?.readThreads ?? 0) > 1 && a1?.squeeze?.result?.end?.why === "target ended", JSON.stringify(a1?.squeeze?.result?.end ?? null));
      t.check("the app started it again once, on today's command (one read thread)", run.finals.length >= 2 && a2?.readThreads === 1, JSON.stringify(run.finals.map((f) => [f.encoder, f.readThreads])));
      t.check("the restart was stopped too, while it ran", a2?.squeeze?.result?.end?.why === "target ended", JSON.stringify(a2?.squeeze?.result?.end ?? null));
      t.check("no loop: no third attempt", run.finals.length === 2, `${run.finals.length} final(s)`);
      const stops = stopLines(run);
      t.check("the app's own watcher stopped both attempts: two export jobs say the PC's memory floor was crossed", new Set(stops.filter((s) => s.lines.some((l) => /floor crossed/.test(l))).map((s) => s.id)).size >= 2, JSON.stringify(stops).slice(0, 700));
      t.check("the export ends Failed, with no file", run.status === "Failed" && !existsSync(file), `${run.status}`);
      t.check("the dialog says the memory sentence", (run.error ?? "").includes("ran short of memory"), run.error ?? "");
      const lastCard = run.cards.at(-1)?.text ?? "";
      const mine = lastCard.split(/(?=Export stopped |Exported “|Exporting “|Cancelled )/).find((s) => s.includes(path.basename(file))) ?? "";
      t.check("the card says the second memory stop's sentence on this export's row", mine.includes(FAILED_AGAIN_WORDS), mine || lastCard);
      t.note(`what the person is offered on the card: ${JSON.stringify(run.cards.at(-1)?.tryAgain ?? [])}; the dialog: ${(run.dialogAfter ?? "").slice(0, 400)}`);
      nothingLeft(t, "second stop", run);
      keep(t, "second-stop", { ...run, stops });
      await pressInDialog(t.d, "Close");
    },
  },
  {
    name: "b474r-section",
    group: "b474r",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shared.project) return t.notRun("b474r-under-cap made no project in this run");
      const clips = clipsOn(shared.project).filter((c) => c.trackKind === "video" || c.kind === "video").sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in));
      const clip = clips[1];
      if (!clip) return t.notRun("the 4K project has no second clip");
      const out = outDir(t);
      const under = await clipExport(t, clip.id, path.join(out, "under"), { label: "section" });
      t.note(`section under the cap: reply ${JSON.stringify(under.reply).slice(0, 500)}; files ${JSON.stringify(under.files)}`);
      const delivered = under.files.filter((n) => n.endsWith(".mp4"));
      t.check("section: the clip is delivered as its own file", delivered.length === 1, JSON.stringify(under.files));
      if (delivered.length === 1) {
        const f = path.join(out, "under", delivered[0]);
        const info = probe(f);
        const dec = decodesCleanly(f);
        const frames = Number(spawnSync(ffprobe(), ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", f], { encoding: "utf8" }).stdout.trim());
        t.check("section: the file is the clip's 4K picture, about 10 s, and every frame decodes", info.video?.width === 3840 && info.video?.height === 2160 && Math.abs(info.duration - 10) < 3.5 && dec.ok, JSON.stringify({ duration: info.duration, video: info.video, dec }));
        under.file = { sha256: await sha256(f), bytes: info.size, frames, duration: info.duration };
        t.note(`section file: ${under.file.sha256} ${under.file.bytes} B ${frames} frames ${info.duration} s; final ${JSON.stringify(under.finals.map((x) => [x.encoder, x.readThreads]))}`);
      }
      t.check("section: nothing left (process, partial, scratch)", under.encodersGoneMs !== null && under.partials.length === 0 && under.finals.every((f) => f.scratchGone !== false), JSON.stringify({ gone: under.encodersGoneMs, partials: under.partials, scratch: under.finals.map((f) => f.scratchGone) }));
      keep(t, "section-under", under);
      // Stopped for memory while it runs: a clip exported on its own has no automatic restart (the pull request's documented limit).
      if (!(await noForeignEncoders(t))) return t.notRun("an export of another ArtDaddy process kept running: no squeeze");
      const stopped = await clipExport(t, clip.id, path.join(out, "stopped"), { label: "section stopped", squeezeFirst: true });
      t.note(`section stopped: reply ${JSON.stringify(stopped.reply).slice(0, 700)}; card ${JSON.stringify(stopped.cards.at(-1) ?? null).slice(0, 500)}`);
      t.check("section stopped: the watcher stopped it while it ran", stopped.finals[0]?.squeeze?.result?.end?.why === "target ended", JSON.stringify(stopped.finals[0]?.squeeze ?? null).slice(0, 300));
      t.check("section stopped: the app process says the PC's memory floor was crossed", stopped.endedJobs.some((j) => /floor crossed/.test(j.tail ?? "")), JSON.stringify(stopped.endedJobs.map((j) => (String(j.tail).match(/[^\n]*floor crossed[^\n]*/) ?? [j.code])[0])).slice(0, 400));
      t.check("section stopped: no automatic restart (one final), as the pull request says", stopped.finals.length === 1, `${stopped.finals.length} final(s)`);
      t.check("section stopped: no file and no partial in its folder", stopped.files.filter((n) => n.endsWith(".mp4")).length === 0 && stopped.partials.length === 0, JSON.stringify(stopped.files));
      t.check("section stopped: no export process left, scratch gone", stopped.encodersGoneMs !== null && stopped.finals.every((f) => f.scratchGone !== false), JSON.stringify({ gone: stopped.encodersGoneMs }));
      keep(t, "section-stopped", stopped);
    },
  },
  {
    name: "b474r-adopted",
    group: "b474r",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shared.ref.chip) return t.notRun("b474r-under-cap did not deliver its chip file in this run");
      if (!(await noForeignEncoders(t))) return t.notRun("an export of another ArtDaddy process kept running: no squeeze");
      const out = outDir(t);
      const file = path.join(out, "b474r adopted.mp4");
      const calBefore = await calibrations(t.d);
      await openExportDialog(t.d);
      await t.sleep(1500);
      const freeAtSave = os.freemem();
      const { savedAt } = await startExport(t.d, t.pid, file);
      const at = () => Math.round((performance.now() - savedAt) / 100) / 10;
      const mem = memorySeries(t.pid, 500);
      const finals = new Map();
      const look = () => {
        for (const p of appEncoders(t.pid))
          if (p.role === "final" && !finals.has(p.pid)) finals.set(p.pid, { n: finals.size + 1, pid: p.pid, encoder: encoderOf(p.cmd), readThreads: readThreads(p.cmd), firstAt: at(), cmd: String(p.cmd), scratch: scratchOf(p.cmd) });
      };
      const t1 = Date.now();
      while (finals.size === 0 && Date.now() - t1 < 120_000) {
        look();
        await sleep(400);
      }
      const first = [...finals.values()][0];
      if (!first) return t.check("adopted: the export's final started", false, "no final within 120 s");
      // The page reloads while the export runs (a dev build allows a reload; a release build reloads only a crashed page).
      await t.d.eval("setTimeout(() => location.reload(), 50), 'ok'").catch(() => null);
      await t.sleep(4000);
      const d = await t.app.alive();
      await d.waitFor("!!document.querySelector('[aria-label=\"exports\"]')", 90_000).catch(() => null);
      await watchEndedJobs(d);
      const adoptedCard = await cardState(d).catch(() => null);
      t.check("adopted: after the reload the card shows the export still running", !!adoptedCard && (adoptedCard.cancel ?? []).includes(`cancel ${path.basename(file)}`), JSON.stringify(adoptedCard).slice(0, 400));
      // The PC runs short while the adopted export runs.
      const line = squeezeLine(freeAtSave);
      const seen = others(t);
      let squeezed = null;
      if (line && seen.stoppable.length === 0 && appEncoders(t.pid).some((p) => p.pid === first.pid)) {
        const s = squeeze({ targetPid: first.pid, below: line.below, maxMs: 30_000 });
        squeezed = await s.done;
      }
      t.check("adopted: the watcher stopped it while it ran", squeezed?.end?.why === "target ended", JSON.stringify(squeezed?.end ?? seen));
      const cards = [];
      const tEnd = Date.now() + 10 * 60_000;
      let last = null;
      while (Date.now() < tEnd) {
        look();
        last = await cardState(d).catch(() => null);
        if (last) cards.push({ s: at(), text: last.text.slice(0, 500), tryAgain: last.tryAgain, cancel: last.cancel });
        const running = (last?.cancel ?? []).includes(`cancel ${path.basename(file)}`);
        if (last && !running && cards.length > 3) break;
        await sleep(1000);
      }
      await sleep(8000);
      look();
      const samples = mem.stop();
      const list = [...finals.values()];
      const gone = await encodersGone(t.pid, 30_000);
      const calAfter = await calibrations(d);
      const rows = await exportRows(d, path.basename(file));
      const ended = Object.values((await endedJobs(d)) ?? {});
      t.check("adopted: the app process says the PC's memory floor was crossed", ended.some((j) => /floor crossed/.test(j.tail ?? "")) || (Array.isArray(rows) && rows.some((r) => /floor crossed/.test(r.error ?? ""))), JSON.stringify({ ended: ended.map((j) => (String(j.tail).match(/[^\n]*floor crossed[^\n]*/) ?? [j.code])[0]), rows: Array.isArray(rows) ? rows.map((r) => r.error?.slice(-200)) : rows }).slice(0, 500));
      t.check("adopted: no automatic restart (one final), as the pull request says", list.length === 1, `${list.length} final(s)`);
      t.note(`adopted: what the person sees on the card at the end: ${last?.text ?? "no card"}; Try again offered: ${JSON.stringify(last?.tryAgain ?? [])}; rows ${JSON.stringify(rows).slice(0, 500)}`);
      t.check("adopted: the card says the export stopped for memory", (last?.text ?? "").includes(FIRST_FAILURE_WORDS) || /ran short of memory/.test(last?.text ?? ""), last?.text ?? "");
      const stopsBefore = Array.isArray(calBefore) ? calBefore.filter((c) => c.stopped).length : 0;
      const stopsAfter = Array.isArray(calAfter) ? calAfter.filter((c) => c.stopped).length : 0;
      t.note(`adopted: stops kept before ${stopsBefore}, after ${stopsAfter} (the pull request: an adopted export does not know its settings, so keeps none)`);
      t.check("adopted: no file, no partial, no process, scratch gone", !existsSync(file) && partialsIn(out).length === 0 && gone !== null && list.every((f) => !f.scratch || !existsSync(f.scratch)), JSON.stringify({ file: existsSync(file), partials: partialsIn(out), gone }));
      keep(t, "adopted", { finals: list, squeezed: squeezed && { end: squeezed.end, underAtMs: squeezed.underAtMs }, adoptedCard, cards, rows, memory: peaksByAttempt(samples, list), calBefore, calAfter });
    },
  },
];

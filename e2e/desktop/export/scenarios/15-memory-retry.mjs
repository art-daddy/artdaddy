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
//   - Retired (qa-217, 16 Dec 2026): b474r-over-cap, b474r-learned, b474r-cancel, b474r-second-stop, b474r-section and
//     b474r-adopted forced a memory stop through the PC floor: art-daddy/artdaddy#217 took out the app's memory floor and its stop,
//     so a squeeze no longer stops an export and there is no stop to force; the restart after a real out-of-memory failure is covered
//     by src/timeline/exportRestart.test.ts and 18-first-cause.mjs fc-memory-oom.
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
import { ffmpeg, partialsIn, sha256 } from "../media.mjs";
import { foreignEncoders, HARD_FLOOR, pcFloor, squeeze } from "../memorySqueeze.mjs";
import { outDir } from "./01-dialog.mjs";
import { appEncoders, chipKnown, encoderOf, encodersGone, fourKProject, judged, readThreads } from "./14-streamed-read.mjs";

const MiB = 2 ** 20;
const GiB = 2 ** 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mib = (b) => (typeof b === "number" && Number.isFinite(b) ? Math.round((b / MiB) * 10) / 10 : null);

/** What the scenarios of one run share: the 4K project and the files it made under the cap. */
export const shared = { project: null, ref: {}, refFinal: {} };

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
];

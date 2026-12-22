// QA of art-daddy/artdaddy#186 (art-daddy/backlog#599) in the real app: above 4096 x 4096 pixels the streamed engine's producers hand their
// frames to the final raw (rawvideo in NUT over a pipe, never stored), x264 encodes on one thread and looks at most 10 frames ahead, so an 8K
// export fits what a 16 GB PC gives it (4,096 MiB committed, 3,584 MiB resident). At or under 4096 x 4096 nothing changes, byte for byte.
// Named only (group qa186):
//   - qa186-bytes-hd, qa186-bytes-4k, qa186-bytes-4096sq: HD (one pass), 4K and the 4096 x 4096 edge (streamed), their SHA-256 kept, and,
//     with ARTDADDY_QA186_COMPARE_RUN=<an earlier run folder>, compared with that run's file of the same scenario (the other build).
//     The processor's faster setting is held off for these (stored flag faster_x264:false), so a time measured on a busy PC cannot
//     make one build pick another x264 preset than the other. Graphics chip Auto gives HD and 4K to the graphics chip where it finds one
//     (an AMD chip on the QA PC), so:
//   - qa186-bytes-hd-x264, qa186-bytes-4k-x264 are the same two with the Graphics chip switch Off: x264 encodes them, as on a PC whose
//     chip cannot.
//   - qa186-8k-short: two seconds of 8192 x 4096; the app keeps x264's normal setting (medium).
//   - qa186-8k-line: ten seconds of 8192 x 4096; the app picks the faster setting (veryfast) by itself.
//   - qa186-8k-cancel: the same line, Cancel at 40%: every ffmpeg of the export ends, nothing it made is left where it was saved or in its
//     scratch (a folder already there before it began, such as one a killed app left, is named in a note and not blamed on it).
//   - qa186-8k-lever: the same line with the stored flag faster_x264:false, the only way to have medium on an export this long: the
//     dialog draws no Mode row and an 8K picture has no graphics chip, so "Full" is not a person's choice at 8K.
//   - qa186-8k-layers: eight seconds of 8192 x 4096 built over the app's MCP door (as an assistant would): one 8K clip on V1, a second
//     8K clip on a track above it that overlaps it for four seconds and crossfades in over it (the app's crossfade transition joins two
//     clips of one track only, so across two tracks the crossfade is the upper clip's fade in), and a title on top of both.
//   - qa186-8k-portrait: eight seconds of a 4320 x 7680 canvas (over the 4096 x 4096 gate) with the 8K clip fitted into it (contain).
//   For these two the app's own choice of x264 setting is taken as it comes (the dialog says which) and checked against the command line.
// Since #186's second round (finding 1 of this QA: 2 s of 8K with the end card, the watermark and sound peaked over the floor's resident
// memory, streamed), a build whose exportOptions.ts reads such a picture as `processor-large` draws a picture above 4096 x 4096 that x264
// delivers in one command where the streamed engine would draw it with one producer: then every 8K scenario but the layers one is checked
// as one command with no producer (x264 on one thread, lookahead 10 at medium), and the layers one as streamed.
// Every ffmpeg of the export (its producers, its final and its sound, read from their command lines) must end within 30 s of its end;
// the app's later work on the delivered file (its thumbnail, loudness and the audio for its transcription) is not the export's
// (ownProcesses.mjs).
// Each finished export must also have taught the app's estimate (its calibration list grew), unless the page's timers stood still 30 s
// while it ran (a minimised or covered window): then the export's watch cannot vouch for its time and the estimate learns nothing, by
// design, which is noted with the page's visibility.
// Each export is watched from Save to its end: the dialog before Export, the live command line of every ffmpeg of the app, every
// process's memory every 200 ms (with its own peaks), the native job's own peaks (stderr `native render ...`), the files the export made in
// the app's scratch and their size (a file already there as Export is pressed is counted apart, never judged: art-daddy/backlog#860), and
// afterwards the file (size, length, frames, a full decode, SHA-256), the journal and what is left on disk.
// Everything goes to <run>/<scenario>/qa186.json.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs qa186
//   ARTDADDY_QA186_COMPARE_RUN=<run folder> node --experimental-websocket e2e/desktop/export/run.mjs qa186-bytes,qa186-8k-short
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { IDENTIFIER, journalDir } from "../app.mjs";
import { arenaDir, arenaLook, idOf, madeSince, ownSince } from "../arena.mjs";
import { canvas, dialogState, openExportDialog, pressInDialog, startExport } from "../journey.mjs";
import { busyClip, decodesCleanly, endCardSeconds, ffmpeg, ffprobe, partialsIn, probe, sha256 } from "../media.mjs";
import { childrenNamed, exportOwn, ownGone } from "../ownProcesses.mjs";
import { near, outDir, projectWith } from "./01-dialog.mjs";
import { addClips, importLinked, mcp } from "./14-streamed-read.mjs";

const MiB = 2 ** 20;
/** What the app held an export to on a 16 GB PC until 16 Dec 2026, at the least (no export has had a memory limit of the app's own
 *  since), in MiB: the export's processes must peak under it. */
const FLOOR = { commit: 4096, resident: 3584 };
const LARGE_PICTURE_PIXELS = 4096 * 4096;
/** One raw 8192 x 4096 frame in yuv420p is 48 MiB: a scratch file this big holds raw frames. */
const BIG_FILE = 40 * MiB;
const FLAGS_KEY = "artdaddy.exportFlags.v1";
const COMPARE_RUN = process.env.ARTDADDY_QA186_COMPARE_RUN || "";
const mib = (b) => (b === null || b === undefined || !Number.isFinite(Number(b)) ? null : Math.round((Number(b) / MiB) * 10) / 10);
const round1 = (n) => Math.round(n * 10) / 10;
const total = (list, key) => list.reduce((s, x) => s + (Number(x[key]) || 0), 0);
const most = (list) => (list.length ? Math.max(...list) : null);

function fixture(t, width, height, seconds) {
  return busyClip(path.join(path.dirname(t.dir), "..", "fixtures"), { seconds, width, height });
}

function keep(t, name, value) {
  const file = path.join(t.dir, "qa186.json");
  let all = {};
  try {
    all = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* first */
  }
  all[name] = value;
  writeFileSync(file, JSON.stringify(all, null, 2));
}

/** What an ffmpeg of the app does in an export, from its command line. The lane's other readers (14-streamed-read.mjs `roleOf`) read
 *  a producer the same way (ffv1, or rawvideo above 4096 x 4096); this one also knows the final by its upload and the sound by its samples. */
export function roleOf(cmd) {
  const c = String(cmd ?? "");
  if (/segments\.ffconcat/.test(c) || /ftp:\/\/export:/.test(c)) return "final";
  if (/-c:v\s+"?(rawvideo|ffv1)\b/.test(c)) return "producer";
  if (/pcm_f64le|-f\s+"?nut\b/.test(c)) return "sound";
  return "other";
}

/** The final's x264 settings: its threads, preset, lookahead and CRF (null where the command names none). */
export function finalFacts(cmd) {
  const c = String(cmd ?? "");
  const at = c.search(/-c:v\s+"?libx264/);
  const tail = at >= 0 ? c.slice(at) : "";
  const num = (re) => {
    const m = re.exec(tail);
    return m ? Number(m[1]) : null;
  };
  return {
    codec: at >= 0 ? "libx264" : (/-c:v\s+"?(\w+)/.exec(c.split(/segments\.ffconcat/)[1] ?? c)?.[1] ?? null),
    streamed: /segments\.ffconcat/.test(c),
    threads: num(/-threads:v\s+"?(\d+)/),
    preset: /-preset\s+"?(\w+)/.exec(tail)?.[1] ?? null,
    lookahead: num(/-rc-lookahead\s+"?(\d+)/),
    crf: num(/-crf\s+"?(\d+)/),
    broker: /ftp:\/\/export:/.test(c),
  };
}

/** A producer's hand-over: its codec, slices, container and where it writes (its last argument: the app runs a streamed producer
 *  into its own stdout, `pipe:1`, and pumps that into a named pipe the final reads; src-tauri/src/jobs.rs `captured_output_args`). */
export function producerFacts(cmd) {
  const c = String(cmd ?? "");
  const tokens = c.match(/"[^"]*"|\S+/g) ?? [];
  const out = tokens.length ? tokens.at(-1).replace(/"/g, "") : null;
  return {
    codec: /-c:v\s+"?(rawvideo|ffv1)\b/.exec(c)?.[1] ?? null,
    slices: Number(/-slices\s+"?(\d+)/.exec(c)?.[1] ?? NaN) || null,
    threads: Number(/-threads:v\s+"?(\d+)/.exec(c.slice(Math.max(0, c.search(/-c:v\s+"?(rawvideo|ffv1)/))))?.[1] ?? NaN) || null,
    nut: /-f\s+"?nut\b/.test(c),
    output: out,
    toPipe: out !== null && (/^pipe:[12]$/.test(out) || /^\\\\\.\\pipe\\/i.test(out)),
    audio: /-c:a\s+"?(\w+)/.exec(c)?.[1] ?? null,
  };
}

/** The scratch folder of a streamed export, from its final's command line (the list of parts is named by its full path). */
function scratchOf(cmd) {
  const m = /-i\s+"?([^"]*?segments\.ffconcat)"?(?:\s|$)/.exec(String(cmd ?? ""));
  return m ? path.dirname(m[1]) : null;
}

/** A command line without what differs between two runs of the same export (folders, pipes, the broker's address and secret). */
function normalized(cmd) {
  return String(cmd ?? "")
    .replace(/ftp:\/\/export:[^@\s"]+@127\.0\.0\.1:\d+\/[^\s"]*/g, "<broker>")
    .replace(/[A-Za-z]:\\[^\s"]*?\\work\\exports\\[^\\\s"]+\\/gi, "<scratch>\\")
    .replace(/\\\\\.\\pipe\\[^\s"']+/gi, "<pipe>")
    .replace(/native-stream-[A-Za-z0-9]+/g, "native-stream-<id>")
    // Each run makes its project anew, in a folder named with a random suffix (sweep_qa_export_qa186_hd_685b92).
    .replace(/([\\/]projects[\\/])[^\\/\s"]+/gi, "$1<project>")
    .replace(/[A-Za-z]:\\[^\s"]*?(segments\.ffconcat|\.ass|\.txt|\.png|\.mp4|\.nut|\.json)/g, "<path>$1")
    .replace(/-fs\s+"?\d+"?/g, "-fs <n>")
    .replace(/\s+/g, " ")
    .trim();
}

// One PowerShell for the whole export: every 200 ms, each artdaddy-ffmpeg of the app with its working set and private bytes (commit) now and
// at its own peak (the kernel keeps both peaks, so a peak between two samples is not lost while the process lives). The command line and
// parent are read once per process.
const SAMPLER = String.raw`param([int]$AppPid, [int]$EveryMs = 200)
$known = @{}
while ($true) {
  $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  foreach ($p in @(Get-Process -Name 'artdaddy-ffmpeg' -ErrorAction SilentlyContinue)) {
    $id = $p.Id
    if (-not $known.ContainsKey($id)) {
      $c = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
      if ($c) { $known[$id] = [int]$c.ParentProcessId; [Console]::Out.WriteLine(('C|{0}|{1}|{2}' -f $id, $c.ParentProcessId, $c.CommandLine)) } else { $known[$id] = -1 }
    }
    if ($known[$id] -eq $AppPid) {
      try { [Console]::Out.WriteLine(('P|{0}|{1}|{2}|{3}|{4}' -f $id, $p.WorkingSet64, $p.PeakWorkingSet64, $p.PagedMemorySize64, $p.PeakPagedMemorySize64)) } catch { }
    }
  }
  [Console]::Out.WriteLine('#|' + $t)
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds $EveryMs
}
`;

function processSampler(t, everyMs = 200) {
  const script = path.join(path.dirname(t.dir), "qa186-sampler.ps1");
  if (!existsSync(script)) writeFileSync(script, SAMPLER);
  const child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-AppPid", String(t.pid), "-EveryMs", String(everyMs)], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const t0 = Date.now();
  const procs = new Map();
  const ticks = [];
  let current = [];
  let live = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const bar = line.indexOf("|");
      if (bar < 0) continue;
      const kind = line.slice(0, bar);
      const rest = line.slice(bar + 1);
      if (kind === "C") {
        const [pid, parent, ...cmd] = rest.split("|");
        if (Number(parent) === Number(t.pid)) {
          const text = cmd.join("|");
          procs.set(Number(pid), { pid: Number(pid), role: roleOf(text), cmd: text, first: null, last: null, peakWs: 0, peakCommit: 0, maxWs: 0, maxCommit: 0 });
        }
      } else if (kind === "P") {
        const [pid, ws, peakWs, pv, peakPv] = rest.split("|").map(Number);
        const p = procs.get(pid);
        if (!p) continue;
        p.maxWs = Math.max(p.maxWs, ws);
        p.maxCommit = Math.max(p.maxCommit, pv);
        p.peakWs = Math.max(p.peakWs, peakWs);
        p.peakCommit = Math.max(p.peakCommit, peakPv);
        current.push({ pid, ws, pv, role: p.role, peakWs: p.peakWs, peakCommit: p.peakCommit });
      } else if (kind === "#") {
        const at = Number(rest);
        for (const c of current) {
          const p = procs.get(c.pid);
          p.first ??= at;
          p.last = at;
        }
        const ours = current.filter((c) => c.role !== "other");
        ticks.push({
          at,
          n: ours.length,
          producers: ours.filter((c) => c.role === "producer").length,
          ws: total(ours, "ws"),
          pv: total(ours, "pv"),
          boundWs: total(ours, "peakWs"),
          boundCommit: total(ours, "peakCommit"),
          free: os.freemem(),
          roles: ours.map((c) => c.role).join(","),
        });
        live = current;
        current = [];
      }
    }
  });
  return {
    live: () => live.map((c) => ({ ...c, cmd: procs.get(c.pid)?.cmd ?? "" })),
    /** Every ffmpeg of the app seen so far, each with its role. */
    seen: () => [...procs.values()].map((p) => ({ pid: p.pid, role: p.role, cmd: p.cmd })),
    stop() {
      child.kill();
      const ours = ticks.filter((k) => k.n > 0);
      const s = (at) => (at === null ? null : round1((at - t0) / 1000));
      // One sample a second is enough to read the curve back.
      const series = [];
      for (const k of ours) if (!series.length || k.at - series.at(-1).at >= 1000) series.push(k);
      return {
        everyMs,
        samples: ticks.length,
        samplesWithExport: ours.length,
        sumCommitMiB: mib(most(ours.map((k) => k.pv))),
        sumResidentMiB: mib(most(ours.map((k) => k.ws))),
        boundCommitMiB: mib(most(ours.map((k) => k.boundCommit))),
        boundResidentMiB: mib(most(ours.map((k) => k.boundWs))),
        mostProducersAtOnce: most(ours.map((k) => k.producers)),
        minFreeMiB: mib(ours.length ? Math.min(...ours.map((k) => k.free)) : null),
        processes: [...procs.values()].map((p) => ({
          pid: p.pid,
          role: p.role,
          firstS: s(p.first),
          lastS: s(p.last),
          peakCommitMiB: mib(p.peakCommit),
          peakResidentMiB: mib(p.peakWs),
          maxCommitMiB: mib(p.maxCommit),
          maxResidentMiB: mib(p.maxWs),
          cmd: p.cmd,
        })),
        series: series.map((k) => ({ s: s(k.at), roles: k.roles, commitMiB: mib(k.pv), residentMiB: mib(k.ws), freeMiB: mib(k.free) })),
      };
    },
  };
}

/** The app's scratch (app_cache_dir/work under `root`), looked at every second: the files the export made, their size, the largest, any
 *  big enough to hold raw 8K frames. A file there at the first look (as Export is pressed) is not the export's: it is counted apart
 *  (`alreadyThere`), never judged; one removed and made again after that look is the export's (by its identity, arena.mjs). Small files of
 *  the export (the filter graphs and the list of parts) are copied to `copyTo` as they appear, to replay a producer by hand. */
export function scratchWatcher(copyTo, root = path.join(process.env.LOCALAPPDATA ?? "", IDENTIFIER, "work")) {
  const seen = new Map();
  const big = new Map();
  const copied = new Set();
  let before = null;
  const already = { files: 0, bytes: 0 };
  let maxTotal = 0;
  let maxFiles = 0;
  const walk = (dir, out) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, out);
      else
        try {
          const stats = statSync(full, { bigint: true });
          out.push({ full, rel: path.relative(root, full), size: Number(stats.size), id: idOf(stats) });
        } catch {
          /* gone meanwhile */
        }
    }
  };
  const look = () => {
    const files = [];
    walk(root, files);
    if (before === null) {
      before = new Map(files.map((f) => [f.rel, f.id]));
      already.files = files.length;
      already.bytes = total(files, "size");
    }
    const own = files.filter((f) => madeSince(before, f.rel, f.id));
    let sum = 0;
    for (const f of own) {
      sum += f.size;
      seen.set(f.rel, Math.max(seen.get(f.rel) ?? 0, f.size));
      if (f.size >= BIG_FILE) big.set(f.rel, Math.max(big.get(f.rel) ?? 0, f.size));
      if (copyTo && f.size <= 2 * MiB && !copied.has(f.rel))
        try {
          const dest = path.join(copyTo, f.rel);
          mkdirSync(path.dirname(dest), { recursive: true });
          copyFileSync(f.full, dest);
          copied.add(f.rel);
        } catch {
          /* gone or still being written */
        }
    }
    maxTotal = Math.max(maxTotal, sum);
    maxFiles = Math.max(maxFiles, own.length);
  };
  look();
  const timer = setInterval(look, 1000);
  return {
    stop() {
      clearInterval(timer);
      look();
      return {
        root,
        alreadyThere: { files: already.files, MiB: mib(already.bytes) },
        maxTotalMiB: mib(maxTotal),
        maxFiles,
        largest: [...seen].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([rel, size]) => ({ rel, MiB: mib(size) })),
        big: [...big].map(([rel, size]) => ({ rel, MiB: mib(size) })),
        copied: [...copied],
      };
    },
  };
}

/** The app's sidecars running now (children of the app named artdaddy-*), from the kernel. */
function sidecars(appPid) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(appPid)}" | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.Name }`],
    { encoding: "utf8", windowsHide: true },
  );
  return String(r.stdout ?? "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [pid, name] = l.split("|");
      return { pid: Number(pid), name: String(name ?? "").trim() };
    })
    .filter((p) => /^artdaddy-/i.test(p.name));
}

/** Wait until the app runs no sidecar (an import's thumbnails, waveform or transcription would share the export's processor). */
async function appIdle(t, ms = 240_000) {
  const t0 = performance.now();
  let last = [];
  while (performance.now() - t0 < ms) {
    last = sidecars(t.pid);
    if (last.length === 0) return { idle: true, waitedMs: Math.round(performance.now() - t0) };
    await t.sleep(1000);
  }
  return { idle: false, waitedMs: Math.round(performance.now() - t0), running: last };
}

/** Keep, in the page, the last lines of every export job of the app process as it ends (the supervisor's own feed). */
function watchEndedJobs(d) {
  return d
    .eval(
      `(async () => { if (window.__qaEndedJobsOn) return 'on'; const m = await import('/src/tools/jobSupervisor.ts'); const s = await m.jobSupervisor();
        if (!s) return 'no supervisor'; window.__qaEndedJobs = window.__qaEndedJobs ?? {};
        s.subscribe((v) => { if (v && v.lane === 'export' && v.state === 'exited')
          window.__qaEndedJobs[v.id] = { id: v.id, code: v.code, killed: v.killed, ended_at: v.ended_at, tail: m.jobStderr(v).slice(-4000) }; });
        window.__qaEndedJobsOn = true; return 'on'; })()`,
    )
    .catch((e) => `threw: ${e.message}`);
}

function endedJobs(d) {
  return d.eval(`JSON.parse(JSON.stringify(window.__qaEndedJobs ?? {}))`).catch(() => ({}));
}

/** The app process's export jobs as the page lists them (`jobs_list`), with the encoder each was remembered under. */
function nativeJobs(d) {
  return d
    .eval(
      `window.__TAURI_INTERNALS__.invoke('jobs_list').then((v) => v.filter((j) => j.lane === 'export').map((j) => ({ id: j.id, state: j.state, code: j.code,
        killed: j.killed, committed: j.committed ?? null, started_at: j.started_at ?? null, ended_at: j.ended_at ?? null, kind: j.meta?.kind ?? null,
        plan: j.meta?.telemetry?.plan ?? null, encoder: j.meta?.telemetry?.calibration?.encoder ?? null, engine: j.meta?.telemetry?.calibration?.engine ?? null,
        tail: String(j.stderr_tail ?? '').slice(-4000) })), (e) => 'threw: ' + String(e))`,
    )
    .catch((e) => `threw: ${e.message}`);
}

/** The native job's own report at its end (src-tauri/src/jobs/stream.rs): the resident peak it sampled, the commit peak the job object
 *  reported, the temporary bytes it accounted. The last of each in `tail`. */
export function diagnostics(tail) {
  const last = (re) => [...String(tail ?? "").matchAll(re)].at(-1) ?? null;
  const out = {};
  const resident = last(/native render resident: (\{[^\n]*\})/g);
  if (resident)
    try {
      out.resident = JSON.parse(resident[1]);
    } catch {
      out.resident = resident[1];
    }
  const temporary = last(/native render temporary: (\{[^\n]*\})/g);
  if (temporary)
    try {
      out.temporary = JSON.parse(temporary[1]);
    } catch {
      out.temporary = temporary[1];
    }
  const budget = last(/native render budget: configured_commit=(\d+), reported_peak=(\d+)/g);
  if (budget) out.budget = { configuredCommit: Number(budget[1]), reportedPeak: Number(budget[2]) };
  const failed = last(/native (?:streaming )?render failed: ([^\n]*)/g);
  if (failed) out.failed = failed[1];
  return out;
}

/** The question the app asks before an export (its own window), if one is open. */
function questionOpen(d) {
  return d.eval(`(() => { const q = document.querySelector('[data-export-question] [role=dialog]'); if (!q) return null;
    return { title: q.getAttribute('aria-label'), text: q.innerText.replace(/\\s+/g, ' ').slice(0, 500), buttons: [...q.querySelectorAll('button')].map((b) => b.innerText.trim()) }; })()`);
}

/** Answer a question the way the lane does (art-daddy/backlog#501): Continue, never Start anyway; Cancel when the same question comes back. */
async function answer(t, q, asked) {
  const again = asked.some((a) => a.title === q.title);
  const label = again ? "Cancel" : q.buttons.includes("Continue anyway") ? "Continue anyway" : q.buttons.includes("Continue") ? "Continue" : "Cancel";
  await t.d.clickText(label, { sel: "[data-export-question] button" });
  t.note(`the app asked "${q.title}" (${q.text.slice(0, 200)}); pressed ${label}`);
  return label;
}

/** The page's own rows of the export list for one file name: whether the app started it again (its memory retry) and under which encoder. */
function exportRows(d, filename) {
  return d
    .eval(
      `import('/src/timeline/exportQueue.ts').then((m) => m.listExportRecords().filter((r) => r.filename === ${JSON.stringify(filename)}).map((r) => ({
        job_id: r.job_id, state: r.state, attempt: r.attempt ?? 1, restarted: r.restarted ?? null, restartReason: r.restartReason ?? null,
        encoder: r.encoder ?? null, rung: r.rung ?? null, note: r.note ?? null, error: r.error ? String(r.error).slice(-700) : null })), (e) => 'threw: ' + String(e))`,
    )
    .catch((e) => `threw: ${e.message}`);
}

/** Each intent in this identity's export journal, with its state. */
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

function framesOf(file) {
  const r = spawnSync(ffprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames", "-of", "json", file], {
    encoding: "utf8",
    windowsHide: true,
  });
  try {
    return Number(JSON.parse(r.stdout).streams[0].nb_frames);
  } catch {
    return null;
  }
}

/** Whether the page runs #186 (its exportOptions.ts names LARGE_PICTURE_PIXELS): the checks of the command lines and the memory are this
 *  change's; on the base build the same scenario records what the old path does. */
function hasChange(d) {
  return d.eval(`import('/src/timeline/exportOptions.ts').then((m) => typeof m.LARGE_PICTURE_PIXELS === 'number', () => null)`).catch(() => null);
}

/** Whether the page draws a picture above 4096 x 4096 that x264 delivers in one command where the streamed engine would draw it with one
 *  producer (#186's second round: its exportOptions.ts reads such a picture as `processor-large`). */
function hasOnePass(d) {
  return d
    .eval(
      `import('/src/timeline/exportOptions.ts').then((m) => typeof m.finalEncoderKind === 'function' && m.finalEncoderKind({ width: 8192, height: 4096, fps: 30 }, 'quality') === 'processor-large', () => null)`,
    )
    .catch(() => null);
}

/** How many finished exports the page remembers for its estimate (src/store/exportJob.ts). */
function calibrationCount(d) {
  return d
    .eval(`(() => { try { const all = JSON.parse(localStorage.getItem('artdaddy-export-calibration-v4') ?? '[]'); return Array.isArray(all) ? all.length : null; } catch { return null; } })()`)
    .catch(() => null);
}

/** A one-second timer in the page and the page's visibility, from Save to the end. The estimate learns only from an export its watch saw
 *  working all along (exportTrace.ts `timedWork`): a gap of more than 30 s between the watch's ticks reads as the PC asleep, and a page
 *  hidden for five minutes (the window minimised, or covered) gets its timers run about once a minute (the estimate lane's minimised row),
 *  so its export teaches nothing. */
function pageTimerProbe(d) {
  return d
    .eval(
      `(() => { const old = window.__qa186timer; if (old) { clearInterval(old.id); document.removeEventListener('visibilitychange', old.seen); }
        const t = window.__qa186timer = { last: Date.now(), maxGap: 0, over30: 0, vis: [document.visibilityState] };
        t.seen = () => t.vis.push(document.visibilityState); document.addEventListener('visibilitychange', t.seen);
        t.id = setInterval(() => { const n = Date.now(); const g = n - t.last; if (g > t.maxGap) t.maxGap = g; if (g > 30000) t.over30++; t.last = n; }, 1000);
        return true; })()`,
    )
    .catch(() => null);
}

function pageTimerRead(d) {
  return d
    .eval(
      `(() => { const t = window.__qa186timer; if (!t) return null; clearInterval(t.id); document.removeEventListener('visibilitychange', t.seen); window.__qa186timer = null;
        return { maxGapMs: Math.max(t.maxGap, Date.now() - t.last), gapsOver30s: t.over30, visibility: t.vis }; })()`,
    )
    .catch(() => null);
}

async function reload(t) {
  await t.d.eval("setTimeout(() => location.reload(), 50), 'ok'").catch(() => null);
  await t.sleep(4000);
  const d = await t.app.alive();
  await d.waitFor("document.readyState === 'complete' && !!window.__artdaddyTest", 120_000);
  await t.sleep(2000);
}

/** Hold the processor's faster setting off (`false`) or leave it to the build (`null`: the stored copy is removed): the export flags are
 *  read once when the page loads, so the page is loaded again when the stored copy changes. The stand-in server answers 503, which keeps
 *  the stored copy as it is. */
async function fasterSetting(t, value) {
  const want = value === null ? null : JSON.stringify({ faster_x264: value });
  const read = () =>
    t.d.eval(`import('/src/api/exportFlags.ts').then((m) => m.exportFlag('faster_x264'), (e) => 'threw: ' + String(e))`).catch((e) => `threw: ${e.message}`);
  const stored = await t.d.eval(`localStorage.getItem(${JSON.stringify(FLAGS_KEY)})`);
  if (stored !== want || (await read()) !== (value ?? true)) {
    await t.d.eval(
      want === null
        ? `(localStorage.removeItem(${JSON.stringify(FLAGS_KEY)}), 'ok')`
        : `(localStorage.setItem(${JSON.stringify(FLAGS_KEY)}, ${JSON.stringify(want)}), 'ok')`,
    );
    await reload(t);
  }
  const now = await read();
  t.note(`faster_x264 is ${now} in the page (stored copy: ${want ?? "none"})`);
  return now;
}

/** The dialog as it stands before Export: its text, the Advanced settings (read while closed: the line about light compression is drawn
 *  there only when the app will use the faster setting), and whether the app's look at the encoder has answered. */
async function dialogBefore(t, { waitForLight = false } = {}) {
  await openExportDialog(t.d);
  const t0 = performance.now();
  let advanced = null;
  // The look at the encoder answers in about a second; Export pressed before it answers asks for Full whatever the app would pick.
  while (performance.now() - t0 < (waitForLight ? 15_000 : 3_000)) {
    await t.sleep(500);
    advanced = await t.d.eval(`document.querySelector('[data-testid=export-advanced]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null`);
    if (waitForLight && /light compression/i.test(advanced ?? "")) break;
  }
  await t.sleep(500);
  advanced = await t.d.eval(`document.querySelector('[data-testid=export-advanced]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null`);
  const s = await dialogState(t.d);
  const rows = await t.d.eval(`[...document.querySelectorAll('[aria-label="export video"] select')].map((x) => x.getAttribute('aria-label') + '=' + x.value)`);
  const estimate = await t.d.eval(`document.querySelector('[aria-label="export estimate"]')?.innerText?.trim() ?? null`);
  await t.shot("dialog-before-export").catch(() => {});
  return {
    waitedMs: Math.round(performance.now() - t0),
    light: /light compression/i.test(advanced ?? ""),
    advanced: (advanced ?? "").slice(0, 1500),
    selects: rows,
    estimate,
    all: String(s.all ?? "").slice(0, 1500),
  };
}

/** One export through the Export dialog to `file`, watched from Save to its end (Cancel pressed at `cancelAt` percent once the final runs),
 *  and what is left once it ended. */
async function watchedExport(t, { label, file, width, height, seconds, cancelAt = null, waitForLight = false, endMs = 45 * 60_000 }) {
  const facts = { label, path: file, file: path.basename(file), width, height, seconds, change: await hasChange(t.d), onePass: await hasOnePass(t.d) };
  facts.idleBefore = await appIdle(t);
  if (!facts.idleBefore.idle) t.note(`${label}: the app still ran ${JSON.stringify(facts.idleBefore.running)} after 4 min; exporting anyway`);
  facts.arenaBefore = arenaLook(arenaDir());
  await watchEndedJobs(t.d);
  const endedBefore = new Set(Object.keys((await endedJobs(t.d)) ?? {}));
  facts.machine = await t.machine();
  facts.dialog = await dialogBefore(t, { waitForLight });
  facts.calibrationsBefore = await calibrationCount(t.d);
  await pageTimerProbe(t.d);
  const sampler = processSampler(t);
  const scratch = scratchWatcher(path.join(t.dir, "scratch-copy"));
  facts.journalBefore = journalStates();
  const series = [];
  const questions = [];
  const flashes = [];
  const jobsSeen = new Map();
  let end = null;
  let cancel = null;
  let savedAt = null;
  let goneAt = null;
  let refusedAt = null;
  let lastJobsLook = 0;
  try {
    ({ savedAt } = await startExport(t.d, t.pid, file));
    const endBy = Date.now() + endMs;
    for (;;) {
      const s = await dialogState(t.d);
      const at = (performance.now() - savedAt) / 1000;
      const pct = Number(/(\d+)%/.exec(s.status ?? "")?.[1] ?? NaN);
      const q = await questionOpen(t.d).catch(() => null);
      if (q) {
        const pressed = await answer(t, q, questions);
        questions.push({ s: round1(at), title: q.title, text: q.text, pressed });
        if (pressed === "Cancel") refusedAt = Date.now();
      }
      const restarted = await t.d
        .eval(`document.querySelector('[aria-label="export video"] [data-testid=export-dialog-restarted]')?.innerText?.trim() ?? null`)
        .catch(() => null);
      if (!series.length || at - series.at(-1).s >= 0.9 || restarted !== series.at(-1).restarted)
        series.push({ s: round1(at), status: s.status, pace: s.pace, bar: s.bar ?? null, restarted });
      // The app process's jobs every few seconds: a stopped attempt's last lines are forgotten soon after the page has read them.
      if (Date.now() - lastJobsLook > 3000) {
        lastJobsLook = Date.now();
        const jobs = await nativeJobs(t.d);
        if (Array.isArray(jobs)) for (const j of jobs) jobsSeen.set(j.id, { ...(jobsSeen.get(j.id) ?? {}), ...j, seenAtS: round1(at) });
      }
      if (s.open && ["Done", "Failed", "Cancelled"].includes(s.status)) {
        // A failure the app is about to start again (its memory retry) must not end the watch: look twice more first.
        if (s.status === "Failed" && cancel === null) {
          let back = null;
          for (const wait of [3000, 3000]) {
            await t.sleep(wait);
            const again = await dialogState(t.d);
            if (again.status !== "Failed") back = again;
          }
          if (back) {
            flashes.push({ s: round1(at), status: s.status, then: back.status, error: s.error });
            t.note(`${label}: the dialog said Failed at ${round1(at)} s, then ${back.status}`);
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
      if (cancelAt !== null && cancel === null && pct >= cancelAt && sampler.live().some((p) => p.role === "final")) {
        const live = sampler.live();
        cancel = {
          atS: round1(at),
          percent: pct,
          status: s.status,
          live: live.map((p) => ({ pid: p.pid, role: p.role })),
          scratch: scratchOf(live.find((p) => p.role === "final")?.cmd),
          pressedAt: performance.now(),
        };
        await pressInDialog(t.d, "Cancel render");
        t.note(`${label}: pressed Cancel render at ${cancel.atS} s (${s.status}) with ${live.map((p) => p.role).join(", ")} running`);
      }
      if (Date.now() > endBy) throw new Error(`${label}: the export did not end within ${endMs / 60_000} min (last: ${s.status})`);
      await t.sleep(cancel ? 100 : 500);
    }
    facts.saveToEndMs = Math.round(performance.now() - savedAt);
    const g0 = performance.now();
    // The export's own ffmpeg, as the sampler saw them up to its end, not the app's later work on the delivered file.
    const own = exportOwn(sampler.seen());
    const gone = await ownGone(own, { look: () => childrenNamed(t.pid), roleOf, sleep: (ms) => t.sleep(ms) });
    if (gone.goneMs !== null) goneAt = g0 + gone.goneMs;
    facts.exportProcesses = own.map((p) => ({ pid: p.pid, role: p.role }));
    facts.exportProcessesLeft = gone.left.map((p) => ({ pid: p.pid, role: p.role }));
    if (gone.error) facts.exportProcessesError = gone.error;
    facts.processesGoneAfterEndMs = goneAt === null ? null : Math.round(goneAt - g0);
    if (cancel) {
      cancel.toCancelledMs = Math.round(g0 - cancel.pressedAt);
      cancel.toProcessesGoneMs = goneAt === null ? null : Math.round(goneAt - cancel.pressedAt);
      delete cancel.pressedAt;
    }
    await t.sleep(1500);
  } finally {
    facts.memory = sampler.stop();
    facts.scratch = scratch.stop();
  }
  facts.cancel = cancel;
  facts.questions = questions;
  facts.flashes = flashes;
  facts.series = series;
  facts.restarted = series.some((x) => x.restarted) || flashes.length > 0;
  facts.end = end && {
    status: end.status,
    saved: end.saved,
    error: end.error,
    details: end.details ? String(end.details).slice(0, 2000) : null,
    queue: end.queue,
    all: String(end.all ?? "").slice(0, 1200),
  };
  const procs = facts.memory.processes;
  facts.finals = procs.filter((p) => p.role === "final").map((p) => ({ pid: p.pid, ...finalFacts(p.cmd), scratch: scratchOf(p.cmd), normalized: normalized(p.cmd) }));
  facts.producers = procs.filter((p) => p.role === "producer").map((p) => ({ pid: p.pid, firstS: p.firstS, lastS: p.lastS, ...producerFacts(p.cmd), normalized: normalized(p.cmd) }));
  facts.sound = procs.filter((p) => p.role === "sound").map((p) => ({ pid: p.pid, normalized: normalized(p.cmd) }));
  facts.other = procs.filter((p) => p.role === "other").map((p) => ({ pid: p.pid, cmd: String(p.cmd).slice(0, 400) }));
  // Folders the finals named, and what is left in the app's export scratch.
  const s0 = performance.now();
  const scratchDirs = [...new Set(facts.finals.map((f) => f.scratch).filter(Boolean))];
  while (performance.now() - s0 < 15_000 && scratchDirs.some((d) => existsSync(d))) await t.sleep(500);
  facts.scratchLeft = scratchDirs.filter((d) => existsSync(d));
  facts.scratchNamed = scratchDirs;
  facts.arenaAfter = arenaLook(arenaDir());
  facts.partials = partialsIn(path.dirname(file));
  facts.journalAfter = journalStates();
  const ended = Object.values((await endedJobs(t.d)) ?? {}).filter((j) => !endedBefore.has(String(j.id)));
  const listed = await nativeJobs(t.d);
  if (Array.isArray(listed)) for (const j of listed) jobsSeen.set(j.id, { ...(jobsSeen.get(j.id) ?? {}), ...j, seenAtS: "after" });
  for (const j of ended) jobsSeen.set(j.id, { ...(jobsSeen.get(j.id) ?? {}), ...j, state: "exited", fromFeed: true });
  facts.jobs = [...jobsSeen.values()]
    .filter((j) => !endedBefore.has(String(j.id)))
    .map((j) => ({ ...j, diagnostics: diagnostics(j.tail), tail: String(j.tail ?? "").slice(-1500) }));
  // The job that reported its peaks (the streamed export's native job); the last one when there were several.
  facts.native = [...facts.jobs].reverse().map((j) => j.diagnostics).find((x) => x.budget || x.resident) ?? null;
  facts.rows = await exportRows(t.d, path.basename(file));
  facts.pageTimer = await pageTimerRead(t.d);
  facts.calibrationLast = await t.d
    .eval(`(() => { try { const all = JSON.parse(localStorage.getItem('artdaddy-export-calibration-v4') ?? '[]'); const c = all[all.length - 1];
      return c ? { count: all.length, encoder: c.encoder ?? null, size: c.output ? c.output.width + 'x' + c.output.height : null, engine: c.engine ?? null,
        elapsedSeconds: c.elapsedSeconds ?? null, memoryBytes: c.memoryBytes ?? null, seconds: c.workload?.durationSeconds ?? null } : null; } catch (e) { return String(e); } })()`)
    .catch((e) => String(e));
  if (end?.status === "Done" && existsSync(file)) {
    facts.size = statSync(file).size;
    facts.sha256 = await sha256(file);
  }
  keep(t, label, facts);
  return facts;
}

/** Each ffmpeg's own peaks and their sum, for the record; past the floor, every command line of the export with them. */
function peaksNote(t, f) {
  const m = f.memory;
  const ours = m.processes.filter((p) => p.role !== "other");
  t.note(
    `${f.label}: each ffmpeg's own peak, committed / resident MiB: ` +
      ours.map((p) => `${p.role} ${p.pid} ${p.peakCommitMiB} / ${p.peakResidentMiB} (${p.firstS}-${p.lastS} s)`).join("; ") +
      `; summed while they ran: ${m.sumCommitMiB} / ${m.sumResidentMiB} MiB, at most ${m.mostProducersAtOnce} producer(s) at once`,
  );
  const over = m.sumCommitMiB === null || m.sumCommitMiB >= FLOOR.commit || m.sumResidentMiB === null || m.sumResidentMiB >= FLOOR.resident;
  if (over) for (const p of ours) t.note(`${f.label}: past the 16 GB floor; ${p.role} ${p.pid} (peak ${p.peakCommitMiB} / ${p.peakResidentMiB} MiB) ran: ${p.cmd}`);
}

/** The checks of one export. `veryfast`: the app was expected to pick the faster setting; "dialog": the app's own choice, as its dialog
 *  said it before Export, is what the command line must carry. `streamed`: the export keeps the streamed engine on a build that draws
 *  a large x264 picture in one command (several layers at once). */
async function judge(t, f, { veryfast = false, bytes = false, streamed: keepsStreamed = false } = {}) {
  const { label } = f;
  const large = f.width * f.height > LARGE_PICTURE_PIXELS;
  const change = f.change === true;
  const onePassBuild = change && f.onePass === true;
  const fromDialog = veryfast === "dialog";
  const fast = fromDialog ? f.dialog.light === true : veryfast === true;
  const m = f.memory;
  t.note(
    `${label}: build has #186: ${f.change}, its one command above 4096 x 4096: ${f.onePass}; Save to ${f.end?.status ?? "no end"} ${round1((f.saveToEndMs ?? 0) / 1000)} s; memory of the export's processes: ` +
      `sampled sum ${m.sumCommitMiB} MiB committed / ${m.sumResidentMiB} MiB resident (bound from each process's own peak: ${m.boundCommitMiB} / ` +
      `${m.boundResidentMiB}); native: ${JSON.stringify(f.native)}; least free memory ${m.minFreeMiB} MiB; scratch at most ${f.scratch.maxTotalMiB} MiB in ` +
      `${f.scratch.maxFiles} files${f.scratch.alreadyThere?.files ? ` (not counting ${f.scratch.alreadyThere.files} file(s), ${f.scratch.alreadyThere.MiB} MiB, already there as Export was pressed)` : ""}`,
  );
  const fin = f.finals.at(-1) ?? null;
  t.check(`${label}: the export's final command was read while it ran`, fin !== null, `${f.finals.length} final(s), ${f.producers.length} producer(s), ${f.sound.length} sound`);
  if (fin) {
    const streamed = fin.streamed;
    if (large && onePassBuild && fin.codec === "libx264")
      t.check(
        keepsStreamed
          ? `${label}: streamed, with producers (its layers keep the streamed engine)`
          : `${label}: drawn in one command with no producer (a picture above 4096 x 4096 that x264 delivers, where the streamed engine would use one producer)`,
        keepsStreamed ? streamed && f.producers.length > 0 : !streamed && f.producers.length === 0,
        JSON.stringify({ streamed, producers: f.producers.length }),
      );
    if (f.chipOff) t.check(`${label}: with the Graphics chip switch Off the final encodes with x264`, fin.codec === "libx264", `${fin.codec}`);
    if (/_(amf|nvenc|qsv)$/.test(fin.codec ?? "")) {
      // Graphics chip Auto picks the chip on this PC up to its own size: x264's threads, preset and lookahead are not this export's.
      t.note(`${label}: the graphics chip encoded (${fin.codec}), as Graphics chip Auto picks on this PC; x264 did not run`);
    } else {
      // Above 4096 x 4096 x264 runs on one thread on either engine; below it, one command leaves the count to x264.
      const wantThreads = large && change && (streamed || onePassBuild) ? 1 : !streamed ? null : f.width * f.height > 1920 * 1080 ? 2 : 1;
      t.check(`${label}: x264 encodes on ${wantThreads ?? "its own count of"} thread(s)`, fin.codec === "libx264" && fin.threads === wantThreads, JSON.stringify({ codec: fin.codec, threads: fin.threads }));
      const wantPreset = fast ? "veryfast" : null;
      t.check(`${label}: x264's preset is ${wantPreset ?? "its default (medium)"}`, fin.preset === wantPreset, `preset ${fin.preset}`);
      const wantLookahead = large && change && !fast ? 10 : null;
      t.check(`${label}: lookahead ${wantLookahead === null ? "left to the preset" : `capped at ${wantLookahead}`}`, fin.lookahead === wantLookahead, `-rc-lookahead ${fin.lookahead}`);
    }
    t.check(`${label}: the final writes through the app's broker`, fin.broker);
    if (streamed) {
      const wantCodec = large && change ? "rawvideo" : "ffv1";
      t.check(`${label}: producers ran`, f.producers.length > 0, `${f.producers.length}`);
      t.check(
        `${label}: every producer hands its frames over as ${wantCodec}${wantCodec === "rawvideo" ? ", not sliced" : ""}`,
        f.producers.length > 0 && f.producers.every((p) => p.codec === wantCodec && (wantCodec !== "rawvideo" || p.slices === null)),
        JSON.stringify(f.producers.map((p) => ({ codec: p.codec, slices: p.slices }))),
      );
      t.check(`${label}: every producer writes NUT into a pipe, not a file`, f.producers.length > 0 && f.producers.every((p) => p.nut && p.toPipe), JSON.stringify(f.producers.map((p) => p.output)));
      t.note(`${label}: at most ${m.mostProducersAtOnce} producer(s) at once`);
    }
  }
  if (large) peaksNote(t, f);
  if (large && change) {
    t.check(`${label}: the export's processes together stayed under the 16 GB floor's committed memory (4,096 MiB), sampled every ${m.everyMs} ms`, m.sumCommitMiB !== null && m.sumCommitMiB < FLOOR.commit, `${m.sumCommitMiB} MiB`);
    t.check(`${label}: ... and under its resident memory (3,584 MiB)`, m.sumResidentMiB !== null && m.sumResidentMiB < FLOOR.resident, `${m.sumResidentMiB} MiB`);
    const peak = f.native?.budget?.reportedPeak ?? null;
    const resident = f.native?.resident?.sampled_peak ?? null;
    t.check(`${label}: the app's own job reported a commit peak under 4,096 MiB`, peak !== null && peak / MiB < FLOOR.commit, `${mib(peak)} MiB`);
    t.check(`${label}: the app's own job sampled a resident peak under 3,584 MiB`, resident !== null && resident / MiB < FLOOR.resident, `${mib(resident)} MiB`);
  }
  if (f.questions.length) t.note(`${label}: the app asked before it began: ${JSON.stringify(f.questions)}`);
  if (large && change)
    t.check(`${label}: the app did not have to start the export again (no memory retry)`, !f.restarted, JSON.stringify({ flashes: f.flashes, rows: f.rows }).slice(0, 600));
  else if (f.restarted) t.note(`${label}: the app started the export again: ${JSON.stringify({ flashes: f.flashes, rows: f.rows }).slice(0, 600)}`);
  t.check(`${label}: no scratch file of 40 MiB or more (raw 8K frames are 48 MiB each) while it ran`, f.scratch.big.length === 0, JSON.stringify(f.scratch.big));
  const named = (list) => (list ?? []).map((p) => `${p.role} ${p.pid}`).join(", ") || "none";
  t.check(
    `${label}: every ffmpeg of the export ended within 30 s of the end`,
    f.processesGoneAfterEndMs !== null && (f.exportProcesses ?? []).length > 0,
    !(f.exportProcesses ?? []).length
      ? "the lane saw none of the export's processes, so none can be vouched for"
      : f.processesGoneAfterEndMs !== null
        ? `${f.processesGoneAfterEndMs} ms (the export's: ${named(f.exportProcesses)})`
        : `still running at 30 s: ${named(f.exportProcessesLeft)}${f.exportProcessesError ? `; the last look failed: ${f.exportProcessesError}` : ""}`,
  );
  t.check(`${label}: the scratch folder the final named is gone`, f.scratchNamed.length > 0 ? f.scratchLeft.length === 0 : true, f.scratchLeft.join(", ") || f.scratchNamed.join(", ") || "no scratch named (one pass)");
  t.check(`${label}: no partial is left beside the destination`, f.partials.length === 0, f.partials.join(", "));
  const open = f.journalAfter.filter((j) => j.dest === f.file && !["published", "failed", "cancelled"].includes(j.state));
  t.check(`${label}: no export of this file is left open in the app's journal`, open.length === 0, JSON.stringify(open));
  if (f.cancel !== undefined && f.cancel !== null) return;
  t.check(`${label}: the export finished`, f.end?.status === "Done", f.end?.all?.slice(0, 400));
  if (f.end?.status !== "Done") return;
  if (fromDialog) t.note(`${label}: the app chose ${fast ? "the faster setting (veryfast)" : "x264's normal setting (medium)"} by itself: ${f.dialog.advanced.slice(0, 300)}`);
  else t.check(`${label}: the dialog ${fast ? "said" : "did not say"} it will use light compression`, f.dialog.light === fast, f.dialog.advanced.slice(0, 300));
  const card = endCardSeconds(f.width, f.height);
  const info = probe(f.path);
  const frames = framesOf(f.path);
  const wantFrames = Math.round((f.seconds + card) * 30);
  t.check(`${label}: the picture is ${f.width}x${f.height} H.264`, info.video?.width === f.width && info.video?.height === f.height && info.video?.codec === "h264", JSON.stringify(info.video));
  t.check(`${label}: the length is ${f.seconds} s plus the end card (${card} s)`, near(info.duration, f.seconds + card, 0.3), `${info.duration} s`);
  t.check(`${label}: ${wantFrames} frames (30 fps)`, frames !== null && Math.abs(frames - wantFrames) <= 1, `${frames} frames`);
  const decoded = decodesCleanly(f.path);
  t.check(`${label}: every frame decodes without an error`, decoded.ok, decoded.errors);
  // The export teaches the app's estimate of the next one like it, when its watch could vouch for its time: the page's timers never stood
  // still 30 s from Save to the end (a hidden page's are run about once a minute, and then nothing is learned, by design).
  const learned = typeof f.calibrationsBefore === "number" && typeof f.calibrationLast?.count === "number" && f.calibrationLast.count > f.calibrationsBefore;
  const timer = f.pageTimer ?? null;
  const memory = JSON.stringify({ before: f.calibrationsBefore, after: f.calibrationLast, pageTimer: timer });
  if (timer && timer.maxGapMs < 30_000) t.check(`${label}: the export taught the app's estimate (its page's timers never stood still 30 s)`, learned, memory);
  else t.note(`${label}: the page's timers stood still ${timer ? round1(timer.maxGapMs / 1000) : "?"} s at most (visibility ${JSON.stringify(timer?.visibility ?? null)}), so the export's watch could not vouch for its time; the estimate ${learned ? "learned from it all the same" : "learned nothing, as designed"}: ${memory}`);
  t.note(`${label}: ${f.size} bytes, sha256 ${f.sha256}; encoder remembered as ${JSON.stringify(f.calibrationLast)}`);
  keep(t, `${label}.file`, { info, frames, decoded, size: f.size, sha256: f.sha256 });
  if (bytes && COMPARE_RUN) {
    let other = null;
    try {
      other = JSON.parse(readFileSync(path.join(COMPARE_RUN, t.result.name, "qa186.json"), "utf8"))?.[label] ?? null;
    } catch (e) {
      t.note(`${label}: no ${label} in ${COMPARE_RUN}: ${e.message}`);
    }
    if (other) {
      t.check(
        `${label}: byte for byte the file the other build made (${path.basename(COMPARE_RUN)}, #186 ${other.change})`,
        other.sha256 === f.sha256 && other.size === f.size,
        `${f.size} ${f.sha256} vs ${other.size} ${other.sha256}`,
      );
      // Normalized again from both runs' raw command lines, so a run recorded before a change to normalized() still compares fairly.
      const lines = (x) =>
        (x.memory?.processes ?? [])
          .filter((p) => ["final", "producer", "sound"].includes(p.role))
          .map((p) => `${p.role}: ${normalized(p.cmd)}`)
          .sort();
      const mine = lines(f);
      const theirs = lines(other);
      const firstDiff = mine.findIndex((l, i) => l !== theirs[i]);
      t.check(
        `${label}: the same command lines as the other build (folders, pipes and the broker taken out)`,
        mine.length > 0 && JSON.stringify(mine) === JSON.stringify(theirs),
        firstDiff < 0 && mine.length === theirs.length ? `${mine.length} command lines` : `${mine.length} vs ${theirs.length}; first differing: ${mine[firstDiff] ?? ""} | ${theirs[firstDiff] ?? ""}`.slice(0, 1200),
      );
    }
  }
}

async function eightK(t, label, seconds) {
  const clip = fixture(t, 8192, 4096, seconds);
  const { canvas } = await projectWith(t, `qa186 ${label}`, [{ file: clip, at: 0 }]);
  t.check(`the canvas took the 8K clip's size: 8192x4096 at 30 fps, ${seconds * 30} frames`, canvas.width === 8192 && canvas.height === 4096 && canvas.fps === 30 && canvas.frames === seconds * 30, JSON.stringify(canvas));
}

/** The mean colour (8-bit RGB) of one region of the picture at `seconds`; x, y, w and h are fractions of the frame. */
function regionColour(file, seconds, { x, y, w, h }) {
  const crop = `crop=trunc(iw*${w}/2)*2:trunc(ih*${h}/2)*2:trunc(iw*${x}/2)*2:trunc(ih*${y}/2)*2`;
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1", "-vf", `${crop},scale=1:1:flags=area`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], {
    windowsHide: true,
    maxBuffer: 1 << 20,
  });
  return r.status === 0 && r.stdout?.length >= 3 ? [...r.stdout.subarray(0, 3)] : null;
}

const answered = (r) => !!r && r.ok !== false && !r.error;
const clipsOf = (tl, kind) => (tl?.tracks ?? []).filter((tr) => tr.kind === kind).flatMap((tr) => (tr.clips ?? []).map((c) => ({ ...c, track: tr.id, z: tr.z ?? 0 })));

/** The editor's timeline once it passes `test` (a tool's change lands a moment after its answer), or as it stands after `ms`. */
async function timelineUntil(t, test, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const tl = JSON.parse(await t.d.eval(`JSON.stringify(window.__artdaddyTest.editor.getState().timeline ?? null)`));
    if (test(tl) || Date.now() > end) return tl;
    await t.sleep(300);
  }
}

/** A new project whose canvas is set over the app's MCP door (as an assistant would set it): width x height at 30 fps. */
async function mcpProject(t, label, width, height) {
  await t.project(label);
  const client = await mcp(t);
  const settings = await client.call("set_project_settings", { size: { width, height }, fps: 30 });
  if (!answered(settings)) throw new Error(`set_project_settings: ${JSON.stringify(settings).slice(0, 300)}`);
  return client;
}

/** qa186-8k-layers' project, on an 8192 x 4096 canvas: the ten-second 8K clip's first six seconds on V1 (with its sound) from 0 to 6 s; the
 *  eight-second 8K clip's first six seconds on a video track above it from 2 to 8 s, fading in over its first two seconds (a crossfade from
 *  the lower clip to it: both 8K pictures are drawn from 2 to 6 s); and a title across the eight seconds on a text track, its words, outline,
 *  shadow and box all #FF00FF, so the file shows whether it was drawn on top. */
async function layersProject(t) {
  const client = await mcpProject(t, "qa186 8k layers", 8192, 4096);
  const sources = [fixture(t, 8192, 4096, 10), fixture(t, 8192, 4096, 8)];
  const [a, b] = [await importLinked(client, sources[0]), await importLinked(client, sources[1])];
  await addClips(client, [{ media_ref: a, timeline_in: 0, source_span: [0, 6], with_audio: true }]);
  const made = await client.call("add_track", { kind: "video", z: 10 });
  const top = made?.track_id ?? made?.payload?.track_id ?? null;
  t.check("a video track was added above V1", answered(made) && !!top, JSON.stringify(made).slice(0, 300));
  await addClips(client, [{ media_ref: b, track_id: top, timeline_in: 60, source_span: [0, 6], with_audio: false }]);
  let tl = await timelineUntil(t, (x) => clipsOf(x, "video").length >= 2);
  const upper = clipsOf(tl, "video").find((c) => c.track === top);
  const faded = await client.call("set_clip_properties", { clip_ids: [upper?.id], fade: { in: 60 } });
  t.check("the upper clip was given a fade in of 60 frames", answered(faded), JSON.stringify(faded).slice(0, 300));
  const magenta = "#FF00FF";
  const title = await client.call("add_text_clips", {
    entries: [
      {
        timeline_in: 0,
        timeline_out: 240,
        content: "8K LAYERS",
        style: { size: "xl", color: magenta, outline: { color: magenta, width: 0 }, shadow: { color: magenta, depth: 0 }, box: { color: magenta, opacity: 1, padding: 48 } },
        transform: { position: { x: 0.5, y: 0.5 } },
      },
    ],
  });
  t.check("a title was placed across the eight seconds", answered(title), JSON.stringify(title).slice(0, 300));
  tl = await timelineUntil(t, (x) => clipsOf(x, "text").length >= 1 && clipsOf(x, "video").some((c) => c.track === top && Number(c.fade?.in) === 60));
  const video = clipsOf(tl, "video").sort((x, y) => Number(x.timeline_in) - Number(y.timeline_in));
  const text = clipsOf(tl, "text");
  const [v1, v2] = video;
  const shown = await canvas(t.d);
  t.check("the canvas is 8192x4096 at 30 fps, 240 frames", shown.width === 8192 && shown.height === 4096 && shown.fps === 30 && shown.frames === 240, JSON.stringify(shown));
  t.check(
    "the timeline: two 8K clips on two video tracks, the upper one over the lower one from 2 s to 6 s and fading in for its first 2 s, and one title on a text track",
    video.length === 2 &&
      v1.track !== v2.track &&
      v2.z > v1.z &&
      v1.timeline_in === 0 &&
      v1.timeline_out === 180 &&
      v2.timeline_in === 60 &&
      v2.timeline_out === 240 &&
      Number(v2.fade?.in) === 60 &&
      text.length === 1 &&
      text[0].timeline_in === 0 &&
      text[0].timeline_out === 240,
    JSON.stringify({
      video: video.map((c) => ({ track: c.track, z: c.z, in: c.timeline_in, out: c.timeline_out, fade: c.fade ?? null, media: c.media_ref })),
      text: text.map((c) => ({ track: c.track, in: c.timeline_in, out: c.timeline_out })),
    }),
  );
  return [a, b];
}

/** qa186-8k-portrait's project: a 4320 x 7680 canvas with the ten-second 8K clip's first eight seconds fitted into it (contain), so the 8K
 *  picture is 4320 x 2160 across the middle, black above and below. */
async function portraitProject(t) {
  const client = await mcpProject(t, "qa186 8k portrait", 4320, 7680);
  const ref = await importLinked(client, fixture(t, 8192, 4096, 10));
  await addClips(client, [{ media_ref: ref, timeline_in: 0, source_span: [0, 8], with_audio: true }]);
  let tl = await timelineUntil(t, (x) => clipsOf(x, "video").length >= 1);
  const fit = await client.call("set_clip_properties", { clip_ids: [clipsOf(tl, "video")[0]?.id], fit: "contain" });
  t.check("the 8K clip was fitted into the canvas (contain)", answered(fit), JSON.stringify(fit).slice(0, 300));
  tl = await timelineUntil(t, (x) => clipsOf(x, "video")[0]?.fit === "contain");
  const video = clipsOf(tl, "video");
  const shown = await canvas(t.d);
  t.check("the canvas is 4320x7680 at 30 fps, 240 frames", shown.width === 4320 && shown.height === 7680 && shown.fps === 30 && shown.frames === 240, JSON.stringify(shown));
  t.check(
    "one 8K clip on the timeline, 0 to 240 frames, fitted (contain)",
    video.length === 1 && video[0].timeline_in === 0 && video[0].timeline_out === 240 && video[0].fit === "contain",
    JSON.stringify(video.map((c) => ({ in: c.timeline_in, out: c.timeline_out, fit: c.fit ?? null, media: c.media_ref }))),
  );
}

const CHIP_PREF = "artdaddy.chipPref.v1";

/** The Graphics chip switch (Advanced settings) at Off (`true`) as this PC remembers it (src/timeline/chipPref.ts), or back to Auto. */
function chipSwitchOff(t, off) {
  return t.d.eval(off ? `(localStorage.setItem('${CHIP_PREF}', 'off'), localStorage.getItem('${CHIP_PREF}'))` : `(localStorage.removeItem('${CHIP_PREF}'), localStorage.getItem('${CHIP_PREF}'))`);
}

/** One byte-for-byte case at HD or 4K: as the app picks its encoder (Graphics chip Auto: the chip on this PC), or with the Graphics chip
 *  switch Off so x264 encodes it (`x264`), as on a PC whose chip cannot. */
function bytesAt({ name, label, width, height, seconds, clip, x264 = false }) {
  return {
    name,
    group: "qa186",
    named: true,
    async run(t) {
      await fasterSetting(t, false);
      const { canvas } = await projectWith(t, `qa186 ${label}`, [{ file: clip(t, seconds), at: 0 }]);
      t.check(`the canvas is ${width}x${height} at 30 fps, ${seconds * 30} frames`, canvas.width === width && canvas.height === height && canvas.frames === seconds * 30, JSON.stringify(canvas));
      if (x264) t.note(`${label}: Graphics chip Off (${CHIP_PREF} = ${await chipSwitchOff(t, true)})`);
      let f;
      try {
        f = await watchedExport(t, { label, file: path.join(outDir(t), `qa186 ${label}.mp4`), width, height, seconds });
      } finally {
        if (x264) await chipSwitchOff(t, false);
      }
      f.chipOff = x264;
      await judge(t, f, { bytes: true });
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  };
}

const bytes = [
  bytesAt({ name: "qa186-bytes-hd", label: "hd", width: 1920, height: 1080, seconds: 20, clip: (t, s) => t.fixtures.busy(s) }),
  bytesAt({ name: "qa186-bytes-4k", label: "4k", width: 3840, height: 2160, seconds: 8, clip: (t, s) => t.fixtures.busy4k(s) }),
  bytesAt({ name: "qa186-bytes-hd-x264", label: "hd x264", width: 1920, height: 1080, seconds: 20, clip: (t, s) => t.fixtures.busy(s), x264: true }),
  bytesAt({ name: "qa186-bytes-4k-x264", label: "4k x264", width: 3840, height: 2160, seconds: 8, clip: (t, s) => t.fixtures.busy4k(s), x264: true }),
  {
    name: "qa186-bytes-4096sq",
    group: "qa186",
    named: true,
    async run(t) {
      await fasterSetting(t, false);
      const { canvas } = await projectWith(t, "qa186 4096sq", [{ file: fixture(t, 4096, 4096, 2), at: 0 }]);
      t.check("the canvas is 4096x4096 at 30 fps, 60 frames (the largest picture the change leaves alone)", canvas.width === 4096 && canvas.height === 4096 && canvas.frames === 60, JSON.stringify(canvas));
      const f = await watchedExport(t, { label: "4096sq", file: path.join(outDir(t), "qa186 4096sq.mp4"), width: 4096, height: 4096, seconds: 2 });
      await judge(t, f, { bytes: true });
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
];

const eightKs = [
  {
    name: "qa186-8k-short",
    group: "qa186",
    named: true,
    async run(t) {
      await fasterSetting(t, null);
      await eightK(t, "8k short", 2);
      const f = await watchedExport(t, { label: "8k-short", file: path.join(outDir(t), "qa186 8k short.mp4"), width: 8192, height: 4096, seconds: 2 });
      await judge(t, f, { veryfast: false });
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
  {
    name: "qa186-8k-line",
    group: "qa186",
    named: true,
    async run(t) {
      await fasterSetting(t, null);
      await eightK(t, "8k line", 10);
      const f = await watchedExport(t, { label: "8k-line", file: path.join(outDir(t), "qa186 8k line.mp4"), width: 8192, height: 4096, seconds: 10, waitForLight: true });
      await judge(t, f, { veryfast: true });
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
  {
    name: "qa186-8k-cancel",
    group: "qa186",
    named: true,
    async run(t) {
      await fasterSetting(t, null);
      await eightK(t, "8k cancel", 10);
      const file = path.join(outDir(t), "qa186 8k cancel.mp4");
      const f = await watchedExport(t, { label: "8k-cancel", file, width: 8192, height: 4096, seconds: 10, cancelAt: 40, waitForLight: true });
      t.check("Cancel was pressed while the final ran, at 40% or more", f.cancel !== null && f.cancel.live.some((p) => p.role === "final"), JSON.stringify(f.cancel));
      t.check("the dialog says Cancelled and names no saved file", f.end?.status === "Cancelled" && !f.end?.saved, f.end?.all?.slice(0, 300));
      t.check("every ffmpeg of the export ended within 10 s of Cancel", f.cancel?.toProcessesGoneMs !== null && f.cancel?.toProcessesGoneMs < 10_000, `${f.cancel?.toProcessesGoneMs} ms (dialog Cancelled after ${f.cancel?.toCancelledMs} ms)`);
      t.check("no file is left where it was to be saved", !existsSync(file), file);
      // One command names no folder of parts; what it made in the app's export scratch is checked below.
      t.check("the scratch folder of the export, named at Cancel, is gone", f.cancel?.scratch ? !existsSync(f.cancel.scratch) : f.onePass === true, f.cancel?.scratch ?? "no scratch named");
      const leftNew = ownSince(f.arenaBefore, f.arenaAfter).map(([name]) => name);
      if (leftNew.length < f.arenaAfter.length) t.note(`8k-cancel: already in the export scratch before this export: ${f.arenaBefore.map(([name]) => name).join(", ")}`);
      t.check("nothing this export made is left in the app's export scratch", leftNew.length === 0, leftNew.join(", "));
      await judge(t, f, { veryfast: true });
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
  {
    name: "qa186-8k-lever",
    group: "qa186",
    named: true,
    async run(t) {
      try {
        t.check("the stored flag holds the faster setting off", (await fasterSetting(t, false)) === false);
        await eightK(t, "8k lever", 10);
        const f = await watchedExport(t, { label: "8k-lever", file: path.join(outDir(t), "qa186 8k lever.mp4"), width: 8192, height: 4096, seconds: 10 });
        await judge(t, f, { veryfast: false });
        await pressInDialog(t.d, "Close").catch(() => {});
      } finally {
        await fasterSetting(t, null).catch((e) => t.note(`the flag was not put back: ${e.message}`));
      }
    },
  },
  {
    name: "qa186-8k-layers",
    group: "qa186",
    named: true,
    needsMcp: true,
    async run(t) {
      await fasterSetting(t, null);
      const refs = await layersProject(t);
      const f = await watchedExport(t, { label: "8k-layers", file: path.join(outDir(t), "qa186 8k layers.mp4"), width: 8192, height: 4096, seconds: 8, waitForLight: true });
      await judge(t, f, { veryfast: "dialog", streamed: true });
      // A producer's inputs: the app's own copy of an imported file (library/media_<hash>.<ext>) or, for media linked in place, the file itself.
      const inputsOf = (cmd) => [...new Set([...String(cmd).matchAll(/\s-i\s+("[^"]+"|\S+)/g)].map((m) => path.basename(m[1].replace(/"/g, ""))))];
      const readers = f.memory.processes.filter((p) => p.role === "producer").map((p) => ({ pid: p.pid, inputs: inputsOf(p.cmd) }));
      const both = readers.filter((p) => p.inputs.length >= 2);
      t.check("a producer read both 8K clips (the two layers reached the producers)", both.length > 0, JSON.stringify({ refs, producers: readers }));
      if (f.end?.status === "Done") {
        const centre = regionColour(f.path, 4, { x: 0.48, y: 0.47, w: 0.04, h: 0.06 });
        t.check("the title is drawn on top of both layers in the file (its #FF00FF box at the centre at 4 s)", !!centre && centre[0] > 180 && centre[1] < 80 && centre[2] > 180, JSON.stringify(centre));
      }
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
  {
    name: "qa186-8k-portrait",
    group: "qa186",
    named: true,
    needsMcp: true,
    async run(t) {
      await fasterSetting(t, null);
      await portraitProject(t);
      const f = await watchedExport(t, { label: "8k-portrait", file: path.join(outDir(t), "qa186 8k portrait.mp4"), width: 4320, height: 7680, seconds: 8, waitForLight: true });
      await judge(t, f, { veryfast: "dialog" });
      if (f.end?.status === "Done") {
        const top = regionColour(f.path, 4, { x: 0.2, y: 0.05, w: 0.6, h: 0.25 });
        const middle = regionColour(f.path, 4, { x: 0.2, y: 0.42, w: 0.6, h: 0.16 });
        const bottom = regionColour(f.path, 4, { x: 0.2, y: 0.7, w: 0.6, h: 0.25 });
        const black = (c) => !!c && c.every((v) => v < 30);
        t.check("the file shows the 8K picture across the middle and black above and below it (fitted, not cropped or stretched)", black(top) && black(bottom) && !!middle && Math.max(...middle) > 60, JSON.stringify({ top, middle, bottom }));
      }
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
];

// The 8K exports first: the app's guess of how long an export takes, which picks x264's setting, then starts from no history (each run
// has a fresh profile), as a person's first 8K export does.
export const scenarios = [...eightKs, ...bytes];

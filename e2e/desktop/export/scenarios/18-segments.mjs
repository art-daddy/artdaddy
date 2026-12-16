// Long exports in segments (art-daddy/backlog#474, phase 3: art-daddy/artdaddy#170, #171 and #172; the server's `segments` switch) in the
// REAL app, as a person makes them: a long project that the AMD graphics chip encodes is drawn in segments (each of the streamed engine's
// parts encoded by the chip into a file of its own, two at once), and the segments are joined by copying. Judged on what a person sees (one
// bar, one time left, the words on the card) and on what they get (the delivered file: its frames, their times, its length and its sound),
// never on a command's text alone. The commands the app runs are read from the live processes, as evidence of which path ran.
//
//   - p3-segmented: the long project (52 cuts of 3 s at 1920x1080 and 30 fps, music under, a title and a crossfade across the first join, a
//     colour grade across the second), on Automatic with the switch on: drawn in segments; the file plays whole.
//   - p3-switch-off: the stand-in server switches `segments` off: the same project is today's streamed export, in one piece. Its file is
//     compared with p3-segmented's here (frames, times, length) and in depth by segmentsCompare.mjs (pictures, sound).
//   - p3-cancel: Cancel while two segments run, Cancel in the join; then the export again gives p3-segmented's file.
//   - p3-reload: the page reloads while the segments run (a crash of the page's renderer does this): the export goes on, its bar from where
//     it stood.
//   - p3-slow-first: the first segment held still (as a very slow one stands) while the later ones run and end, then the page reloads: the
//     page that takes the export over counts every segment the app process says is done (#171's S3), its bar neither drops nor jumps.
//   - p3-x264: the Graphics chip switched Off in the dialog: the processor's export, never in segments.
//   - p3-full-quality: the server's two switches for the new export choices off (`quick_export` and `quick_route`): the 0.28.0 Export dialog
//     and its Mode row come back, and its Full quality is the processor's export, never in segments. (With `quick_route` on, the dialog is the
//     new settings view, which never draws the Mode row: there `quick_export` off only hides the Graphics chip row.)
//   - p3-quit: File > Exit while the segments run: the app asks, stops the export and closes; the next start leaves nothing behind.
//   - p3-export-early: Export pressed as the dialog opens, before its look at the graphics chip has answered (after a start of the app, and
//     while the chip's test runs again after an update): known, it runs as Full quality on the processor, never in segments
//     (art-daddy/backlog#750, beside its checks).
//   - p3-memory: the PC squeezed under the app's memory floor while the first segment runs (the running segments held still until the
//     squeeze ends, so the stop comes before a quarter of the pictures is made): one automatic restart, on today's command.
//   - p3-crash: the app's process ends while the segments are joined: the next start settles the export, and a file it delivers plays.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs p3-segmented,p3-switch-off,p3-cancel,p3-reload
//   node --experimental-websocket e2e/desktop/export/run.mjs p3        (every scenario of the group)
//
// The bar of an export drawn in segments is held to what ran (`truthBand`): at every look it counts each segment that had ended and no
// picture of a segment that had not started.
//
// The switch: the stand-in (backend.mjs) serves the export switches' answer. ARTDADDY_QA_EXPORT_FLAGS names the server's own answer (a JSON
// file the server's code wrote); without it the answer is the app's compiled defaults, said so in the report. The app asks the server for its
// switches only with a session, and the lane's app has none (its sign-in is bypassed), so a scenario asks through the app's own
// refreshExportFlags with the session check answered yes: the request, the answer and what the app keeps are the app's.
//
// Heavy (exports of a long 1080p project; p3-memory squeezes the PC's memory): only inside the lab's real-app slot, on a PC whose graphics
// chip is AMD (the only maker drawn in segments). Every file goes to the scenario's own folder; the project is a `sweep_` one, removed at the end.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { IDENTIFIER, journalDir } from "../app.mjs";
import { standIn } from "../backend.mjs";
import { cardState, dialogState, nativeDialog, openExportDialog, openMenu, pressInDialog, startExport } from "../journey.mjs";
import { busyClip, decodesCleanly, endCardSeconds, ffmpeg, ffprobe, partialsIn, probe, sha256 } from "../media.mjs";
import { foreignEncoders, HARD_FLOOR, pcFloor, squeeze } from "../memorySqueeze.mjs";
import { outDir } from "./01-dialog.mjs";
import { addClips, chipKnown, clipsOn, fixtures, importLinked, mcp, savedClips } from "./14-streamed-read.mjs";
import { calibrations } from "./15-memory-retry.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MiB = 2 ** 20;
const GiB = 2 ** 30;
const mib = (b) => (typeof b === "number" && Number.isFinite(b) ? Math.round((b / MiB) * 10) / 10 : null);

/** The project: CUTS cuts of CUT frames at 30 frames a second, 4,680 frames (156 s). The streamed engine draws it in four parts of 1,170
 *  frames (a span over 60 s is halved until no part is: 4,680 -> 2 x 2,340 -> 4 x 1,170), so its segments join at frames 1170, 2340 and 3510,
 *  each on a cut. That is where the project puts what a join could break; the joins a run checks are read from the app's own plan of that
 *  export (its job's `segments`), and a plan that cuts elsewhere is reported, not assumed. */
const FPS = 30;
const CUT = 90;
const CUTS = 52;
const FRAMES = CUT * CUTS;
const JOINS = [1170, 2340, 3510];
const SIZE = { width: 1920, height: 1080 };
const LABEL = "p3 long";

/** What the scenarios of one run share: the project and the files the segmented and the one-piece exports made. */
const shared = { project: null, ref: null, onePiece: null };

function keep(t, name, value) {
  const file = path.join(t.dir, "p3.json");
  let all = {};
  try {
    all = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* first */
  }
  all[name] = value;
  writeFileSync(file, JSON.stringify(all, null, 2));
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The switch, as the server says it.

/** The server's answer the stand-in starts from: ARTDADDY_QA_EXPORT_FLAGS's file, else the app's own compiled defaults (read from its module). */
async function baseAnswer(t) {
  if (process.env.ARTDADDY_QA_EXPORT_FLAGS)
    return { source: `the server's answer in ${path.basename(process.env.ARTDADDY_QA_EXPORT_FLAGS)}`, answer: JSON.parse(readFileSync(process.env.ARTDADDY_QA_EXPORT_FLAGS, "utf8").replace(/^\uFEFF/, "")) };
  const flags = await t.d.eval(`import('/src/api/exportFlags.ts').then((m) => ({ ...m.COMPILED_FLAG_DEFAULTS }))`);
  return { source: "the app's compiled defaults (no server answer was given: ARTDADDY_QA_EXPORT_FLAGS unset)", answer: { v: 1, flags } };
}

/** Have the stand-in say `off` for these switches (every other one as the base answer says), and the app hear it: the app's own
 *  refreshExportFlags, forced, with the session check answered yes (see the top). Resolves with what the app holds afterwards. */
async function hear(t, off = []) {
  const { source, answer } = await baseAnswer(t);
  const flags = { ...answer.flags };
  for (const name of off) flags[name] = false;
  standIn.exportFlags = { ...answer, flags };
  const servedBefore = standIn.served;
  const d = await t.app.alive();
  const held = await d.eval(`import('/src/api/exportFlags.ts').then(async (m) => {
      await m.refreshExportFlags({ force: true, signedIn: async () => true });
      return { segments: m.exportFlag('segments'), quick_export: m.exportFlag('quick_export'), quick_route: m.exportFlag('quick_route'),
        stored: (() => { try { return JSON.parse(localStorage.getItem('artdaddy.exportFlags.v1') ?? 'null'); } catch { return null; } })() };
    })`);
  const asked = standIn.served - servedBefore;
  const want = (name) => !off.includes(name) && flags[name] !== false;
  const ok = asked >= 1 && held.segments === want("segments") && held.quick_export === want("quick_export") && held.quick_route === want("quick_route") && held.stored?.segments === want("segments");
  t.check(`the app asked the stand-in and holds what it said (${off.length ? `${off.join(", ")} off` : "everything on"}): segments ${want("segments") ? "on" : "off"}`, ok, JSON.stringify({ asked, segments: held.segments, quick_export: held.quick_export, quick_route: held.quick_route, storedSegments: held.stored?.segments ?? null, source }));
  return { source, asked, held };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The project.

/** The long project, built through the app's MCP door (local tools only): CUTS cuts of 3 s from a busy 1920x1080 clip with its sound, music
 *  under the whole of it, a title and a crossfade across the first join, a plain cut at the second, and a colour grade on the two clips either
 *  side of the third. */
async function p3Project(t) {
  const p = await t.project(LABEL);
  const client = await mcp(t);
  const settings = await client.call("set_project_settings", { size: `${SIZE.width}x${SIZE.height}`, fps: FPS });
  if (settings?.ok === false) throw new Error(`set_project_settings: ${JSON.stringify(settings).slice(0, 300)}`);
  const fixturesDir = path.join(path.dirname(t.dir), "..", "fixtures");
  const vid = await importLinked(client, busyClip(fixturesDir, { seconds: 180, ...SIZE }));
  const music = await importLinked(client, fixtures(t).music());
  // Each cut from another place in the source, so no two neighbours are the same picture.
  await addClips(client, Array.from({ length: CUTS }, (_, k) => ({ media_ref: vid, timeline_in: k * CUT, source_span: [((k * 37) % 170) + 1, ((k * 37) % 170) + 1 + CUT / FPS], with_audio: true })));
  await addClips(client, [{ media_ref: music, timeline_in: 0, source_span: [0, FRAMES / FPS] }]);
  const titles = await client.call("add_text_clips", {
    entries: [{ timeline_in: JOINS[0] - 60, timeline_out: JOINS[0] + 60, content: "Across the join", style: { preset: "headline" } }],
  });
  t.check("the title across the first join was placed", titles?.ok !== false && !titles?.error, JSON.stringify(titles).slice(0, 300));
  await savedClips(p, CUTS + 2);
  const video = clipsOn(p)
    .filter((c) => c.trackKind === "video" || c.kind === "video")
    .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in));
  const atJoin = (frame) => video.find((c) => Number(c.timeline_in) === frame);
  const crossed = await client.call("set_transition", { clip_id: atJoin(JOINS[0])?.id, transition_in: { kind: "crossfade", duration: 16 } });
  t.check("a crossfade centred on the first join was set", crossed?.ok !== false && !crossed?.error && !!atJoin(JOINS[0]), JSON.stringify(crossed).slice(0, 300));
  const before = video.find((c) => Number(c.timeline_out) === JOINS[2]);
  const graded = await client.call("apply_color", { clip_ids: [before?.id, atJoin(JOINS[2])?.id].filter(Boolean), saturation: 1.25, contrast: 1.1, temperature: 5000 });
  t.check("a colour grade on the clips either side of the third join was set", graded?.ok !== false && !graded?.error && !!before && !!atJoin(JOINS[2]), JSON.stringify(graded).slice(0, 300));
  const shown = await (await t.app.alive()).eval(`(() => { const tl = window.__artdaddyTest.editor.getState().timeline;
    const frames = Math.max(0, ...(tl?.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => Number(c.timeline_out) || 0)));
    return { ...(tl?.canvas ?? {}), frames }; })()`);
  t.check(`the project is a ${SIZE.width}x${SIZE.height} canvas at ${FPS} of ${FRAMES} frames in ${CUTS} cuts`, shown.width === SIZE.width && shown.height === SIZE.height && Number(shown.fps) === FPS && shown.frames === FRAMES && video.length === CUTS, JSON.stringify({ ...shown, cuts: video.length }));
  return p;
}

/** The project, made once per run: a later scenario run alone makes it too. Each scenario starts from the editor with it open. */
async function project(t) {
  if (!shared.project) shared.project = await p3Project(t);
  const open = await t.d.eval(`decodeURIComponent(location.pathname.slice(3))`).catch(() => null);
  if (open !== shared.project.id) {
    await t.d.key("Escape");
    await t.d.clickText(`sweep_qa-export ${LABEL}`, { sel: "button", ms: 30_000 });
    await t.d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
    await sleep(1500);
  }
  return shared.project;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// What runs: the app's ffmpeg processes, each with its part in the export.

/** A command line's part in an export, as the app process runs it (each step writes its file through the app's own capture, `pipe:1`, and
 *  names its graph after its file): a segment (its graph is `segK_graph`), the sound (`audio_graph`), the join (it copies the segments'
 *  video from the list), today's final (it reads the parts' list and encodes), today's producer (`partK_graph`, ffv1), or other (the chip
 *  test, a poster, a loudness read). */
export function partOf(cmd) {
  const c = String(cmd ?? "").trim();
  if (/segments\.ffconcat/.test(c)) return /-c:v\s+"?copy\b/.test(c) ? { role: "join" } : { role: "final" };
  const seg = /\bseg(\d+)_graph\.ffgraph/.exec(c);
  if (seg) return { role: "segment", index: Number(seg[1]) };
  const part = /\bpart(\d+)_graph\.ffgraph/.exec(c);
  if (part || /-c:v\s+"?ffv1/.test(c)) return { role: "producer", index: part ? Number(part[1]) : null };
  if (/\baudio_graph\.ffgraph/.test(c)) return { role: "sound" };
  return { role: "other" };
}

/** The video encoder a command line names last (the chip's or the processor's). */
function encoderIn(cmd) {
  const all = [...String(cmd ?? "").matchAll(/-c:v\s+"?([\w]+)/g)].map((m) => m[1]);
  return all.at(-1) ?? null;
}

/** The export scratch folders of this identity now (the app process's arena: one `render-<export>-<request>` folder per render). */
function scratchFolders() {
  const arena = path.join(process.env.LOCALAPPDATA ?? "", IDENTIFIER, "work", "exports");
  if (!process.env.LOCALAPPDATA || !existsSync(arena)) return [];
  return readdirSync(arena)
    .filter((n) => /^render-/.test(n))
    .map((n) => path.join(arena, n));
}

/** The app's ffmpeg processes now (children of the app's process), each with its part. One look, made synchronously: only where nothing
 *  else has to run meanwhile (after an export, around a quit). While an export runs, {@link processFeed} is read instead. */
function appFfmpeg(appPid) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "Name='artdaddy-ffmpeg.exe' AND ParentProcessId=${Number(appPid)}" | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ws = [int64]$_.WorkingSetSize; cmd = $_.CommandLine } } | ConvertTo-Json -Compress`],
    { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  let list = [];
  try {
    const parsed = JSON.parse(r.stdout || "[]");
    list = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    list = [];
  }
  return list.filter(Boolean).map((p) => ({ ...p, ...partOf(p.cmd) }));
}

/** Every artdaddy-ffmpeg on this PC every `everyMs`, from one long-lived PowerShell, so that watching an export never blocks this process:
 *  the page the app shows is served from it (app.mjs `startPage`), and a look made with spawnSync held both the lane's own looks and the
 *  page for seconds on a busy PC. `latest` is the newest look: when it was taken and each process with its parent and command line. */
function processFeed(everyMs = 600) {
  const script = `while ($true) { $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $p = @(Get-CimInstance Win32_Process -Filter "Name='artdaddy-ffmpeg.exe'" | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; parent = [int]$_.ParentProcessId; ws = [int64]$_.WorkingSetSize; cmd = $_.CommandLine } }); '#' + $t + ' ' + (ConvertTo-Json -Compress -Depth 3 -InputObject $p); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${everyMs} }`;
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  let latest = { t: 0, list: [] };
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("#")) continue;
      const space = line.indexOf(" ");
      try {
        const parsed = JSON.parse(line.slice(space + 1) || "[]");
        latest = { t: Number(line.slice(1, space)), list: (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean) };
      } catch {
        /* a look cut short: the next one comes */
      }
    }
  });
  return {
    get latest() {
      return latest;
    },
    /** The app's own ffmpeg processes in the newest look, each with its part. */
    of(appPid) {
      return latest.list.filter((p) => Number(p.parent) === Number(appPid)).map((p) => ({ ...p, ...partOf(p.cmd) }));
    },
    stop() {
      child.kill();
    },
  };
}

/** Every artdaddy-ffmpeg on this PC, whoever started it (a leftover of a stopped export outlives its parent's link). */
function anyAppFfmpeg() {
  const r = spawnSync("powershell", ["-NoProfile", "-Command", "Get-Process artdaddy-ffmpeg -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }"], { encoding: "utf8", windowsHide: true });
  return (r.stdout || "").split(/\r?\n/).filter(Boolean).map(Number);
}

/** Which of these process ids still run. */
function stillRunning(pids) {
  const now = new Set(anyAppFfmpeg());
  return pids.filter((pid) => now.has(pid));
}

/** Hold one of the app's ffmpeg processes still (`still`: Windows' own NtSuspendProcess) or let it go on (NtResumeProcess): a step held
 *  still is a very slow step, to the app and to its page alike. Never blocks this process (the page is served from it). Resolves with
 *  what the call printed: "0" is done. */
function holdProcess(pid, still) {
  const fn = still ? "NtSuspendProcess" : "NtResumeProcess";
  const script = `Add-Type -Namespace QaSegments -Name Nt -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${fn}(System.IntPtr process);'; $p = [System.Diagnostics.Process]::GetProcessById(${Number(pid)}); [QaSegments.Nt]::${fn}($p.Handle)`;
  return new Promise((resolve) => {
    const child = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => resolve({ code, said: out.trim(), error: err.trim().slice(0, 300) || null }));
  });
}

/** The joins of a segmented export as the app planned it: where each of its job's segments ends, but the last (the job's step durations,
 *  read by the steps' roles; the last segment's duration includes the end card). */
function planJoins(run) {
  const job = run.jobs.find((j) => Array.isArray(j.stepRoles) && j.stepRoles.includes("segment") && Array.isArray(j.stepDurations));
  if (!job) return null;
  const segments = job.stepRoles.map((role, i) => (role === "segment" ? Number(job.stepDurations[i]) : null)).filter((d) => d !== null);
  const joins = [];
  let at = 0;
  for (const d of segments.slice(0, -1)) joins.push(Math.round((at += d) * FPS));
  return joins;
}

/** The app process's export jobs as the page can list them: what was planned (the steps' roles, the segments switch's trace), how far it is,
 *  and how its encoder was chosen (the export's own record: the encoder, why, and how many chip lookups it was told of). */
function exportJobs(d) {
  return d
    .eval(
      `window.__TAURI_INTERNALS__.invoke('jobs_list').then((v) => v.filter((j) => j.lane === 'export').map((j) => ({ id: j.id, state: j.state, code: j.code ?? null,
        killed: j.killed ?? null, step: j.step ?? null, stepsDone: j.meta?._native_steps_done ?? null, renderParallel: j.meta?.renderParallel ?? null,
        stepRoles: j.meta?.plan?.stepRoles ?? null, stepDurations: j.meta?.plan?.stepDurations ?? null, backend: j.meta?.plan?.selection?.backend ?? null,
        transport: j.meta?.plan?.transport ?? j.meta?.renderTransport ?? null, engine: j.meta?.telemetry?.calibration?.engine ?? null,
        encoder: j.meta?.telemetry?.calibration?.encoder ?? null,
        choice: j.meta?.telemetry?.choice ? { encoder: j.meta.telemetry.choice.encoder ?? null, reason: j.meta.telemetry.choice.reason ?? null, chip: j.meta.telemetry.choice.chip ?? null,
          lookups: Array.isArray(j.meta.telemetry.choice.tests) ? j.meta.telemetry.choice.tests.map((x) => x.result) : null } : null,
        tail: String(j.stderr_tail ?? '').slice(-1500) })), (e) => 'threw: ' + String(e))`,
    )
    .catch((e) => `threw: ${e.message}`);
}

/** The page's own rows of the export list for one file name. */
function exportRows(d, filename) {
  return d
    .eval(
      `import('/src/timeline/exportQueue.ts').then((m) => m.listExportRecords().filter((r) => r.filename === ${JSON.stringify(filename)}).map((r) => ({
        job_id: r.job_id, state: r.state, attempt: r.attempt ?? 1, segmented: r.segmented ?? null, restarted: r.restarted ?? null, restartReason: r.restartReason ?? null,
        encoder: r.encoder ?? null, canRetry: !!r.canRetry, note: r.note ?? null, error: r.error ? String(r.error).slice(-700) : null })), (e) => 'threw: ' + String(e))`,
    )
    .catch((e) => `threw: ${e.message}`);
}

/** What this identity's native export journal holds: each intent's state and destination. */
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

/** The question the app asks before an export (its own window), if one is open. */
function questionOpen(d) {
  return d.eval(`(() => { const q = document.querySelector('[data-export-question] [role=dialog]'); if (!q) return null;
    return { title: q.getAttribute('aria-label'), text: q.innerText.replace(/\\s+/g, ' ').slice(0, 500), buttons: [...q.querySelectorAll('button')].map((b) => b.innerText.trim()) }; })()`);
}

/** Answer a question as the lane does (art-daddy/backlog#501): Continue, never Start anyway; Cancel when the same question comes back. */
async function answer(t, q, asked) {
  const again = asked.filter((a) => a.title === q.title).length >= 1;
  const label = again ? "Cancel" : q.buttons.includes("Continue anyway") ? "Continue anyway" : q.buttons.includes("Continue") ? "Continue" : "Cancel";
  await t.d.clickText(label, { sel: "[data-export-question] button" });
  t.note(`the app asked "${q.title}" (${q.text.slice(0, 200)}); pressed ${label}`);
  return label;
}

/** The time-left words in seconds (the top of a range), or null for words that are not a figure. */
export function leftSeconds(pace) {
  const t = String(pace ?? "");
  if (/under a minute left/i.test(t)) return 60;
  let total = 0;
  let any = false;
  for (const [, n, unit] of t.matchAll(/(\d+)\s*(h|min|s)\b/g)) {
    any = true;
    total += Number(n) * (unit === "h" ? 3600 : unit === "min" ? 60 : 1);
  }
  return any && /left/.test(t) ? total : null;
}

/** One export of the open project to `file` through the Export dialog, watched to its end: every ffmpeg the app ran (its part, when it was
 *  seen first and last, its encoder), how many segments ran at once, the dialog (bar, words, time left) and the card every second, the app's
 *  questions, the native job and the export rows. `act(state)` is called every look with what runs; it may act (press Cancel, quit, reload,
 *  squeeze) and returns a note when it did. `setup(d)` runs in the open dialog before Export is pressed. The export ends on the dialog's
 *  Done, Failed or Cancelled, or on `endsWhen(state)` (the app closing). */
async function watched(t, file, { label, overwrite = existsSync(file), act = null, setup = null, endsWhen = null, endMs = 40 * 60_000, early = false } = {}) {
  await openExportDialog(t.d);
  // The dialog looks at the graphics chip as it opens (ChipRow: what is remembered of the chip's test, the test itself when this PC has none
  // for the size yet, then its status), and until that look has answered its Export sends Full quality, the processor (ExportSettingsView
  // `start`: `look.offered`). A person reads the dialog first; the lane waits for the look to settle: the chip row (drawn behind the closed
  // Advanced settings) is there and no longer says "Checking this PC's graphics chip…" (15 Dec: the row is drawn at once, saying Checking,
  // while a first test runs for 2.6 s, and an Export pressed then ran on the processor). At most 60 s; how long it took is kept. `early`:
  // Export is pressed as the dialog opens (p3-export-early), and the look is timed beside it.
  const opened = performance.now();
  const look = t.d
    .waitFor(
      `(() => { const row = document.querySelector('[aria-label="export video"] [data-testid=chip-row]'); if (!row) return false;
        return !/^Checking/.test((row.querySelector('[data-testid=chip-row-note]')?.textContent ?? '').trim()); })()`,
      60_000,
    )
    .then(() => Math.round(performance.now() - opened), () => null);
  let dialogReadyMs = early ? null : await look;
  if (!early) await sleep(1500);
  if (setup) await setup(t.d);
  const estimate = await t.d.eval(`document.querySelector('[aria-label="export estimate"]')?.innerText?.trim() ?? null`).catch(() => null);
  const dialogBefore = await dialogState(t.d);
  const { savedAt } = await startExport(t.d, t.pid, file, { overwrite });
  const savedWall = Date.now();
  const at = () => Math.round((performance.now() - savedAt) / 100) / 10;
  const feed = processFeed(500);
  const procs = new Map();
  const scratches = new Set();
  const series = [];
  const cards = [];
  const questions = [];
  const actions = [];
  const jobs = new Map();
  let maxSegmentsAtOnce = 0;
  let maxStepsAtOnce = 0;
  let polling = true;
  let state = { at: 0, running: [], bar: null, status: null, pace: null };
  // What runs, recorded from the feed every 300 ms; nothing in it waits on the page, so an act that takes long (a reload, a quit) does not
  // leave a step unseen.
  const recorder = (async () => {
    let lookedAt = 0;
    while (polling) {
      const look = feed.latest;
      if (look.t !== lookedAt) {
        lookedAt = look.t;
        const running = look.list.filter((p) => Number(p.parent) === Number(t.pid)).map((p) => ({ ...p, ...partOf(p.cmd) }));
        for (const dir of scratchFolders()) scratches.add(dir);
        for (const p of running) {
          let seen = procs.get(p.pid);
          if (!seen) {
            seen = { pid: p.pid, role: p.role, index: p.index ?? null, encoder: encoderIn(p.cmd), firstAt: at(), cmd: String(p.cmd) };
            procs.set(p.pid, seen);
          }
          seen.lastAt = at();
          seen.peakWsMiB = Math.max(seen.peakWsMiB ?? 0, mib(Number(p.ws)) ?? 0);
        }
        maxSegmentsAtOnce = Math.max(maxSegmentsAtOnce, running.filter((p) => p.role === "segment").length);
        maxStepsAtOnce = Math.max(maxStepsAtOnce, running.filter((p) => ["segment", "sound"].includes(p.role)).length);
        state = { ...state, at: at(), running };
      }
      await sleep(300);
    }
  })();
  // The scenario's act, and the app process's view of the job, every 400 ms.
  const watcher = (async () => {
    while (polling) {
      try {
        if (act) {
          const did = await act(state);
          if (did) {
            actions.push({ at: at(), did });
            t.note(`${label}: at ${at()} s: ${did}`);
          }
        }
        if (t.app.running()) {
          const list = await exportJobs(await t.app.alive());
          if (Array.isArray(list)) for (const j of list) jobs.set(j.id, { ...(jobs.get(j.id) ?? {}), ...j, lastSeenAt: at() });
        }
      } catch (e) {
        actions.push({ at: at(), slipped: String(e?.message ?? e).slice(0, 200) });
      }
      await sleep(400);
    }
  })();
  let end = null;
  const give = Date.now() + endMs;
  try {
    for (;;) {
      if (endsWhen && (await endsWhen(state))) {
        end = { status: "ended by the scenario", open: false };
        break;
      }
      if (!t.app.running()) {
        end = { status: "the app closed", open: false };
        break;
      }
      let s = { open: false };
      try {
        const d = await t.app.alive();
        s = await dialogState(d);
        const q = await questionOpen(d).catch(() => null);
        if (q) questions.push({ at: at(), title: q.title, pressed: await answer(t, q, questions) });
        const c = await cardState(d).catch(() => null);
        if (c) cards.push({ s: at(), text: c.text.slice(0, 400), status: c.status, cancel: c.cancel, tryAgain: c.tryAgain });
      } catch (e) {
        s = { open: false, error: String(e?.message ?? e) };
      }
      const restarted = s.open
        ? await t.d.eval(`document.querySelector('[aria-label="export video"] [data-testid=export-dialog-restarted]')?.innerText?.trim() ?? null`).catch(() => null)
        : null;
      series.push({ s: at(), open: !!s.open, bar: s.bar ?? null, status: s.status ?? null, pace: s.pace ?? null, bars: s.open ? await t.d.eval(`document.querySelectorAll('[aria-label="export video"] [role=progressbar]').length`).catch(() => null) : null, restarted });
      state = { ...state, bar: s.bar ?? null, status: s.status ?? null, pace: s.pace ?? null };
      if (s.open && ["Done", "Failed", "Cancelled"].includes(s.status)) {
        // A failure the app is about to start again must not count as the end: look twice more.
        if (s.status === "Failed") {
          await sleep(3000);
          const again = await dialogState(t.d).catch(() => s);
          if (again.status !== "Failed") continue;
        }
        end = s;
        break;
      }
      if (Date.now() > give) throw new Error(`${label}: the export did not end within ${endMs} ms (last: ${JSON.stringify(s).slice(0, 300)})`);
      await sleep(700);
    }
  } finally {
    // A last look for a step that starts after the end (nothing may start after a Cancel, a failure or the end).
    await sleep(end?.status === "Done" ? 2000 : 8000);
    polling = false;
    await watcher;
    await recorder;
    if (!end) feed.stop();
  }
  const endedAt = series.find((x) => x.status === end.status)?.s ?? at();
  // Gone: every ffmpeg this export ran has ended, and no other child of the app runs (a child of an app that died keeps its parent's id, so the
  // ids seen are followed too). Read from the feed's looks taken after this wait began.
  let gone = null;
  const waitFrom = Date.now();
  for (const t0 = performance.now(); performance.now() - t0 < 30_000; await sleep(300)) {
    const look = feed.latest;
    if (look.t <= waitFrom) continue;
    if (!look.list.some((p) => procs.has(Number(p.pid)) || (t.app.running() && Number(p.parent) === Number(t.pid)))) {
      gone = Math.round(performance.now() - t0);
      break;
    }
  }
  feed.stop();
  if (early) dialogReadyMs = await look;
  const list = [...procs.values()];
  const rows = t.app.running() ? await exportRows(await t.app.alive(), path.basename(file)) : "the app is closed";
  const out = {
    label,
    file,
    status: end.status,
    saved: end.saved ?? null,
    error: end.error ?? null,
    details: String(end.details ?? "").slice(-2000),
    dialogAfter: String(end.all ?? "").slice(0, 900),
    saveToEndMs: Math.round(endedAt * 1000),
    savedWall,
    dialogReadyMs,
    estimateBefore: estimate,
    dialogBefore: String(dialogBefore.all ?? "").slice(0, 900),
    procs: list.map((p) => ({ ...p, cmd: p.cmd.length > 1400 ? `${p.cmd.slice(0, 900)} … ${p.cmd.slice(-400)}` : p.cmd })),
    scratches: [...scratches].map((dir) => ({ dir, gone: !existsSync(dir) })),
    roles: [...new Set(list.map((p) => p.role))],
    segmentsRun: [...new Set(list.filter((p) => p.role === "segment").map((p) => p.index))].sort((a, b) => a - b),
    maxSegmentsAtOnce,
    maxStepsAtOnce,
    series,
    cards,
    questions,
    actions,
    jobs: [...jobs.values()],
    rows,
    encodersGoneMs: gone,
    partials: partialsIn(path.dirname(file)),
    journal: journalStates(),
  };
  t.note(`${label}: ${end.status} in ${endedAt} s; roles ${JSON.stringify(out.roles)}; segments ${JSON.stringify(out.segmentsRun)}, at most ${maxSegmentsAtOnce} at once; estimate before: ${estimate ?? "none"}; the dialog's chip look settled ${dialogReadyMs === null ? "not within 60 s" : `${dialogReadyMs} ms after it opened`}; the encoder chosen ${JSON.stringify([...jobs.values()].map((j) => j.choice ?? null))}`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// What a person sees and gets.

/** Where the bar of an export drawn in segments may stand at each look, read from what ran (#171: "the segments carry 90% of it, each by
 *  its frames against the frames of all segments"; the join the last tenth): at least the share of every segment that ended 2 s before the
 *  look (the process list is read every half second, and a segment's last block reaches the page as it ends), at most the share of every
 *  segment started by then (to 100 once the join has started), each within a point. A bar under its band forgot a segment that ended (a
 *  drop); over it, it counted pictures not yet made (a jump). Each segment's frames are its planned length (the job's step durations); null
 *  without a plan in segments. */
export function truthBand(run) {
  const plan = run.jobs.find((j) => Array.isArray(j.stepRoles) && j.stepRoles.includes("segment") && Array.isArray(j.stepDurations));
  if (!plan) return null;
  const lengths = plan.stepRoles.map((role, i) => (role === "segment" ? Number(plan.stepDurations[i]) : null)).filter((d) => d !== null);
  const all = lengths.reduce((a, b) => a + b, 0);
  const segments = run.procs.filter((p) => p.role === "segment");
  const join = run.procs.find((p) => p.role === "join");
  const share = (list) => (90 * list.reduce((sum, p) => sum + (lengths[p.index] ?? 0), 0)) / all;
  const looks = run.series.filter((s) => s.open && typeof s.bar === "number");
  const outside = [];
  for (const s of looks) {
    const lo = share(segments.filter((p) => (p.lastAt ?? Infinity) <= s.s - 2)) - 1;
    const hi = join && join.firstAt <= s.s + 0.6 ? 100 : share(segments.filter((p) => p.firstAt <= s.s + 0.6)) + 1;
    if (s.bar < lo || s.bar > hi) outside.push({ s: s.s, bar: s.bar, lo: Math.round(lo * 10) / 10, hi: Math.round(hi * 10) / 10 });
  }
  return { looks: looks.length, outside };
}

/** The progress a person saw: one bar, never back, figures in between; and, for an export drawn in segments (`segmented`), the promises of
 *  one run (no words about parts) and of a time left that was roughly true, and "finishing" through the join. Today's streamed export says
 *  "part N of M" and no time left before its final encode (exportTimeLeft.ts): for it those are notes, not checks. An export with a step
 *  the scenario `held` still has no true time left to be held to (no estimate can know of the hold): its figures are notes. */
export function judgeProgress(t, how, run, { segmented = true, held = false } = {}) {
  const shown = run.series.filter((s) => s.open && typeof s.bar === "number");
  const bars = shown.map((s) => s.bar);
  const back = bars.findIndex((b, i) => i > 0 && b < bars[i - 1] - 1e-9);
  t.check(`${how}: one bar in the dialog the whole time`, run.series.filter((s) => s.open).every((s) => s.bars === null || s.bars <= 1), JSON.stringify([...new Set(run.series.map((s) => s.bars))]));
  t.check(`${how}: the bar never goes back`, back === -1, back === -1 ? `${bars.length} looks` : `${bars[back - 1]} then ${bars[back]} at ${shown[back].s} s`);
  const middle = [...new Set(bars.filter((b) => b > 0 && b < 100).map((b) => Math.round(b)))];
  t.check(`${how}: it moves through figures in between (not 0 then 100)`, middle.length >= 5, middle.join(","));
  const band = segmented ? truthBand(run) : null;
  if (segmented)
    t.check(
      `${how}: the bar says what was made at every look: each segment ended 2 s before counted in full, no picture of a segment not yet started (the pictures 90% by their frames, the join the last 10%)`,
      !!band && band.outside.length === 0,
      band ? (band.outside.length ? band.outside.slice(0, 5).map((x) => `${x.s} s: ${x.bar}% outside ${x.lo} to ${x.hi}`).join("; ") : `${band.looks} looks, each within its band`) : "no plan with segments to read the band from",
    );
  const words = [...new Set(run.series.map((s) => `${s.status ?? ""} | ${s.pace ?? ""}`))];
  const partWords = words.filter((w) => /\b(part|segment|step)s?\b|\b\d+\s*of\s*\d+\b/i.test(w));
  if (segmented) t.check(`${how}: no words about parts, segments or steps (one export, one run)`, partWords.length === 0, partWords.join(" ; "));
  else t.note(`${how}: today's streamed export names its parts: ${partWords.slice(0, 4).join(" ; ")}`);
  const name = path.basename(run.file);
  const rowsPerLook = run.cards.map((c) => c.text.split(name).length - 1);
  t.check(`${how}: the card above the chat shows it once (one row, not one per segment)`, rowsPerLook.every((n) => n <= 1) && rowsPerLook.some((n) => n === 1), JSON.stringify([...new Set(rowsPerLook)]));
  const total = run.saveToEndMs / 1000;
  const lefts = shown.map((s) => ({ s: s.s, left: leftSeconds(s.pace), bar: s.bar })).filter((x) => x.left !== null);
  const firstLeft = lefts[0] ?? null;
  if (segmented) t.check(`${how}: a time left is shown while it runs`, !!firstLeft, words.slice(0, 12).join(" ; "));
  else t.note(`${how}: the first time left today's streamed export showed: ${firstLeft ? `${firstLeft.left} s at ${firstLeft.s} s of ${total} s` : "none (it says none before its final encode)"}`);
  if (firstLeft && segmented && held) t.note(`${how}: the times left it said, with a step held still: ${lefts.map((x) => `${x.s} s: ${x.left} s`).join("; ").slice(0, 600)}`);
  if (firstLeft && segmented && !held) {
    t.time(`p3.${how}.save-to-first-time-left`, firstLeft.s * 1000, { said: firstLeft.left });
    // Each figure against the time that was really left: the figure is the top of its range, so it may be late by up to a minute.
    const off = lefts.filter((x) => x.bar >= 10).map((x) => ({ ...x, truth: Math.round(total - x.s) })).filter((x) => x.left > Math.max(2 * x.truth, x.truth + 90) || x.left < Math.min(x.truth / 2, x.truth - 90));
    t.check(`${how}: every time left from 10% on is within half to twice the time really left (or a minute and a half)`, off.length === 0, off.slice(0, 5).map((x) => `${x.s} s: said ${x.left} s, ${x.truth} s left`).join("; "));
    const longer = lefts.filter((x, i) => i > 0 && x.bar >= 10 && x.left > lefts[i - 1].left * 2 + 30);
    t.check(`${how}: the time left never more than doubles (and 30 s) from one look to the next once it has started`, longer.length === 0, longer.slice(0, 5).map((x) => `${x.s} s: ${x.left} s`).join("; "));
  }
  const saidLonger = words.filter((w) => /longer/i.test(w));
  if (saidLonger.length) t.note(`${how}: it said "longer" at some point: ${saidLonger.join(" ; ")}`);
  // The join is the last tenth of the bar: from the last picture through the join the dialog says it is finishing.
  const join = run.procs.find((p) => p.role === "join");
  if (join) {
    const during = run.series.filter((s) => s.open && s.s > join.firstAt + 1 && s.s < (join.lastAt ?? join.firstAt) - 0.5);
    const notFinishing = during.filter((s) => !/finishing/i.test(`${s.status ?? ""} ${s.pace ?? ""}`));
    t.check(`${how}: while the segments are joined the dialog says it is finishing`, during.length === 0 || notFinishing.length === 0, during.length === 0 ? "the join was shorter than a look" : notFinishing.slice(0, 4).map((s) => `${s.s} s: ${s.status} | ${s.pace}`).join("; "));
  }
  const lastFigure = [...shown].reverse().find((s) => /%/.test(s.status ?? ""));
  t.note(`${how}: what the dialog said, by stage: ${JSON.stringify(stages(run.series))}`);
  return { firstLeft, lastFigure };
}

/** The dialog's words each time they changed stage (figures dropped), for the notes. */
function stages(series) {
  const out = [];
  for (const s of series) {
    const stage = `${String(s.status ?? "").replace(/\s*·?\s*\d+%/, "")} | ${String(s.pace ?? "").replace(/[\d.]+×|\d+\s*(h|min|s)\b/g, "#")}`;
    if (out.at(-1)?.stage !== stage) out.push({ s: s.s, stage, status: s.status, pace: s.pace });
  }
  return out.map((x) => `${x.s} s: ${x.status ?? "-"}${x.pace ? ` (${x.pace})` : ""}`);
}

/** Every packet of one stream of a file: its presentation time and length in the stream's time base, and whether it is a key frame. */
function packets(file, stream) {
  const r = spawnSync(ffprobe(), ["-v", "error", "-select_streams", stream, "-show_entries", "stream=time_base:packet=pts,duration,flags", "-of", "json", file], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  const j = JSON.parse(r.stdout || "{}");
  const [num, den] = String(j.streams?.[0]?.time_base ?? "1/1").split("/").map(Number);
  return { num, den, list: (j.packets ?? []).map((p) => ({ pts: Number(p.pts), dur: Number(p.duration), key: String(p.flags ?? "").includes("K") })) };
}

/** Every packet of one stream as the file holds it, without decoding: its time, length, size and the MD5 of its bytes (ffmpeg's framemd5 of a
 *  stream copied). */
function packetHashes(file, stream) {
  const r = spawnSync(ffmpeg(), ["-v", "error", "-i", file, "-map", `0:${stream}`, "-c", "copy", "-f", "framemd5", "-"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return String(r.stdout ?? "")
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [, , pts, duration, size, md5] = l.split(",").map((x) => x.trim());
      return { pts: Number(pts), duration: Number(duration), size: Number(size), md5 };
    });
}

/** Is `file` the same export as `reference`, packet for packet: every video packet (time, length, bytes) the same, every sound packet's bytes the
 *  same with its time within one sample (two runs of the same job stamp a sound packet one sample apart now and then: the door test,
 *  src/timeline/segments.smoke.e2e.ts, holds the same rule), and as many of each. */
function samePackets(file, reference) {
  const va = packetHashes(file, "v:0");
  const vb = packetHashes(reference, "v:0");
  const aa = packetHashes(file, "a:0");
  const ab = packetHashes(reference, "a:0");
  const videoDiffer = va.filter((p, i) => !vb[i] || p.pts !== vb[i].pts || p.duration !== vb[i].duration || p.md5 !== vb[i].md5).length;
  const soundBytesDiffer = aa.filter((p, i) => !ab[i] || p.md5 !== ab[i].md5).length;
  const soundMoved = aa.filter((p, i) => ab[i] && p.pts !== ab[i].pts);
  const soundTooFar = soundMoved.filter((p, i) => Math.abs(p.pts - ab[aa.indexOf(p)].pts) > 1).length;
  return {
    same: va.length === vb.length && aa.length === ab.length && videoDiffer === 0 && soundBytesDiffer === 0 && soundTooFar === 0,
    detail: `video ${va.length} vs ${vb.length} packets, ${videoDiffer} differ; sound ${aa.length} vs ${ab.length} packets, ${soundBytesDiffer} of other bytes, ${soundMoved.length} stamped apart (${soundTooFar} by more than one sample)`,
  };
}

/** The common check of an export of the same project made again: the first segmented export's file, packet for packet. */
async function sameAsFirst(t, how, file, got) {
  if (!shared.ref) return t.note(`${how}: no first segmented export in this run to compare with`);
  const bytes = got.sha256 === shared.ref.judged.sha256;
  const packets = samePackets(file, shared.ref.file);
  t.check(`${how}: the same file as the first segmented export of this project, packet for packet (sound within one sample)`, packets.same, `${packets.detail}; ${bytes ? "byte for byte too" : "the bytes differ"}`);
}

/** The delivered file, judged as a person gets it: a 1920x1080 picture with sound, the project's length plus the end card, every frame
 *  decoding, every frame on its own 1/30 s, a key frame where each segment starts, the sound unbroken from start to end. */
async function judged(t, how, file, { joins = JOINS, keysAtJoins = true } = {}) {
  const info = probe(file);
  const card = endCardSeconds(SIZE.width, SIZE.height);
  const cardFrames = Math.round(card * FPS);
  t.check(`${how}: a ${SIZE.width}x${SIZE.height} H.264 picture at ${FPS} with AAC sound`, info.video?.width === SIZE.width && info.video?.height === SIZE.height && info.video?.codec === "h264" && Math.abs(info.video?.fps - FPS) < 0.01 && info.audio?.codec === "aac", JSON.stringify({ video: info.video, audio: info.audio }));
  t.check(`${how}: the length is the project's ${FRAMES / FPS} s plus the end card (${card.toFixed(3)} s)`, Math.abs(info.duration - (FRAMES / FPS + card)) <= 0.1, `${info.duration} s`);
  const decoded = decodesCleanly(file);
  t.check(`${how}: every frame decodes without an error`, decoded.ok, decoded.errors);
  const v = packets(file, "v:0");
  const ticks = v.den / (FPS * v.num);
  const times = v.list.map((p) => p.pts).sort((a, b) => a - b);
  const off = times.filter((pts, k) => Math.abs(pts - times[0] - k * ticks) > 1e-6);
  t.check(`${how}: ${FRAMES} frames and the end card's, each on its own 1/${FPS} s with none missing or doubled`, Math.abs(times.length - (FRAMES + cardFrames)) <= 1 && off.length === 0, `${times.length} frames (expected ${FRAMES} + about ${cardFrames}); ${off.length} off the grid; time base ${v.num}/${v.den}`);
  const keyAt = new Set(v.list.filter((p) => p.key).map((p) => Math.round((p.pts - times[0]) / ticks)));
  if (keysAtJoins) t.check(`${how}: a key frame where each segment starts (frames ${joins.join(", ")})`, joins.every((j) => keyAt.has(j)), `key frames near the joins: ${[...keyAt].filter((k) => joins.some((j) => Math.abs(k - j) < 120)).join(", ")}`);
  const a = packets(file, "a:0");
  const gaps = a.list.slice(1).map((p, i) => p.pts - (a.list[i].pts + a.list[i].dur)).filter((g) => g !== 0);
  const soundEnd = a.list.length ? (a.list.at(-1).pts + a.list.at(-1).dur) * (a.num / a.den) : 0;
  t.check(`${how}: the sound runs unbroken from start to end`, a.list.length > 0 && gaps.length === 0 && Math.abs(soundEnd - info.duration) <= 0.1, `${a.list.length} packets, ${gaps.length} gaps, ends at ${soundEnd.toFixed(3)} s of ${info.duration} s`);
  return { sha256: await sha256(file), bytes: info.size, duration: info.duration, frames: times.length, keyFrames: [...keyAt].sort((x, y) => x - y), video: info.video, audio: info.audio, soundPackets: a.list.length };
}

/** Nothing left behind once an export has ended: no ffmpeg of the app, no partial, no scratch, nothing open in the journal. */
function nothingLeft(t, how, run) {
  t.check(`${how}: no ffmpeg of the app is left within 30 s of the end`, run.encodersGoneMs !== null, `${run.encodersGoneMs} ms`);
  const left = run.scratches.filter((s) => existsSync(s.dir)).map((s) => s.dir);
  t.check(`${how}: its scratch folder is gone`, run.scratches.length > 0 && left.length === 0, left.join(", ") || `${run.scratches.length} folder(s) seen while it ran, none left`);
  t.check(`${how}: no partial is left beside the destination`, run.partials.length === 0, run.partials.join(", "));
  const open = run.journal.filter((j) => j.dest === path.basename(run.file) && !["published", "failed", "cancelled"].includes(j.state));
  t.check(`${how}: no export of this file is left open in the app's journal`, open.length === 0, JSON.stringify(open));
}

/** Was it drawn in segments, by what ran and by what the app planned? Exported so the lane's own checks can be shown failing on a run of
 *  today's path (a red run of the checks themselves, read from a run's p3.json). An export a page took over after a reload (`adopted`) has a
 *  bare record by design (a page that adopts an export has none of its settings, and offers no Try again: exportQueue.ts `offerExportRetry`,
 *  `adoptExports`): for it the record is a note. What ran is read from the PC's process list (`processFeed`), which the reload does not stop. */
export function drawnInSegments(t, how, run, { expect, adopted = false }) {
  const segmentedJob = run.jobs.some((j) => Array.isArray(j.stepRoles) && j.stepRoles.includes("segment"));
  const rowSays = Array.isArray(run.rows) && run.rows.some((r) => r.segmented === true);
  const ranSegments = run.segmentsRun.length > 0;
  if (expect) {
    const planned = run.jobs.find((j) => Array.isArray(j.stepRoles) && j.stepRoles.includes("segment"));
    t.check(`${how}: the app planned it in segments (the job's steps: the sound, ${JOINS.length + 1} segments, the join; two at once)`, segmentedJob && (rowSays || adopted) && JSON.stringify(planned?.stepRoles) === JSON.stringify(["audio", ...JOINS.map(() => "segment"), "segment", "join"]) && planned?.renderParallel?.width === 2, JSON.stringify(run.jobs.map((j) => ({ stepRoles: j.stepRoles, stepDurations: j.stepDurations, renderParallel: j.renderParallel, record: Array.isArray(run.rows) ? run.rows.map((r) => r.segmented) : run.rows }))).slice(0, 700));
    if (adopted) t.note(`${how}: the page took the export over, and its record says segmented: ${JSON.stringify(Array.isArray(run.rows) ? run.rows.map((r) => r.segmented) : run.rows)}`);
    const joins = planJoins(run);
    t.check(`${how}: its segments are the streamed engine's parts, joined at frames ${JOINS.join(", ")} (where the project puts its crossfade and its grade)`, JSON.stringify(joins) === JSON.stringify(JOINS), JSON.stringify(joins));
    const expected = JSON.stringify(JOINS.map((_, i) => i).concat(JOINS.length));
    // Each segment once: a segment started twice (after a reload, a cancel, a restart) would be work done again, or a file written twice.
    const runsOf = {};
    for (const p of run.procs.filter((x) => x.role === "segment")) runsOf[p.index] = (runsOf[p.index] ?? 0) + 1;
    const runsPerSegment = Object.values(runsOf);
    t.check(`${how}: its ${JOINS.length + 1} segments ran, each once, two at once at most and two at once at some point${adopted ? " (watched through the reload, from the PC's process list)" : ""}`, JSON.stringify(run.segmentsRun) === expected && runsPerSegment.every((n) => n === 1) && run.maxSegmentsAtOnce === 2, `segments ${JSON.stringify(run.segmentsRun)}; runs of each ${JSON.stringify(runsPerSegment)}; at most ${run.maxSegmentsAtOnce} at once; the sound and segments at most ${run.maxStepsAtOnce} at once`);
    const join = run.procs.filter((p) => p.role === "join");
    const lastSegmentEnd = Math.max(...run.procs.filter((p) => p.role === "segment").map((p) => p.lastAt ?? 0));
    t.check(`${how}: one join, started after every segment ended, copying the chip's video`, join.length === 1 && join[0].firstAt >= lastSegmentEnd - 0.5 && join[0].encoder === "copy", JSON.stringify(join.map((p) => ({ firstAt: p.firstAt, encoder: p.encoder })).concat([{ lastSegmentEnd }])));
    t.check(`${how}: every segment encoded on the AMD chip`, run.procs.filter((p) => p.role === "segment").every((p) => p.encoder === "h264_amf"), JSON.stringify([...new Set(run.procs.filter((p) => p.role === "segment").map((p) => p.encoder))]));
    t.check(`${how}: none of today's one-piece steps ran (no ffv1 producer, no final that encodes)`, !run.roles.includes("producer") && !run.roles.includes("final"), JSON.stringify(run.roles));
  } else {
    t.check(`${how}: not planned in segments`, !segmentedJob && !rowSays, JSON.stringify(run.jobs.map((j) => ({ stepRoles: j.stepRoles, backend: j.backend, transport: j.transport, engine: j.engine }))).slice(0, 600));
    t.check(`${how}: no segment and no join ran`, !ranSegments && !run.roles.includes("join"), JSON.stringify(run.roles));
  }
}

/** Light comparison of two delivered files of the same project (the deep one, pictures and sound, is segmentsCompare.mjs): the same frames
 *  at the same times, the same length. */
function sameShape(t, how, a, b) {
  const pa = packets(a.file, "v:0");
  const pb = packets(b.file, "v:0");
  const ta = pa.list.map((p) => p.pts * pa.num / pa.den).sort((x, y) => x - y);
  const tb = pb.list.map((p) => p.pts * pb.num / pb.den).sort((x, y) => x - y);
  const differ = ta.filter((x, i) => Math.abs(x - (tb[i] ?? Infinity)) > 1e-6).length;
  t.check(`${how}: the same number of frames, each at the same time, as ${b.label}`, ta.length === tb.length && differ === 0, `${ta.length} vs ${tb.length} frames; ${differ} at another time`);
  t.check(`${how}: the same length as ${b.label}`, Math.abs(a.judged.duration - b.judged.duration) < 1e-3, `${a.judged.duration} vs ${b.judged.duration} s`);
}

/** The squeeze's line: 700 MiB under the floor the app's watcher keeps, or a reason not to squeeze. A squeeze needs the PC's commit headroom
 *  too: on a PC shared with other work, what it takes must leave ARTDADDY_QA_SQUEEZE_COMMIT_GIB (default 4) GiB of commit for everything
 *  else, for the few seconds it holds (a PC whose page file the system manages grows it beyond that on demand). */
function squeezeLine(freeAtStart) {
  const floor = Math.min(pcFloor(os.totalmem(), freeAtStart), pcFloor(os.totalmem(), os.freemem()));
  const below = floor - 700 * MiB;
  if (below < HARD_FLOOR) return { refused: `this PC keeps too little memory for itself to be squeezed under its floor safely (lowest line ${mib(HARD_FLOOR)} MiB)` };
  const r = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory"], { encoding: "utf8", windowsHide: true });
  const commitFree = Number(r.stdout.trim()) * 1024;
  const take = os.freemem() - below;
  const keepGiB = Number(process.env.ARTDADDY_QA_SQUEEZE_COMMIT_GIB || 4);
  if (!(commitFree - take >= keepGiB * GiB)) return { refused: `the PC's commit headroom (${mib(commitFree)} MiB) would fall under ${keepGiB} GiB with ${mib(take)} MiB taken` };
  return { floor, below, commitFreeMiB: mib(commitFree), takeMiB: mib(take) };
}

/** Wait until the PC can be squeezed: no export of another ArtDaddy process (its own floor would stop it) and the commit headroom. */
async function squeezable(t, minutes = 20) {
  const end = Date.now() + minutes * 60_000;
  for (;;) {
    const stoppable = foreignEncoders(t.pid).filter((p) => p.floor);
    const line = squeezeLine(os.freemem());
    if (!stoppable.length && !line.refused) return { ok: true, line };
    if (Date.now() > end) return { ok: false, why: stoppable.length ? `another ArtDaddy export runs (${stoppable.map((p) => p.pid).join(", ")})` : line.refused };
    t.note(`waiting to squeeze: ${stoppable.length ? `another ArtDaddy export runs (${stoppable.map((p) => p.pid).join(", ")})` : line.refused}`);
    await sleep(30_000);
  }
}

/** The Export dialog's Graphics chip row (behind Advanced settings), set as a person sets it. */
async function chipRow(d, value) {
  const open = await d.eval(`!!document.querySelector('[aria-label="export video"] [role=radiogroup][aria-label="Graphics chip"]') && document.querySelector('[aria-label="export video"] [role=radiogroup][aria-label="Graphics chip"]').offsetParent !== null`);
  if (!open) await d.clickText("Advanced settings", { sel: '[aria-label="export video"] button' });
  await d.waitFor(`!!document.querySelector('[aria-label="export video"] input[name=chip-pref][value=${value}]')`, 15_000);
  await d.click(`[aria-label="export video"] input[name=chip-pref][value=${value}]`);
  await sleep(500);
  return d.eval(`({ checked: document.querySelector('[aria-label="export video"] input[name=chip-pref]:checked')?.value ?? null, stored: localStorage.getItem('artdaddy.chipPref.v1') })`);
}

/** Close the dialog after an export (its Close, else Escape). */
async function closeDialog(t) {
  await pressInDialog(t.d, "Close").catch(() => t.d.key("Escape"));
  await sleep(800);
}

export const scenarios = [
  {
    name: "p3-segmented",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      const heard = await hear(t);
      await project(t);
      const chip = await chipKnown(t, "hd");
      t.check("this PC's AMD chip passed its test for this size (the only maker drawn in segments)", Array.isArray(chip) && chip.some((c) => c.ok === true && /amd/i.test(c.key)), JSON.stringify(chip));
      t.note(`PC before the export: ${await t.machine()}`);
      const file = path.join(outDir(t), "p3 segmented.mp4");
      const run = await watched(t, file, { label: "segmented" });
      t.time("p3.segmented.save-to-done", run.saveToEndMs, { busyPc: "a correctness run on a shared PC, not a timing" });
      t.check("segmented: the export finished and names the file", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      drawnInSegments(t, "segmented", run, { expect: true });
      judgeProgress(t, "segmented", run);
      let got = null;
      if (run.status === "Done" && existsSync(file)) got = await judged(t, "segmented", file);
      nothingLeft(t, "segmented", run);
      shared.ref = got && { label: "the segmented export", file, judged: got };
      keep(t, "segmented", { heard, chip, run, file: got, calibrations: await calibrations(t.d) });
      await closeDialog(t);
    },
  },
  {
    name: "p3-switch-off",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      const heard = await hear(t, ["segments"]);
      const file = path.join(outDir(t), "p3 one piece.mp4");
      let run;
      try {
        run = await watched(t, file, { label: "switch off" });
      } finally {
        await hear(t);
      }
      t.time("p3.switch-off.save-to-done", run.saveToEndMs, { busyPc: "a correctness run on a shared PC, not a timing" });
      t.check("switch off: the export finished and names the file", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      drawnInSegments(t, "switch off", run, { expect: false });
      t.check("switch off: today's streamed export in one piece: ffv1 producers and one final the chip encodes", run.roles.includes("producer") && run.procs.filter((p) => p.role === "final").length === 1 && run.procs.find((p) => p.role === "final")?.encoder === "h264_amf" && run.jobs.some((j) => j.transport === "partition-pipes-v1"), JSON.stringify({ procs: run.procs.filter((p) => ["final", "producer"].includes(p.role)).map((p) => ({ role: p.role, index: p.index, encoder: p.encoder })), transport: run.jobs.map((j) => j.transport) }));
      judgeProgress(t, "switch off", run, { segmented: false });
      let got = null;
      if (run.status === "Done" && existsSync(file)) got = await judged(t, "switch off", file, { keysAtJoins: false });
      nothingLeft(t, "switch off", run);
      shared.onePiece = got && { label: "the one-piece export", file, judged: got };
      if (got && shared.ref) sameShape(t, "switch off", shared.onePiece, shared.ref);
      else t.note("switch off: no segmented file in this run to compare with");
      keep(t, "switch-off", { heard, run, file: got });
      await closeDialog(t);
    },
  },
  {
    name: "p3-cancel",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      await hear(t);
      const out = outDir(t);
      const outcomes = {};
      for (const where of ["two segments", "the join"]) {
        const file = path.join(out, `p3 cancel ${where.replace(" ", "-")}.mp4`);
        // A file of the same name is there already: Cancel must leave it as it was.
        if (shared.ref) copyFileSync(shared.ref.file, file);
        const oldSha = existsSync(file) ? await sha256(file) : null;
        let pressed = null;
        const run = await watched(t, file, {
          label: `cancel in ${where}`,
          overwrite: existsSync(file),
          act: async (s) => {
            if (pressed) return null;
            const segs = s.running.filter((p) => p.role === "segment");
            const go = where === "two segments" ? segs.length === 2 : s.running.some((p) => p.role === "join");
            if (!go) return null;
            pressed = { running: s.running.map((p) => (p.role === "segment" ? `segment ${p.index}` : p.role)) };
            await pressInDialog(t.d, "Cancel render");
            return `pressed Cancel render while ${pressed.running.join(", ")} ran`;
          },
        });
        t.check(`cancel in ${where}: Cancel was pressed while ${where === "two segments" ? "two segments ran" : "the join ran"}`, !!pressed, JSON.stringify(pressed?.running ?? null));
        const cancelledAt = run.actions.find((a) => /Cancel render/.test(a.did ?? ""))?.at ?? null;
        const endedIn = cancelledAt === null ? null : run.saveToEndMs / 1000 - cancelledAt;
        t.check(`cancel in ${where}: the dialog says Cancelled within 30 s, and names no file`, run.status === "Cancelled" && !run.saved && endedIn !== null && endedIn <= 30, `${run.status} ${endedIn === null ? "" : `${endedIn.toFixed(1)} s after Cancel`}`);
        const startedAfter = run.procs.filter((p) => cancelledAt !== null && p.firstAt > cancelledAt + 0.5);
        t.check(`cancel in ${where}: nothing starts after Cancel (no next segment, no join, no restart)`, startedAfter.length === 0, JSON.stringify(startedAfter.map((p) => ({ role: p.role, index: p.index, at: p.firstAt }))));
        t.check(`cancel in ${where}: the file that was there is untouched`, oldSha === null ? !existsSync(file) : (await sha256(file)) === oldSha, oldSha ? "compared by SHA-256" : "there was none, and there is none");
        nothingLeft(t, `cancel in ${where}`, run);
        outcomes[where] = { run, endedIn };
        await closeDialog(t);
      }
      // And the export again: the same file as the first segmented export of this project.
      const file = path.join(out, "p3 after cancel.mp4");
      const again = await watched(t, file, { label: "after cancel" });
      t.check("after cancel: the export again finishes", again.status === "Done" && existsSync(file), `${again.status} ${again.error ?? ""}`);
      drawnInSegments(t, "after cancel", again, { expect: true });
      if (again.status === "Done" && existsSync(file)) {
        const got = await judged(t, "after cancel", file);
        await sameAsFirst(t, "after cancel", file, got);
        outcomes.again = { file: got };
      }
      nothingLeft(t, "after cancel", again);
      keep(t, "cancel", { ...outcomes, againRun: again });
      await closeDialog(t);
    },
  },
  {
    name: "p3-reload",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      await hear(t);
      const file = path.join(outDir(t), "p3 reload.mp4");
      let reloaded = null;
      const run = await watched(t, file, {
        label: "reload",
        act: async (s) => {
          if (reloaded) return null;
          // Once a segment has ended and another runs: the page then has to count a finished segment it did not watch end.
          const segs = s.running.filter((p) => p.role === "segment");
          if (!(segs.length >= 1 && segs.every((p) => p.index >= 1) && typeof s.bar === "number")) return null;
          reloaded = { barBefore: s.bar, paceBefore: s.pace, statusBefore: s.status, running: segs.map((p) => p.index), wall: Date.now() };
          await t.d.eval("setTimeout(() => location.reload(), 50), 'reloading'").catch(() => {});
          await sleep(4000);
          const d = await t.app.alive();
          await d.waitFor(`[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === 'File')`, 120_000);
          await sleep(2000);
          // Back to the project and its Export dialog, which shows the export that runs.
          const open = await d.eval(`decodeURIComponent(location.pathname.slice(3))`).catch(() => null);
          if (open !== shared.project.id) {
            await d.clickText(`sweep_qa-export ${LABEL}`, { sel: "button", ms: 30_000 });
            await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
          }
          await openExportDialog(d);
          reloaded.backMs = Date.now() - reloaded.wall;
          return `reloaded the page at ${s.bar} (${s.status}; ${s.pace}) while segment(s) ${reloaded.running.join(", ")} ran; back in the dialog after ${reloaded.backMs} ms`;
        },
      });
      t.check("reload: the page was reloaded while a later segment ran", !!reloaded, JSON.stringify(reloaded));
      // The page that took the export over names the file as the job recorded it (forward slashes): the same file, read as a path.
      const savedPath = String(run.saved ?? "").replace(/^Saved to /, "");
      t.check("reload: the export finished and names the file", run.status === "Done" && path.resolve(savedPath) === path.resolve(file), `${run.status} ${run.saved ?? run.error ?? ""}`);
      if (savedPath && savedPath !== file) t.note(`art-daddy/backlog#752: reload: after the reload the dialog names the file "${savedPath}", where an export it started names "${file}"`);
      if (reloaded) {
        const after = run.series.filter((s) => s.open && typeof s.bar === "number" && s.s * 1000 > reloaded.wall - run.savedWall + reloaded.backMs - 1000);
        const first = after[0];
        t.check("reload: the bar goes on from where it stood (not lower than before the reload)", !!first && first.bar >= reloaded.barBefore - 1, `${reloaded.barBefore} before, ${first?.bar ?? "none"} first after (${first?.status ?? ""})`);
        const back = after.findIndex((x, i) => i > 0 && x.bar < after[i - 1].bar - 1e-9);
        t.check("reload: after the reload the bar never goes back", back === -1, back === -1 ? `${after.length} looks` : `${after[back - 1].bar} then ${after[back].bar}`);
        const leftBefore = leftSeconds(reloaded.paceBefore);
        const leftAfter = after.map((x) => leftSeconds(x.pace)).find((x) => x !== null) ?? null;
        t.check("reload: the first time left after it is not longer than the last one before it (and 30 s)", leftBefore === null || leftAfter === null || leftAfter <= leftBefore + 30, `${leftBefore} s before, ${leftAfter} s after`);
      }
      drawnInSegments(t, "reload", run, { expect: true, adopted: true });
      let got = null;
      if (run.status === "Done" && existsSync(file)) {
        got = await judged(t, "reload", file);
        await sameAsFirst(t, "reload", file, got);
      }
      nothingLeft(t, "reload", run);
      keep(t, "reload", { reloaded, run, file: got });
      await closeDialog(t);
    },
  },
  {
    name: "p3-slow-first",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      // #171's integration test that waited for P3 (its residuals, 2): a real-app reload mid-range of a segmented export with a slow first
      // segment and later segments ended. The first segment is held still (as a very slow one stands) once the second runs beside it; the
      // app starts and ends the later ones meanwhile (a slow step holds `step` while later ones end: src-tauri jobs/parallel.rs); then the
      // page reloads, and the page that takes the export over must count each segment the app process says is done: no drop, no jump.
      await project(t);
      await hear(t);
      const file = path.join(outDir(t), "p3 slow first.mp4");
      const later = JOINS.map((_, k) => k + 1);
      const seen = new Set();
      let held = null;
      let reloaded = null;
      let resumed = null;
      const letGo = async (why) => {
        if (!held || resumed) return resumed;
        resumed = { why, wall: Date.now() };
        resumed.result = await holdProcess(held.pid, false);
        return resumed;
      };
      let run;
      try {
        run = await watched(t, file, {
          label: "slow first",
          act: async (s) => {
            if (resumed) return null;
            const segs = s.running.filter((p) => p.role === "segment");
            for (const p of segs) seen.add(p.index);
            if (!held) {
              // As soon as segment 0 draws (beside the sound, before segment 1 starts): its frontier then stays low while the later ones run.
              const first = segs.find((p) => p.index === 0);
              if (!first || !(typeof s.bar === "number" && s.bar >= 1)) return null;
              held = { pid: first.pid, at: s.at, bar: s.bar, wall: Date.now(), beside: s.running.filter((p) => p.pid !== first.pid).map((p) => (p.role === "segment" ? `segment ${p.index}` : p.role)) };
              held.result = await holdProcess(first.pid, true);
              return `held segment 0 (pid ${first.pid}) still at ${s.bar}% (beside: ${held.beside.join(", ") || "nothing"}): a slow first segment (${JSON.stringify(held.result)})`;
            }
            if (!reloaded) {
              if (Date.now() - held.wall > 150_000) {
                await letGo("the later segments did not all end within 150 s");
                return `let segment 0 go: the later segments did not all end within 150 s (seen ${JSON.stringify([...seen])})`;
              }
              // Every later segment has run and ended, and only the held one is left.
              if (!later.every((k) => seen.has(k)) || segs.some((p) => p.index !== 0)) return null;
              held.laterEndedWall ??= Date.now();
              // The page reads the later segments' last pictures first.
              if (Date.now() - held.laterEndedWall < 4000 || typeof s.bar !== "number") return null;
              reloaded = { barBefore: s.bar, paceBefore: s.pace, statusBefore: s.status, wall: Date.now(), heldForS: Math.round((Date.now() - held.wall) / 100) / 10 };
              reloaded.jobBefore = await exportJobs(t.d);
              await t.d.eval("setTimeout(() => location.reload(), 50), 'reloading'").catch(() => {});
              await sleep(4000);
              const d = await t.app.alive();
              await d.waitFor(`[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === 'File')`, 120_000);
              await sleep(2000);
              const open = await d.eval(`decodeURIComponent(location.pathname.slice(3))`).catch(() => null);
              if (open !== shared.project.id) {
                await d.clickText(`sweep_qa-export ${LABEL}`, { sel: "button", ms: 30_000 });
                await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
              }
              await openExportDialog(d);
              reloaded.backMs = Date.now() - reloaded.wall;
              return `reloaded the page at ${reloaded.barBefore}% (${reloaded.statusBefore}; ${reloaded.paceBefore}), segments ${later.join(", ")} ended above the held segment 0; back in the dialog after ${reloaded.backMs} ms`;
            }
            // The page that took the export over is looked at for a few seconds while nothing moves; then segment 0 goes on.
            const back = reloaded.backMs ? Date.now() - reloaded.wall - reloaded.backMs : null;
            if ((back === null && Date.now() - reloaded.wall < 150_000) || (back !== null && back < 6000)) return null;
            const r = await letGo(back === null ? "the page did not come back within 150 s" : "after the reload");
            return `let segment 0 go on at ${s.bar}% (${r?.why}; ${JSON.stringify(r?.result)})`;
          },
        });
      } finally {
        if (held && !resumed) await letGo("the scenario ended");
      }
      t.check(
        "slow first: segment 0 was held still while it drew, the later segments ran and ended meanwhile, and the page reloaded then",
        held?.result?.said === "0" && !!reloaded?.backMs && later.every((k) => seen.has(k)),
        JSON.stringify({ held: held && { at: held.at, bar: held.bar, beside: held.beside, result: held.result }, reloaded: reloaded && { barBefore: reloaded.barBefore, heldForS: reloaded.heldForS, backMs: reloaded.backMs }, seen: [...seen].sort() }),
      );
      t.check("slow first: segment 0 was let go on afterwards", resumed?.result?.said === "0", JSON.stringify(resumed));
      // What the app process said just before the reload: the first step not yet done is the held segment, and the steps that ended are listed.
      const job = Array.isArray(reloaded?.jobBefore) ? reloaded.jobBefore.find((j) => Array.isArray(j.stepRoles) && j.stepRoles.includes("segment")) : null;
      const segmentSteps = job ? job.stepRoles.map((role, i) => (role === "segment" ? i : -1)).filter((i) => i >= 0) : [];
      const endedSteps = job ? [job.stepRoles.indexOf("audio"), ...segmentSteps.slice(1)].filter((i) => i >= 0) : [];
      t.check(
        "slow first: before the reload the app process names the held segment as the first step not done, and lists every step that ended (the sound and the later segments)",
        !!job && job.step === segmentSteps[0] && JSON.stringify(job.stepsDone) === JSON.stringify(endedSteps),
        JSON.stringify(job ? { step: job.step, stepsDone: job.stepsDone, expected: { step: segmentSteps[0], stepsDone: endedSteps }, stepRoles: job.stepRoles } : reloaded?.jobBefore ?? null),
      );
      // The bar of the page that took the export over, while the held segment still stood: it counts the later segments the app process
      // listed (no drop to the frontier), and nothing that was not made while nothing moved (no jump).
      const fromS = reloaded?.backMs ? (reloaded.wall + reloaded.backMs - run.savedWall) / 1000 : null;
      const toS = resumed ? (resumed.wall - run.savedWall) / 1000 : null;
      const whileHeld = run.series.filter((x) => x.open && typeof x.bar === "number" && fromS !== null && x.s >= fromS - 1 && (toS === null || x.s <= toS - 0.5));
      const plan = run.jobs.find((j) => Array.isArray(j.stepRoles) && j.stepRoles.includes("segment") && Array.isArray(j.stepDurations));
      const lengths = plan ? plan.stepRoles.map((role, i) => (role === "segment" ? Number(plan.stepDurations[i]) : null)).filter((d) => d !== null) : [];
      const laterShare = lengths.length ? (90 * lengths.slice(1).reduce((a, b) => a + b, 0)) / lengths.reduce((a, b) => a + b, 0) : null;
      t.check(
        `slow first: after the reload the bar counts the later segments that ended (at least ${laterShare === null ? "?" : laterShare.toFixed(1)}%) and stands where it stood before (${reloaded?.barBefore ?? "?"}%)`,
        whileHeld.length > 0 && laterShare !== null && whileHeld.every((x) => x.bar >= laterShare - 1 && x.bar >= reloaded.barBefore - 1),
        JSON.stringify(whileHeld.map((x) => [x.s, x.bar])),
      );
      t.check("slow first: while nothing moved after the reload, the bar did not jump (within a point of where it stood)", whileHeld.length > 0 && whileHeld.every((x) => x.bar <= reloaded.barBefore + 1), JSON.stringify(whileHeld.map((x) => [x.s, x.bar, x.pace])));
      if (run.questions.length) t.note(`slow first: the app asked ${JSON.stringify(run.questions)}`);
      t.check("slow first: the export finished and names the file", run.status === "Done" && path.resolve(String(run.saved ?? "").replace(/^Saved to /, "")) === path.resolve(file), `${run.status} ${run.saved ?? run.error ?? ""}`);
      judgeProgress(t, "slow first", run, { held: true });
      drawnInSegments(t, "slow first", run, { expect: true, adopted: true });
      let got = null;
      if (run.status === "Done" && existsSync(file)) {
        got = await judged(t, "slow first", file);
        await sameAsFirst(t, "slow first", file, got);
      }
      nothingLeft(t, "slow first", run);
      keep(t, "slow-first", { held, reloaded, resumed, seen: [...seen], run, file: got });
      await closeDialog(t);
    },
  },
  {
    name: "p3-x264",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      await hear(t);
      const file = path.join(outDir(t), "p3 chip off.mp4");
      let row = null;
      let run;
      try {
        run = await watched(t, file, {
          label: "chip off",
          setup: async (d) => {
            row = await chipRow(d, "off");
            t.check("chip off: the dialog's Graphics chip row is set to Off", row.checked === "off", JSON.stringify(row));
          },
        });
      } finally {
        await openExportDialog(t.d).catch(() => {});
        const back = await chipRow(t.d, "auto").catch((e) => ({ error: String(e?.message ?? e) }));
        t.note(`chip off: the Graphics chip row put back to Auto: ${JSON.stringify(back)}`);
        await t.d.key("Escape");
      }
      t.check("chip off: the export finished and names the file", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      drawnInSegments(t, "chip off", run, { expect: false });
      const encoders = [...new Set(run.procs.filter((p) => ["final", "producer", "segment"].includes(p.role)).map((p) => `${p.role}:${p.encoder}`))];
      t.check("chip off: the processor encodes it (libx264), today's streamed export", run.procs.some((p) => p.role === "final" && p.encoder === "libx264"), JSON.stringify(encoders));
      let got = null;
      if (run.status === "Done" && existsSync(file)) got = await judged(t, "chip off", file, { keysAtJoins: false });
      if (got && shared.ref) sameShape(t, "chip off", { label: "chip off", file, judged: got }, shared.ref);
      nothingLeft(t, "chip off", run);
      keep(t, "x264", { row, run, file: got });
      await closeDialog(t);
    },
  },
  {
    name: "p3-full-quality",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      // Both switches off: `quick_route` off gives the 0.28.0 dialog (MenuBar reads it as the dialog opens), `quick_export` off brings its Mode row back.
      const heard = await hear(t, ["quick_export", "quick_route"]);
      const file = path.join(outDir(t), "p3 full quality.mp4");
      let mode = null;
      let run;
      try {
        run = await watched(t, file, {
          label: "full quality",
          setup: async (d) => {
            const row = '[aria-label="export video"] [role=radiogroup][aria-label="export mode"]';
            // The row is drawn once the app has answered which encoder it would choose (the chip's test is remembered): give it half a minute.
            const drawn = await d.waitFor(`!!document.querySelector('${row} input[name=export-mode][value=quality]')`, 30_000).then(() => true, () => false);
            const radios = () => d.eval(`[...document.querySelectorAll('[aria-label="export video"] input[type=radio]')].map((i) => ({ name: i.name, value: i.value, label: i.closest('label')?.innerText?.trim() ?? i.value, checked: i.checked }))`);
            mode = { drawn, before: await radios(), newView: await d.eval(`[...document.querySelectorAll('[aria-label="export video"] button')].some((b) => /Advanced settings/.test(b.innerText ?? ''))`) };
            if (drawn) await d.click(`${row} input[name=export-mode][value=quality]`);
            await sleep(500);
            mode.after = await radios();
            const chosen = mode.after.find((r) => r.name === "export-mode" && r.checked);
            t.check("full quality: with both switches off, the 0.28.0 dialog's Mode row offers Full quality and it is chosen", drawn && !mode.newView && chosen?.value === "quality" && /^Full quality\b/.test(chosen?.label ?? ""), JSON.stringify(mode));
          },
        });
      } finally {
        await hear(t);
      }
      t.check("full quality: the export finished and names the file", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      drawnInSegments(t, "full quality", run, { expect: false });
      t.check("full quality: the processor encodes it (libx264)", run.procs.some((p) => ["final"].includes(p.role) && p.encoder === "libx264"), JSON.stringify([...new Set(run.procs.map((p) => `${p.role}:${p.encoder}`))]));
      let got = null;
      if (run.status === "Done" && existsSync(file)) got = await judged(t, "full quality", file, { keysAtJoins: false });
      nothingLeft(t, "full quality", run);
      keep(t, "full-quality", { heard, mode, run, file: got });
      await closeDialog(t);
    },
  },
  {
    name: "p3-quit",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      await hear(t);
      const out = outDir(t);
      const file = path.join(out, "p3 quit.mp4");
      let quit = null;
      const run = await watched(t, file, {
        label: "quit",
        act: async (s) => {
          if (quit) return null;
          if (s.running.filter((p) => p.role === "segment").length !== 2) return null;
          quit = { at: Date.now(), running: s.running.map((p) => (p.role === "segment" ? `segment ${p.index}` : p.role)) };
          await t.d.key("Escape");
          await openMenu(t.d, "File", "Exit");
          quit.asked = nativeDialog(t.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "OK", "-TimeoutMs", "60000"]);
          return `File > Exit while ${quit.running.join(", ")} ran; the question: ${JSON.stringify(quit.asked).slice(0, 200)}`;
        },
        endsWhen: async () => !!quit && !t.app.running(),
      });
      t.check("quit: the app asked first, in plain words, and was answered OK", !!quit?.asked?.ok && /export is still running/i.test(quit.asked.text ?? ""), JSON.stringify(quit?.asked ?? null));
      const exited = await t.app.waitExit(30_000);
      t.check("quit: the app closed within 30 s of OK", exited && !!quit, quit ? `${Date.now() - quit.at} ms after File > Exit` : "no quit");
      t.check("quit: no ffmpeg of the app is left within 30 s", run.encodersGoneMs !== null, `${run.encodersGoneMs} ms`);
      t.check("quit: no file was delivered", !existsSync(file));
      const scratches = run.scratches.map((s) => s.dir);
      const relaunch = await t.app.launch("after quit");
      t.time("p3.quit.relaunch-to-menu", relaunch.ms);
      await sleep(5000);
      t.check("quit: after the next start, no partial is beside the destination", partialsIn(out).length === 0, partialsIn(out).join(", "));
      const leftScratch = scratches.filter((s) => existsSync(s));
      t.check("quit: after the next start, the stopped export's scratch is gone", leftScratch.length === 0, leftScratch.join(", ") || `${scratches.length} folder(s), none left`);
      const open = journalStates().filter((j) => j.dest === path.basename(file) && !["published", "failed", "cancelled"].includes(j.state));
      t.check("quit: nothing of it is left open in the app's journal", open.length === 0, JSON.stringify(journalStates()));
      const started = appFfmpeg(t.pid).filter((p) => ["segment", "join", "sound", "producer", "final"].includes(p.role));
      t.check("quit: the next start does not start the export again by itself", started.length === 0, JSON.stringify(started.map((p) => p.role)));
      await project(t);
      const card = await cardState(t.d);
      t.note(`quit: after the next start the card says ${JSON.stringify(card?.text ?? null)}`);
      // And the export again works: drawn in segments again, the same file as the first segmented export.
      const again = await watched(t, file, { label: "after quit" });
      t.check("quit: the export again finishes", again.status === "Done" && existsSync(file), `${again.status} ${again.error ?? ""}`);
      t.note(`quit: the first Export dialog after the next start settled its look at the graphics chip in ${again.dialogReadyMs ?? "more than 60000"} ms`);
      drawnInSegments(t, "after quit", again, { expect: true });
      let got = null;
      if (again.status === "Done" && existsSync(file)) {
        got = await judged(t, "after quit", file);
        await sameAsFirst(t, "after quit", file, got);
      }
      nothingLeft(t, "after quit", again);
      keep(t, "quit", { quit, run, relaunch, again, file: got });
      await closeDialog(t);
    },
  },
  {
    name: "p3-export-early",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      // Until the Export dialog's look at the graphics chip answers, its Export is sent as Full quality, the processor (ExportSettingsView
      // `start`: `look.offered`, the same in 0.30.1 and 0.31.0): not on the chip, never in segments, several times slower, and nothing on screen
      // says so. A person who knows the dialog presses Export at once. Two ways in, each pressed as the dialog opens and cancelled once its
      // encoder is chosen: (1) the first dialog after a start of the app (15 Dec, this PC: the look took 1.4 s; 1 to 7 ms once warm), the app
      // closed and started again as a person does (File > Exit with nothing running); (2) the first dialog after an update of the app (or a
      // new driver, or 30 days on): the chip's test runs again (2.6 s here) while its row, behind the closed Advanced settings, says
      // "Checking"; its memory is cleared as an update makes it stale (the test is remembered per release, chipTest.ts `keyOf`).
      await project(t);
      await hear(t);
      await t.d.key("Escape");
      await openMenu(t.d, "File", "Exit");
      const closed = await t.app.waitExit(30_000);
      t.check("early: File > Exit with nothing running closes the app without a question", closed);
      if (!closed) return;
      const relaunch = await t.app.launch("early");
      t.time("p3.early.relaunch-to-menu", relaunch.ms);
      await project(t);
      const title = "art-daddy/backlog#750: Exports: An Export pressed before the dialog has looked at the graphics chip runs on the processor, slower and never in segments";
      const pressedEarly = async (how, name) => {
        const file = path.join(outDir(t), name);
        let chosen = null;
        const run = await watched(t, file, {
          label: how,
          early: true,
          act: async () => {
            if (chosen) return null;
            const list = await exportJobs(t.d);
            const job = Array.isArray(list) ? list.find((j) => j.choice) : null;
            if (!job) return null;
            chosen = { choice: job.choice, stepRoles: job.stepRoles, encoder: job.encoder };
            await pressInDialog(t.d, "Cancel render");
            return `its encoder was chosen (${JSON.stringify(job.choice)}); pressed Cancel render`;
          },
        });
        t.note(`${how}: Export was pressed as the dialog opened; the dialog's chip look settled ${run.dialogReadyMs === null ? "not within 60 s" : `${run.dialogReadyMs} ms after it opened`}`);
        t.check(`${how}: the export started, its encoder was chosen, and it was cancelled`, !!chosen && run.status === "Cancelled", JSON.stringify({ status: run.status, chosen }));
        // Cancelled within a moment of its start, so its scratch may never have been seen: none may be left, and nothing else.
        t.check(`${how}: no ffmpeg of the app is left within 30 s of the end`, run.encodersGoneMs !== null, `${run.encodersGoneMs} ms`);
        const leftScratch = run.scratches.filter((s) => existsSync(s.dir)).map((s) => s.dir);
        t.check(`${how}: no scratch folder of it is left, and no partial beside the destination`, leftScratch.length === 0 && run.partials.length === 0, JSON.stringify({ leftScratch, partials: run.partials }));
        await closeDialog(t);
        return { chosen, run };
      };
      const onChipInSegments = (chosen) => chosen?.choice?.encoder === "amd" && Array.isArray(chosen?.stepRoles) && chosen.stepRoles.includes("segment");
      const afterStart = await pressedEarly("early", "p3 early.mp4");
      t.knownBug(title, "early: an Export pressed as the dialog opens, after a start of the app, runs on the chip in segments, as one pressed a moment later does", onChipInSegments(afterStart.chosen), JSON.stringify(afterStart.chosen));
      const cleared = await t.d.eval(`(() => { localStorage.removeItem('artdaddy.chipTest.v1'); return localStorage.getItem('artdaddy.chipTest.v1') === null; })()`);
      t.check("early test: the chip's remembered test is cleared, as an update of the app makes it stale", cleared === true, JSON.stringify(cleared));
      const firstTest = await pressedEarly("early test", "p3 early test.mp4");
      t.knownBug(title, "early test: an Export pressed while the dialog's first test of the chip runs (after an update of the app) runs on the chip in segments", onChipInSegments(firstTest.chosen), JSON.stringify(firstTest.chosen));
      keep(t, "early", { relaunch, afterStart, firstTest });
    },
  },
  {
    name: "p3-memory",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      await hear(t);
      const ready = await squeezable(t, 5);
      if (!ready.ok) return t.notRun(`the PC cannot be squeezed now: ${ready.why}`);
      const file = path.join(outDir(t), "p3 memory.mp4");
      let squeezed = null;
      // Every segment that runs while the squeeze runs is held still until it ends. On a PC with much free memory the squeeze takes seconds to
      // reach the floor, longer than a segment of this project lasts (15 Dec: the first segment ended while the PC still had 9 GB free), and a
      // stop once a quarter of the pictures is made is final by design. Held, the export stands where it was when the PC ran short.
      const held = [];
      const letGo = async () => {
        const out = [];
        for (const pid of held.splice(0)) out.push({ pid, ...(await holdProcess(pid, false)) });
        return out;
      };
      const hold = async (list) => {
        for (const p of list) {
          if ((await holdProcess(p.pid, true)).said !== "0") continue;
          // The squeeze ended while this one was being held: let it go at once.
          if (squeezed?.over) await holdProcess(p.pid, false);
          else held.push(p.pid);
        }
      };
      let run;
      try {
        run = await watched(t, file, {
          label: "memory",
          act: async (s) => {
            if (squeezed?.refused || squeezed?.over) return null;
            const segments = s.running.filter((p) => p.role === "segment");
            if (squeezed) {
              const fresh = segments.filter((p) => !squeezed.seen.has(p.pid));
              if (!fresh.length) return null;
              for (const p of fresh) squeezed.seen.add(p.pid);
              await hold(fresh);
              return `held segment(s) ${fresh.map((p) => p.index).join(", ")} still too, as they started during the squeeze`;
            }
            const seg0 = segments.find((p) => p.index === 0);
            // Before a quarter of the pictures is made: the stop must start it again.
            if (!seg0 || !(typeof s.bar === "number" && s.bar > 0 && s.bar < 12)) return null;
            const line = squeezeLine(os.freemem());
            if (line.refused) {
              squeezed = { refused: line.refused };
              return `no squeeze: ${line.refused}`;
            }
            squeezed = { at: s.at, bar: s.bar, line, seen: new Set(segments.map((p) => p.pid)), over: false };
            await hold(segments);
            const sq = squeeze({ targetPid: seg0.pid, below: line.below, maxMs: 45_000 });
            squeezed.pid = sq.pid;
            squeezed.done = sq.done;
            squeezed.letGo = sq.done.then(() => {
              squeezed.over = true;
              return letGo();
            });
            return `held segment(s) ${segments.map((p) => p.index).join(", ")} still and squeezed the PC under ${mib(line.below)} MiB available while segment 0 (pid ${seg0.pid}) stood at ${s.bar}%`;
          },
        });
      } finally {
        if (squeezed && !squeezed.refused) squeezed.over = true;
        if (held.length) await letGo();
      }
      const result = squeezed?.done ? await squeezed.done : null;
      const letGone = squeezed?.letGo ? await squeezed.letGo : [];
      if (squeezed?.refused) return t.notRun(`no squeeze: ${squeezed.refused}`);
      if (result && result.underAtMs === null)
        return t.notRun(`the squeeze never took the PC under ${mib(result.below)} MiB (${JSON.stringify(result.end)}): the app's floor was not reached, so the run says nothing about the app`);
      t.note(`memory: held ${JSON.stringify([...(squeezed?.seen ?? [])])}, let go after the squeeze ${JSON.stringify(letGone)}`);
      t.check("memory: the PC was squeezed while the first segment ran, before a quarter was made", !!squeezed && !!result, JSON.stringify({ at: squeezed?.at, bar: squeezed?.bar, end: result?.end, underAtMs: result?.underAtMs }));
      // The stop is when the first segment, the squeeze's target, was last seen: what started after it is the restart's.
      const stopAt = run.procs.find((p) => p.role === "segment" && p.index === 0)?.lastAt ?? Infinity;
      const firstJob = run.procs.filter((p) => p.firstAt <= stopAt);
      const afterSqueeze = run.procs.filter((p) => p.firstAt > stopAt);
      const restartRoles = [...new Set(afterSqueeze.map((p) => p.role))];
      t.check("memory: the export finished and names the file", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      t.check("memory: it was drawn in segments until the stop, and stopped before its join", firstJob.some((p) => p.role === "segment") && !firstJob.some((p) => p.role === "join"), JSON.stringify(firstJob.map((p) => ({ role: p.role, index: p.index, from: p.firstAt, to: p.lastAt }))));
      t.check("memory: started again once, on today's streamed command (ffv1 producers and one final), never in segments", restartRoles.includes("final") && restartRoles.includes("producer") && !restartRoles.includes("segment") && !restartRoles.includes("join") && run.procs.filter((p) => p.role === "final").length === 1, JSON.stringify(afterSqueeze.map((p) => ({ role: p.role, index: p.index, at: p.firstAt, encoder: p.encoder }))));
      const words = [...new Set(run.series.map((s) => s.restarted).filter(Boolean))];
      t.check("memory: the dialog says it started again on a gentler setting because the PC ran short of memory", words.some((w) => /Started again on a gentler setting because your PC ran short of memory/.test(w)), JSON.stringify(words));
      const rows = Array.isArray(run.rows) ? run.rows : [];
      t.note(`memory: the export rows ${JSON.stringify(rows)}`);
      const restartAt = afterSqueeze.find((p) => p.role === "producer" || p.role === "final")?.firstAt ?? null;
      const tail = run.series.filter((s) => s.open && typeof s.bar === "number" && restartAt !== null && s.s >= restartAt);
      const back = tail.findIndex((x, i) => i > 0 && x.bar < tail[i - 1].bar - 1e-9);
      t.check("memory: after the restart the bar never goes back", back === -1, back === -1 ? `${tail.length} looks` : `${tail[back - 1].bar} then ${tail[back].bar}`);
      let got = null;
      if (run.status === "Done" && existsSync(file)) got = await judged(t, "memory", file, { keysAtJoins: false });
      if (got && shared.onePiece) sameShape(t, "memory", { label: "memory", file, judged: got }, shared.onePiece);
      nothingLeft(t, "memory", run);
      keep(t, "memory", { squeeze: squeezed && { ...squeezed, seen: [...(squeezed.seen ?? [])], done: undefined, letGo: undefined, result, letGone }, run, file: got });
      await closeDialog(t);
    },
  },
  {
    name: "p3-crash",
    group: "p3",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      await hear(t);
      const out = outDir(t);
      const file = path.join(out, "p3 crash.mp4");
      let crashed = null;
      const run = await watched(t, file, {
        label: "crash",
        act: async (s) => {
          if (crashed) return null;
          const join = s.running.find((p) => p.role === "join");
          if (!join) return null;
          await sleep(1500);
          crashed = { at: s.at, join: join.pid };
          t.app.crash();
          return `ended the app's process while the join (pid ${join.pid}) ran`;
        },
        endsWhen: async () => !!crashed,
      });
      await t.app.waitExit(15_000);
      t.check("crash: the app's process ended while the join ran", !!crashed, JSON.stringify(crashed));
      let gone = null;
      for (const t0 = performance.now(); performance.now() - t0 < 30_000; await sleep(300))
        if (anyAppFfmpeg().length === 0) {
          gone = Math.round(performance.now() - t0);
          break;
        }
      t.check("crash: no ffmpeg outlives the app by more than 30 s", gone !== null, gone === null ? JSON.stringify(anyAppFfmpeg()) : `${gone} ms`);
      const relaunch = await t.app.launch("after crash");
      t.time("p3.crash.relaunch-to-menu", relaunch.ms);
      const r0 = Date.now();
      while (Date.now() - r0 < 120_000 && partialsIn(out).length > 0) await sleep(1000);
      t.check("crash: after the next start, no partial is left", partialsIn(out).length === 0, partialsIn(out).join(", "));
      await project(t);
      const card = await cardState(t.d);
      t.note(`crash: after the next start the card says ${JSON.stringify(card?.text ?? null)}; the journal ${JSON.stringify(journalStates())}`);
      let got = null;
      if (existsSync(file)) {
        const decoded = decodesCleanly(file);
        t.check("crash: a file the next start delivered plays: every frame decodes", decoded.ok, decoded.errors);
        got = await judged(t, "crash (delivered after the restart)", file);
      } else t.note("crash: the next start delivered no file");
      const says = (card?.text ?? "").includes(`Exported “${path.basename(file)}”`);
      t.check("crash: the app says it was exported only if the file is there", says === existsSync(file), `says exported: ${says}; file: ${existsSync(file)}`);
      keep(t, "crash", { crashed, run, relaunch, card, file: got });
    },
  },
];

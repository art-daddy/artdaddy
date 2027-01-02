// A slideshow of 20 big phone photos (24 and 48 megapixels) that zoom and turn, exported from the Export dialog of the real app, at 1080p and at 4K
// (art-daddy/backlog#315, the QA of art-daddy/artdaddy#85; what people met: art-daddy/backlog#276 and #304, photo exports that ran out of memory).
// Judged on what a person waits for and gets, and on what the PC pays:
// - the export finishes, or stops and says why; the delivered file plays (its streams, its length, every frame decodes, a photo in its middle); the card
//   above the chat says what happened;
// - the first picture (the dialog leaves "Preparing" and its percentage moves) and the end, timed from Save;
// - the memory of the app, its web view and every ffmpeg it starts, read every second over the app's process tree (private bytes and working set summed
//   at each moment), and each ffmpeg's own peak commit as Windows keeps it;
// - which build ran: a fingerprint of the page's own export modules, and the live ffmpeg command line (how many photos it reads with `-loop 1`, that is
//   again for every frame).
//
// Same-window pairs (the exporter-qa skill: speed is compared only between runs made close together): ARTDADDY_QA_ARM_SWITCH=<a PowerShell script that
// puts one build's files in place, given its name> with ARTDADDY_QA_ARM_ORDER=<names, e.g. staging,change,change,staging> exports each configuration once
// per name, in that order, reloading the page between builds (the page server has no hot reload, but it serves the files as they are when the page asks
// again). Without them each configuration runs once, on this build.
//
// Configurations (ARTDADDY_QA_SLIDES=<names>, in this order by default):
//   hd        1920x1080, Automatic (at this size the one-graph engine), the photos 1 s each, to the end (2 Dec 2026: with 20 and with 18 photos it
//             stopped at the 8 GiB cap on staging and on art-daddy/artdaddy#85 alike, art-daddy/backlog#293; 12 finished, the same bytes on both);
//   again     the same: Cancel at 25 %, export again to the same name, twice: no partial or temporary file is left, and nothing on disk grows from run to run
//             (on the second build of the order only);
//   uhd       3840x2160, Automatic (the streamed engine, whose parts are up to a minute long: one part holds all 20 photos), to the end or its stop;
//   uhd-std   3840x2160, Standard (one graph for every photo, art-daddy/backlog#293 item 1), to the end or its stop;
//   uhd-long  3840x2160, Automatic, the 20 photos 10 s each (each streamed part holds five), cancelled two minutes after its first picture.
//
// Runs only when named (`run.mjs slideshow`). An ffmpeg of the app that passes 12 GB of private memory is stopped by its process id and the stop is
// reported (the app's own cap is 8 GiB, so it should never come to that).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { record } from "../../../lib/timing.mjs";
import { IDENTIFIER, root } from "../app.mjs";
import { cardState, dialogState, importFiles, openExportDialog, place, pressInDialog, saveAs, savedTimeline, sleep, waitForEnd } from "../journey.mjs";
import { decodesCleanly, endCardSeconds, ffmpeg, partialsIn, probe, sha256 } from "../media.mjs";
import { near, outDir } from "./01-dialog.mjs";

const FPS = 30;
const COUNT = Number(process.env.ARTDADDY_QA_SLIDE_COUNT || 20);
const SET = process.env.ARTDADDY_QA_SLIDE_SET ?? "mixed";
const SHORT = Number(process.env.ARTDADDY_QA_SLIDE_FRAMES || 30);
const LONG = 300;
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
/** QA's own backstop for an ffmpeg of the app (private bytes). */
const QA_STOP = 12e9;
const ARM_SWITCH = process.env.ARTDADDY_QA_ARM_SWITCH ?? "";
const ARM_ORDER = (process.env.ARTDADDY_QA_ARM_ORDER ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const WANT = (process.env.ARTDADDY_QA_SLIDES ?? "hd,again,uhd,uhd-std,uhd-long").split(",").map((s) => s.trim()).filter(Boolean);
const fixturesDir = () => path.join(root, "reports", "qa", "export", "fixtures", "slideshow");
const gib = (b) => `${(b / GiB).toFixed(2)} GiB`;
/** Every photo's chain makes its first frame when the graph starts and keeps it, so a graph with many big photos that turn and zoom needs more than the
 *  app's 8 GiB: at 1080p Automatic is one graph for every photo, and at 4K each streamed part holds every photo in its minute. Seen on staging and on
 *  art-daddy/artdaddy#85 alike (2 Dec 2026). */
const TOO_MANY = "art-daddy/backlog#293: Many big photos that turn and zoom in one graph stop at the 8 GiB memory cap (20 at 1080p; every photo of a 4K part)";
/** Whether an export of the slideshow finished: the known stop for 20 photos, an ordinary check for fewer. */
const finished = (t, label, ok, detail, known) => (known ? t.knownBug(TOO_MANY, label, ok, detail) : t.check(label, ok, detail));

// ---- the photos ---------------------------------------------------------------------------------------------------------------------------------

/** A big-endian TIFF block whose one entry is Orientation (src/test/heifWriter.ts exifOrientation). */
function tiffOrientation(o) {
  const b = Buffer.alloc(26);
  b.write("MM", 0, "latin1");
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4);
  b.writeUInt16BE(1, 8);
  b.writeUInt16BE(0x0112, 10);
  b.writeUInt16BE(3, 12);
  b.writeUInt32BE(1, 14);
  b.writeUInt16BE(o, 18);
  return b;
}

/** JPEG bytes with an EXIF APP1 segment carrying Orientation `o`, right after SOI (src/test/exifFixtures.ts jpegWithOrientation). */
function withOrientation(jpg, o) {
  if (jpg[0] !== 0xff || jpg[1] !== 0xd8) throw new Error("not a JPEG");
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiffOrientation(o)]);
  const head = Buffer.from([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]);
  return Buffer.concat([jpg.subarray(0, 2), head, payload, jpg.subarray(2)]);
}

/** Photo k: 48 MP (8000x6000), 24 MP (6000x4000), 48 MP, and a 24 MP phone portrait stored on its side with EXIF orientation 6, in turn, each with its own
 *  colours (ffmpeg's test card under light grain), so each is its own file to decode. The same set as photoShrink.qa.smoke.e2e.ts measures. Made once.
 *  ARTDADDY_QA_SLIDE_SET=landscape48: every photo 48 MP landscape (8000x6000), the shape of the pull request's own 20-photo guard. */
function photoFile(k) {
  const dir = fixturesDir();
  mkdirSync(dir, { recursive: true });
  const kind = SET === "landscape48" ? 0 : k % 4;
  const [w, h] = kind === 1 ? [6000, 4000] : kind === 3 ? [4000, 6000] : [8000, 6000];
  const file = path.join(dir, `slide-${k}-${w}x${h}${kind === 3 ? "-o6" : ""}.jpg`);
  if (existsSync(file) && statSync(file).size > 0) return file;
  const draw = `testsrc2=s=${w}x${h}:d=1,hue=h=${k * 18},noise=alls=16:allf=u${kind === 3 ? ",transpose=2" : ""}`;
  const made = kind === 3 ? `${file}.plain.jpg` : file;
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", draw, "-frames:v", "1", "-pix_fmt", "yuvj420p", "-q:v", "3", made], { windowsHide: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`photo ${k} could not be made: ${String(r.stderr).slice(-400)}`);
  if (kind === 3) {
    writeFileSync(file, withOrientation(readFileSync(made), 6));
    rmSync(made, { force: true });
  }
  return file;
}

// ---- building the slideshow (setup: the export is what is under test) -------------------------------------------------------------------------------

const setup = (d, call) => d.eval(`Promise.resolve(window.__artdaddyTest.editor.getState().${call}).then(() => 'ok', (e) => 'threw: ' + String(e))`);

async function must(d, call) {
  const r = await setup(d, call);
  if (r !== "ok") throw new Error(`${call.slice(0, 80)}: ${r}`);
}

function v1Clips(project) {
  const doc = savedTimeline(project);
  const v1 = (doc?.tracks ?? []).find((t) => t.id === "v1");
  return [...(v1?.clips ?? [])].sort((a, b) => a.timeline_in - b.timeline_in);
}

async function saved(project, ok, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const clips = v1Clips(project);
    if (ok(clips)) return clips;
    if (Date.now() > end) throw new Error(`${what}: not saved within ${ms} ms`);
    await sleep(200);
  }
}

const turnOf = (k) => (k % 2 ? -12 : 12);
const keysOf = (curve) => (Array.isArray(curve) ? curve.map((k) => [k.t, k.v]) : curve);

/** The 20 photos on v1, `frames` each, Fit cover, zooming 2 to 1 and turning 0 to +-12 degrees over their length. */
async function buildSlideshow(t, label) {
  const p = await t.project(label);
  const files = Array.from({ length: COUNT }, (_, k) => photoFile(k));
  // Setup: the canvas is set below, so the question "Pictures and project differ" (src/store/canvasQuestionHost.ts) is answered "keep it" through the
  // module's own test seam instead of holding the editor's call until the CDP call times out.
  await t.d.eval(`import('/src/store/canvasQuestionHost.ts').then((m) => { m.__setCanvasChangeConfirmationForTests(async () => false); return 'ok'; })`);
  const t0 = performance.now();
  const lib = {};
  for (let i = 0; i < files.length; i += 5) Object.assign(lib, await importFiles(t.d, p, files.slice(i, i + 5)));
  t.time("slideshow.import.photos", performance.now() - t0, { photos: files.length });
  for (let k = 0; k < files.length; k++) {
    const at = k * SHORT;
    await place(t.d, p, lib[path.basename(files[k])], "v1", at);
    const c = v1Clips(p).find((x) => x.timeline_in === at);
    if (!c) throw new Error(`photo ${k + 1} is not on v1 at frame ${at}`);
    if (c.timeline_out !== at + SHORT) {
      await must(t.d, `trimClip(${JSON.stringify(c.id)}, { timeline_out: ${at + SHORT} })`);
      await saved(p, (cs) => cs.some((x) => x.id === c.id && x.timeline_out === at + SHORT), `photo ${k + 1} trimmed`);
    }
  }
  const clips = v1Clips(p);
  for (const [k, c] of clips.entries()) {
    await must(t.d, `setClipProperties(${JSON.stringify(c.id)}, { fit: "cover" })`);
    await keyed(t.d, c.id, SHORT, turnOf(k));
  }
  const done = await saved(p, (cs) => cs.length === COUNT && cs.every((c, k) => c.fit === "cover" && JSON.stringify(keysOf(c.transform?.scale)) === JSON.stringify([[0, 2], [SHORT - 1, 1]]) && JSON.stringify(keysOf(c.rotate)) === JSON.stringify([[0, 0], [SHORT - 1, turnOf(k)]])), "Fit cover, Scale and Rotate keys on every photo");
  t.check(`${label}: ${COUNT} photos of ${SHORT} frames on v1, each Fit cover with Scale 2 -> 1 and Rotate 0 -> +-12 keyed on its first and last frame`, done.length === COUNT, JSON.stringify(done.map((c) => [c.timeline_in, c.timeline_out])));
  await t.d.eval(`import('/src/store/canvasQuestionHost.ts').then((m) => { m.__setCanvasChangeConfirmationForTests(null); return 'ok'; })`);
  await must(t.d, "select(null)");
  return { p, ids: clips.map((c) => c.id) };
}

async function keyed(d, id, frames, turn, from = null) {
  const move = from === null ? "" : `, { fromT: ${from - 1} }`;
  if (from === null) await must(d, `setKeyframe(${JSON.stringify(id)}, "transform.scale", 0, 2)`);
  await must(d, `setKeyframe(${JSON.stringify(id)}, "transform.scale", ${frames - 1}, 1${move})`);
  if (from === null) await must(d, `setKeyframe(${JSON.stringify(id)}, "rotate", 0, 0)`);
  await must(d, `setKeyframe(${JSON.stringify(id)}, "rotate", ${frames - 1}, ${turn}${move})`);
}

async function setCanvas(t, p, width, height) {
  await must(t.d, `setCanvas({ width: ${width}, height: ${height}, fps: ${FPS} })`);
  const end = Date.now() + 20_000;
  for (;;) {
    const cv = savedTimeline(p)?.canvas ?? {};
    if (cv.width === width && cv.height === height && Number(cv.fps) === FPS) return;
    if (Date.now() > end) throw new Error(`the canvas did not become ${width}x${height}: ${JSON.stringify(cv)}`);
    await sleep(200);
  }
}

/** Each photo made `frames` long, with its last keys moved to its new last frame (from the last photo back, so nothing overlaps on the way). */
async function retime(t, p, ids, frames) {
  for (let k = ids.length - 1; k >= 0; k--) {
    await must(t.d, `moveClip(${JSON.stringify(ids[k])}, { toTimelineIn: ${k * frames} })`);
    await must(t.d, `trimClip(${JSON.stringify(ids[k])}, { timeline_out: ${k * frames + frames} })`);
    await keyed(t.d, ids[k], frames, turnOf(k), SHORT);
  }
  const done = await saved(p, (cs) => cs.length === ids.length && cs.every((c, k) => c.timeline_in === k * frames && c.timeline_out === (k + 1) * frames && JSON.stringify(keysOf(c.rotate)) === JSON.stringify([[0, 0], [frames - 1, turnOf(k)]])), `photos of ${frames} frames`);
  t.check(`the photos are ${frames} frames each now, their keys on their new last frame`, done.length === ids.length);
}

// ---- which build runs ------------------------------------------------------------------------------------------------------------------------------

/** A fingerprint of the export modules the page is served now (the transformed text the page server hands it). */
async function served(d) {
  const texts = await d.eval(`Promise.all(['/src/timeline/leanStills.ts', '/src/timeline/render.ts', '/src/timeline/exportItems.ts']
    .map((u) => fetch(u, { cache: 'no-store' }).then((r) => r.text())))`);
  return createHash("sha256").update(texts.join("\n")).digest("hex").slice(0, 12);
}

async function useBuild(t, arm, current) {
  if (!ARM_SWITCH || arm === current) return { arm: arm ?? "this build", served: await served(t.d) };
  const r = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ARM_SWITCH, arm], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`switching to ${arm}: ${(r.stderr || r.stdout).slice(-400)}`);
  t.note(`build ${arm}: ${String(r.stdout).trim().split(/\r?\n/).pop()}`);
  await sleep(1500);
  await t.d.eval("setTimeout(() => location.reload(), 50), 'ok'");
  await sleep(3000);
  await t.d.waitFor("!!window.__artdaddyTest && !!document.querySelector('[data-track-id]')", 240_000, 500);
  // The editor draws the 20 photos again after a reload: let it settle before the next export is asked for.
  await sleep(20_000);
  return { arm, served: await served(t.d) };
}

// ---- watching the app's processes -------------------------------------------------------------------------------------------------------------------

const NAMES = ["artdaddy.exe", "msedgewebview2.exe", "artdaddy-ffmpeg.exe", "artdaddy-ffprobe.exe"];

function parentOf(pid) {
  const r = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`], { encoding: "utf8", windowsHide: true });
  const n = Number(String(r.stdout).trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Every second: the app's processes (its own, its web view's, every ffmpeg and ffprobe it starts) with their working set, private bytes and Windows'
 *  own peak commit, and the PC's free memory. An ffmpeg of the app past QA_STOP private bytes is stopped by its process id. */
function treeWatch(appPid, onStop) {
  const filter = NAMES.map((n) => `Name='${n}'`).join(" OR ");
  const script =
    "$ErrorActionPreference = 'SilentlyContinue'; while ($true) { '#' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); " +
    `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { 'p|{0}|{1}|{2}|{3}|{4}|{5}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $_.WorkingSetSize, $_.PrivatePageCount, $_.PeakPageFileUsage }; ` +
    "'free|' + (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory; '.'; [Console]::Out.Flush(); Start-Sleep -Milliseconds 1000 }";
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const samples = [];
  const outside = new Map();
  const stopped = [];
  let buffer = "";
  let cur = null;
  const mine = (procs) => {
    const byPid = new Map(procs.map((x) => [x.pid, x]));
    const inTree = new Set([appPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const x of procs) {
        if (inTree.has(x.pid)) continue;
        let parent = x.ppid;
        if (!byPid.has(parent) && parent !== appPid) {
          if (!outside.has(parent)) outside.set(parent, parentOf(parent));
          parent = outside.get(parent) ?? parent;
        }
        if (inTree.has(parent)) (inTree.add(x.pid), (grew = true));
      }
    }
    return procs.filter((x) => inTree.has(x.pid));
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("#")) cur = { at: Number(line.slice(1)), procs: [], free: null };
      else if (line.startsWith("p|") && cur) {
        const [pid, ppid, name, ws, priv, peakKb] = line.slice(2).split("|");
        cur.procs.push({ pid: Number(pid), ppid: Number(ppid), name, ws: Number(ws), priv: Number(priv), peak: Number(peakKb) * 1024 });
      } else if (line.startsWith("free|") && cur) cur.free = Number(line.slice(5)) * 1024;
      else if (line === "." && cur) {
        const procs = mine(cur.procs);
        for (const x of procs)
          if (x.name === "artdaddy-ffmpeg.exe" && x.priv > QA_STOP && !stopped.some((s) => s.pid === x.pid)) {
            spawnSync("powershell", ["-NoProfile", "-Command", `Stop-Process -Id ${x.pid} -Force`], { windowsHide: true });
            stopped.push({ pid: x.pid, priv: x.priv, at: cur.at });
            onStop?.(x);
          }
        samples.push({ at: cur.at, free: cur.free, procs });
        cur = null;
      }
    }
  });
  return {
    stop() {
      child.kill();
      const sum = (s, f, pick) => s.procs.filter(f).reduce((n, x) => n + x[pick], 0);
      const isFf = (x) => /^artdaddy-ff(mpeg|probe)\.exe$/.test(x.name);
      const isWeb = (x) => x.name === "msedgewebview2.exe";
      const isApp = (x) => x.name === "artdaddy.exe";
      const peakOf = (f, pick) => Math.max(0, ...samples.map((s) => sum(s, f, pick)));
      const ffPeaks = new Map();
      for (const s of samples) for (const x of s.procs) if (x.name === "artdaddy-ffmpeg.exe") ffPeaks.set(x.pid, Math.max(ffPeaks.get(x.pid) ?? 0, x.peak, x.priv));
      return {
        samples: samples.length,
        totalPrivate: peakOf(() => true, "priv"),
        totalWorkingSet: peakOf(() => true, "ws"),
        appPrivate: peakOf(isApp, "priv"),
        webviewPrivate: peakOf(isWeb, "priv"),
        ffmpegPrivate: peakOf(isFf, "priv"),
        ffmpegWorkingSet: peakOf(isFf, "ws"),
        ffmpegPeakCommit: Math.max(0, ...ffPeaks.values()),
        ffmpegProcesses: ffPeaks.size,
        freeMin: Math.min(...samples.map((s) => s.free ?? Infinity)),
        stoppedByQa: stopped,
        series: samples.map((s) => ({ at: s.at, free: s.free, total: sum(s, () => true, "priv"), ffmpeg: sum(s, isFf, "priv"), web: sum(s, isWeb, "priv"), app: sum(s, isApp, "priv") })),
      };
    },
  };
}

/** The live export ffmpeg of the app: how many inputs it reads, and how many of them it reads with `-loop 1` (a picture read again for every frame). */
function liveInputs(appPid) {
  const r = spawnSync("powershell", ["-NoProfile", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name='artdaddy-ffmpeg.exe'\" | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; parent = $_.ParentProcessId; cmd = $_.CommandLine } } | ConvertTo-Json -Compress"],
    { encoding: "utf8", windowsHide: true, maxBuffer: 64 * MiB });
  let list = [];
  try {
    const parsed = JSON.parse(r.stdout || "[]");
    list = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    list = [];
  }
  return list
    .filter((x) => (x.parent === appPid || parentOf(x.parent) === appPid) && /-progress/.test(String(x.cmd)) && /filter_complex/.test(String(x.cmd)))
    .map((x) => {
      const cmd = String(x.cmd);
      return { pid: x.pid, inputs: (cmd.match(/ -i /g) ?? []).length, looped: (cmd.match(/-loop 1 /g) ?? []).length, ffv1: /-c:v ffv1/.test(cmd), length: cmd.length };
    });
}

// ---- one export, timed and watched ----------------------------------------------------------------------------------------------------------------

/** The question an export can ask before it starts (07-prompts.mjs reads it the same way): its title, words, facts and buttons, or null. */
const QUESTION = "[data-export-question] [role=dialog]";
const QUESTION_NOW = `(() => { const q = document.querySelector('${QUESTION}'); if (!q) return null; const facts = {};
  for (const dt of q.querySelectorAll('dt')) facts[dt.innerText.trim()] = dt.nextElementSibling?.innerText.trim() ?? '';
  return { title: q.getAttribute('aria-label'), text: q.innerText.replace(/\\s+/g, ' ').trim().slice(0, 600), facts,
    buttons: [...q.querySelectorAll('button')].map((b) => b.innerText.trim()).filter(Boolean) }; })()`;

/** A question shown within `ms` of Save: recorded and answered as a person who wants the file does. */
async function answerIfAsked(t, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const q = await t.d.eval(QUESTION_NOW).catch(() => null);
    if (q) {
      const pick = q.buttons.includes("Start anyway") ? "Start anyway" : q.buttons.includes("Continue") ? "Continue" : q.buttons[0];
      if (pick) await t.d.clickText(pick, { sel: `${QUESTION} button` });
      return q;
    }
    if (/%/.test((await dialogState(t.d)).status ?? "")) return null;
    await sleep(250);
  }
  return null;
}

/** Press Export and answer Save As, patiently: with 20 big photos on the timeline the page can take minutes to show the dialog (a wait the person feels,
 *  measured here as press-to-Save). Resolves once Save is pressed. */
async function patientExport(t, file, { overwrite = false } = {}) {
  const pressed = performance.now();
  const before = await dialogState(t.d).catch(() => null);
  await pressInDialog(t.d, "Export");
  const asked = [];
  let last = null;
  while (performance.now() - pressed < 300_000) {
    const answer = saveAs(t.pid, file, { overwrite, timeoutMs: 4000 });
    if (answer.ok) {
      const savedAt = performance.now();
      if (asked.length) t.note(`before Save As it asked: ${JSON.stringify(asked.map((q) => [q.title, q.facts]))}`);
      return { savedAt, pressToSaveMs: Math.round(savedAt - pressed) };
    }
    // A question the export puts before Save As: recorded and answered as a person who wants the file does.
    const q = await t.d.eval(QUESTION_NOW).catch(() => null);
    if (q) {
      asked.push(q);
      const pick = q.buttons.includes("Start anyway") ? "Start anyway" : q.buttons.includes("Continue") ? "Continue" : q.buttons[0];
      if (pick) await t.d.clickText(pick, { sel: `${QUESTION} button` }).catch(() => {});
      continue;
    }
    last = await dialogState(t.d).catch((e) => ({ unreadable: String(e) }));
  }
  await t.shot(`no-save-as-${Date.now()}`).catch(() => {});
  const brief = (s) => JSON.stringify(s && { open: s.open, status: s.status, error: s.error, buttons: s.buttons, queue: s.queue }).slice(0, 700);
  throw new Error(`Save As did not appear within 300 s of Export; asked ${JSON.stringify(asked.map((q) => q.title))}; the dialog before ${brief(before)}, last ${brief(last)}`);
}

/** The same encoder decision for every export: no export history (the estimate would move a later export onto another route), the chip set aside. */
function coldStart(t, engine) {
  return t.d.eval(`(() => { localStorage.removeItem('artdaddy-export-calibration-v4'); localStorage.setItem('artdaddy.chipPref.v1', 'off');
    const ex = window.__artdaddyTest.exportJob; ex.setState({ calibrations: [] }); ex.getState().setEngine(${JSON.stringify(engine)}); return ex.getState().engine; })()`);
}

async function exportOnce(t, { label, cfg, arm, served: fingerprint, file, cancelAfterFirstMs = null, limitMs = 30 * 60_000 }) {
  const quiet = await t.waitQuiet();
  const machine = await t.machine();
  t.note(`${label} (${arm}): PC ${quiet.quiet ? "quiet" : "NOT quiet"}: ${quiet.said}; ${machine}`);
  await coldStart(t, cfg.engine);

  const watch = treeWatch(t.pid, (x) => t.note(`${label}: QA stopped ffmpeg ${x.pid} at ${gib(x.priv)} private`));
  await sleep(2000);
  await openExportDialog(t.d);
  const resolution = await t.d.eval(`document.querySelector('[aria-label="export video"] select[aria-label="resolution"]')?.value ?? null`);
  if (resolution !== null && resolution !== "source") await t.d.select('[aria-label="export video"] select[aria-label="resolution"]', "source");
  const { savedAt, pressToSaveMs } = await patientExport(t, file, { overwrite: existsSync(file) });
  const said = [];
  const asked = [];
  let asking = false;
  let firstPicture = null;
  let rendering = null;
  let inputs = null;
  let cancelled = false;
  let end;
  let mem;
  try {
    end = await waitForEnd(t.d, {
      ms: limitMs,
      every: 500,
      onSample: (s) => {
        const at = performance.now() - savedAt;
        // A question before the start (free memory or room for the file): recorded, and answered as a person who wants the file does.
        if (!asking) {
          asking = true;
          t.d
            .eval(QUESTION_NOW)
            .then(async (q) => {
              if (!q) return;
              asked.push({ at: Math.round(at), ...q });
              const pick = q.buttons.includes("Start anyway") ? "Start anyway" : q.buttons.includes("Continue") ? "Continue" : q.buttons[0];
              if (pick) await t.d.clickText(pick, { sel: `${QUESTION} button` });
              await sleep(500);
            })
            .catch(() => {})
            .finally(() => (asking = false));
        }
        const stage = (s.status ?? "").replace(/\s*Â·?\s*\d+%/, "");
        if (stage && said.at(-1)?.stage !== stage) said.push({ at: Math.round(at), stage });
        const percent = Number(/(\d+)%/.exec(s.status ?? "")?.[1] ?? NaN);
        if (rendering === null && /^(Rendering|Encoding)/.test(s.status ?? "")) rendering = at;
        if (firstPicture === null && ((Number.isFinite(percent) && percent >= 1) || (typeof s.bar === "number" && s.bar > 0))) firstPicture = at;
        if (inputs === null && at > 8000) {
          const live = liveInputs(t.pid);
          if (live.length) inputs = live;
        }
        if (!cancelled && cancelAfterFirstMs !== null && firstPicture !== null && at - firstPicture > cancelAfterFirstMs && s.buttons?.includes("Cancel render")) {
          cancelled = true;
          pressInDialog(t.d, "Cancel render").catch(() => {});
        }
      },
    });
  } catch (e) {
    // Past the limit: stopped as a person would, and said.
    t.note(`${label} (${arm}): ${String(e?.message ?? e).slice(0, 200)}; cancelling`);
    await pressInDialog(t.d, "Cancel render").catch(() => {});
    end = await waitForEnd(t.d, { ms: 120_000, every: 500 }).catch(() => ({ status: "unknown", all: "" }));
    cancelled = true;
  } finally {
    await sleep(3000);
    mem = watch.stop();
  }
  const total = performance.now() - savedAt;
  const card = await cardState(t.d);
  const row = {
    label,
    config: cfg.name,
    arm,
    served: fingerprint,
    status: end.status,
    cancelledByQa: cancelled,
    pressToSaveMs,
    saveToFirstPictureMs: firstPicture === null ? null : Math.round(firstPicture),
    saveToRenderingMs: rendering === null ? null : Math.round(rendering),
    saveToEndMs: Math.round(total),
    stages: said,
    asked,
    inputs,
    error: end.error ?? null,
    details: end.details ? String(end.details).slice(0, 1200) : null,
    card: card?.text ?? null,
    memory: { ...mem, series: undefined },
    quiet: quiet.quiet,
    machine,
    at: new Date().toISOString(),
  };
  writeFileSync(path.join(t.dir, `${label}.${arm}.memory.json`), JSON.stringify(mem.series));
  appendFileSync(path.join(t.dir, "slideshow.jsonl"), `${JSON.stringify(row)}\n`);
  t.note(
    `${label} (${arm}, ${fingerprint}): ${end.status}${cancelled ? " (cancelled by QA)" : ""}; Export to Save ${(pressToSaveMs / 1000).toFixed(1)} s; first picture ${firstPicture === null ? "never" : `${(firstPicture / 1000).toFixed(1)} s`}, end ${(total / 1000).toFixed(1)} s; ` +
      `memory peak: all ${gib(mem.totalPrivate)} private (${gib(mem.totalWorkingSet)} working set), app ${gib(mem.appPrivate)}, web view ${gib(mem.webviewPrivate)}, ffmpeg ${gib(mem.ffmpegPrivate)} private / ${gib(mem.ffmpegPeakCommit)} peak commit (${mem.ffmpegProcesses} processes); PC free at least ${gib(mem.freeMin)}; ` +
      `inputs ${JSON.stringify(inputs)}; asked ${JSON.stringify(asked.map((q) => [q.title, q.facts]))}; stages ${said.map((x) => `${(x.at / 1000).toFixed(1)} s ${x.stage}`).join(" â†’ ")}${end.error ? `; error: ${end.error}` : ""}`,
  );
  t.check(`${label} (${arm}): QA never had to stop an ffmpeg of the app (none passed 12 GB)`, mem.stoppedByQa.length === 0, JSON.stringify(mem.stoppedByQa));
  t.check(`${label} (${arm}): the PC kept at least 2 GiB free`, mem.freeMin >= 2 * GiB, gib(mem.freeMin));
  if (end.status === "Done") t.check(`${label} (${arm}): the card says it was exported`, (card?.text ?? "").includes(path.basename(file)), card?.text ?? "no card");
  if (end.status === "Failed") t.check(`${label} (${arm}): the failure says why in plain words`, !!end.error && !/undefined|\[object/i.test(end.error), end.error ?? "");
  t.time(`slideshow.${label}.${arm}.save-to-end`, total, { status: end.status, firstPictureMs: row.saveToFirstPictureMs, peakPrivate: mem.totalPrivate, ffmpegPeakCommit: mem.ffmpegPeakCommit, quiet: quiet.quiet });
  if (end.status === "Done") {
    record(`export: 20-photo slideshow ${label}, Save to done (dev build, ${arm})`, total);
    if (firstPicture !== null) record(`export: 20-photo slideshow ${label}, Save to the first picture (dev build, ${arm})`, firstPicture);
  }
  if ((await dialogState(t.d)).open) await pressInDialog(t.d, "Close").catch(() => t.d.key("Escape"));
  return row;
}

/** The delivered file, judged: its picture, its length, every frame, a photo in its middle. */
function judgeFile(t, label, file, { width, height, seconds }) {
  const info = probe(file);
  t.check(`${label}: the file is ${width}x${height} H.264 at ${FPS} fps`, info.video?.width === width && info.video?.height === height && info.video?.codec === "h264" && near(info.video?.fps ?? 0, FPS, 0.01), JSON.stringify(info.video));
  t.check(`${label}: its length is the slideshow's ${seconds} s plus the end card`, near(info.duration, seconds + endCardSeconds(width, height), 0.3), `${info.duration} s`);
  const decoded = decodesCleanly(file);
  t.check(`${label}: every frame decodes without an error`, decoded.ok, decoded.errors);
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-ss", String(seconds / 2), "-i", file, "-frames:v", "1", "-vf", "scale=32:18:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { windowsHide: true, maxBuffer: 16 * MiB });
  const px = r.stdout ?? Buffer.alloc(0);
  let lo = 255;
  let hi = 0;
  for (const v of px) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
  t.check(`${label}: a photo is in its middle (the test card's colours, not a flat frame)`, px.length === 32 * 18 * 3 && hi - lo > 80, `levels ${lo}..${hi}`);
  return info;
}

// ---- what a run leaves on disk ------------------------------------------------------------------------------------------------------------------------

function sizeOf(dir) {
  if (!existsSync(dir)) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p);
      else
        try {
          bytes += statSync(p).size;
          files++;
        } catch {
          /* gone meanwhile */
        }
    }
  };
  walk(dir);
  return { bytes, files };
}

function diskState(project, out) {
  const temp = process.env.TEMP ?? "";
  return {
    identity: sizeOf(path.join(process.env.LOCALAPPDATA ?? "", IDENTIFIER)),
    project: sizeOf(project.dir),
    out: sizeOf(out),
    partials: partialsIn(out),
    temp: existsSync(temp) ? readdirSync(temp) : [],
  };
}

const grew = (a, b) => ({ bytes: b.bytes - a.bytes, files: b.files - a.files });

// ---- the scenario -------------------------------------------------------------------------------------------------------------------------------

export const scenarios = [
  {
    name: "photo-slideshow",
    group: "slideshow",
    named: true,
    async run(t) {
      const out = outDir(t);
      const order = ARM_ORDER.length ? ARM_ORDER : [null];
      t.note(`configurations ${WANT.join(", ")}; builds in the order ${order.map((a) => a ?? "this build").join(", ")}${ARM_SWITCH ? "" : " (no switch: this build only)"}; ${COUNT} photos of ${SHORT} frames (set ${SET})`);
      const { p, ids } = await buildSlideshow(t, "photo slideshow");
      let arm = null;
      let n = 0;
      const rows = {};
      const go = async (cfg, a, opts = {}) => {
        const b = await useBuild(t, a, arm);
        arm = a;
        const file = path.join(out, `${cfg.name}.${++n}.${a ?? "this"}.mp4`);
        const row = await exportOnce(t, { label: cfg.name, cfg, arm: a ?? "this build", served: b.served, file, ...opts });
        (rows[cfg.name] ??= []).push({ ...row, file });
        return { row, file };
      };

      if (WANT.includes("hd")) {
        await setCanvas(t, p, 1920, 1080);
        const cfg = { name: "hd", engine: "auto" };
        for (const a of order) {
          const { row, file } = await go(cfg, a);
          if (row.status === "Done") judgeFile(t, `hd (${a ?? "this build"})`, file, { width: 1920, height: 1080, seconds: (COUNT * SHORT) / FPS });
          finished(t, `hd (${a ?? "this build"}): the export finished`, row.status === "Done", `${row.status}${row.error ? `: ${row.error}` : ""}`, COUNT >= 20);
        }
        const done = (rows.hd ?? []).filter((r) => r.status === "Done");
        if (done.length > 1) {
          const hashes = await Promise.all(done.map((r) => sha256(r.file)));
          t.note(`hd: delivered files ${done.map((r, i) => `${r.arm} ${hashes[i].slice(0, 12)}`).join(", ")}`);
          t.check("hd: every build delivered the same bytes (the picture did not change)", new Set(hashes).size === 1, hashes.map((h) => h.slice(0, 12)).join(" "));
        }
      }

      if (WANT.includes("again")) {
        const a = ARM_ORDER[1] ?? ARM_ORDER[0] ?? null;
        await setCanvas(t, p, 1920, 1080);
        const b = await useBuild(t, a, arm);
        arm = a;
        const file = path.join(out, "again.mp4");
        const before = diskState(p, out);
        const states = [];
        for (const round of [1, 2]) {
          await coldStart(t, "auto");
          const previous = existsSync(file) ? await sha256(file) : null;
          await openExportDialog(t.d);
          const { savedAt } = await patientExport(t, file, { overwrite: previous !== null });
          const q = await answerIfAsked(t);
          if (q) t.note(`again, round ${round}: it asked "${q.title}" (${JSON.stringify(q.facts)}) and was answered`);
          // A quarter of the way, or its end if it ends first (a memory stop before the first picture): then there is nothing to cancel midway.
          const reached = await t.d.waitFor(
            `(() => { const s = (document.querySelector('[aria-label="export video"] [data-testid=export-status]')?.innerText ?? '').trim();
              const m = /(\\d+)%/.exec(s); if (m && Number(m[1]) >= 25) return 'at:' + s; return /^(Done|Failed|Cancelled)$/.test(s) ? 'end:' + s : null; })()`,
            20 * 60_000,
            150,
          );
          if (reached.startsWith("end:")) {
            const s = await dialogState(t.d);
            t.check(`again, round ${round}: the export got a quarter of the way, so it could be cancelled midway`, false, `${reached.slice(4)}${s.error ? `: ${s.error}` : ""}`);
            await pressInDialog(t.d, "Close").catch(() => t.d.key("Escape"));
            break;
          }
          const atCancel = reached.slice(3);
          const c0 = performance.now();
          await pressInDialog(t.d, "Cancel render");
          const end = await waitForEnd(t.d, { ms: 120_000, every: 250 });
          const toCancelled = performance.now() - c0;
          let gone = null;
          for (let i = 0; i < 120 && gone === null; i++) {
            if (!liveInputs(t.pid).length) gone = performance.now() - c0;
            else await sleep(250);
          }
          t.time(`slideshow.again.round${round}.cancel-to-ffmpeg-stopped`, gone ?? 30_000, { saidAtCancel: atCancel, sinceSaveMs: Math.round(c0 - savedAt) });
          t.check(`again, round ${round}: Cancel at "${atCancel}" ends it as Cancelled`, end.status === "Cancelled" && !end.saved, end.all?.slice(0, 200));
          t.check(`again, round ${round}: its ffmpeg stopped within 10 s of Cancel`, gone !== null && gone < 10_000, `${gone === null ? "still running" : `${Math.round(gone)} ms`} (dialog said Cancelled after ${Math.round(toCancelled)} ms)`);
          await pressInDialog(t.d, "Close").catch(() => t.d.key("Escape"));
          await sleep(3000);
          const cancelled = diskState(p, out);
          t.check(`again, round ${round}: after Cancel no partial is left beside the destination`, cancelled.partials.length === 0, cancelled.partials.join(", "));
          if (round === 1) t.check("again, round 1: after Cancel no file was written at that name", !existsSync(file));
          else t.check("again, round 2: the file the first round delivered is untouched by the cancelled export", existsSync(file) && (await sha256(file)) === previous);
          const row = await exportOnce(t, { label: `again-${round}`, cfg: { name: "again", engine: "auto" }, arm: a ?? "this build", served: b.served, file });
          t.check(`again, round ${round}: the export after Cancel finished`, row.status === "Done", `${row.status}${row.error ? `: ${row.error}` : ""}`);
          if (row.status === "Done") judgeFile(t, `again, round ${round}`, file, { width: 1920, height: 1080, seconds: (COUNT * SHORT) / FPS });
          await sleep(3000);
          states.push({ cancelled, done: diskState(p, out) });
        }
        if (states.length < 2) {
          t.note(`again: ${states.length} of 2 rounds ran to their export; the disk is not compared`);
        } else {
          const [one, two] = states;
          // What other programs on the PC leave in TEMP meanwhile is not the app's: Python's tempfile names (tmp + 8 characters) are counted apart.
          const fresh = two.done.temp.filter((n) => !before.temp.includes(n));
          const python = fresh.filter((n) => /^tmp[a-z0-9_]{8}$/.test(n));
          const newTemp = fresh.filter((n) => !python.includes(n));
          if (python.length) t.note(`again: TEMP also gained ${python.join(", ")} (Python's tempfile names: another program's, not the app's)`);
          t.note(`again: disk before ${JSON.stringify({ identity: before.identity, project: before.project })}; round 1 done ${JSON.stringify({ identity: one.done.identity, project: one.done.project, out: one.done.out })}; round 2 done ${JSON.stringify({ identity: two.done.identity, project: two.done.project, out: two.done.out })}; new entries in TEMP: ${newTemp.join(", ") || "none"}`);
          const scratch = grew(one.done.identity, two.done.identity);
          t.check("again: the app's own folder (the export journal and scratch) does not grow from one cancelled-and-repeated export to the next (within 1 MiB)", scratch.bytes <= MiB, JSON.stringify(scratch));
          const proj = grew(one.done.project, two.done.project);
          t.check("again: the project's folder does not grow from one cancelled-and-repeated export to the next (within 1 MiB)", proj.bytes <= MiB, JSON.stringify(proj));
          t.check("again: the destination folder holds only the delivered file, no copy and no partial", two.done.out.files === one.done.out.files && two.done.partials.length === 0, JSON.stringify(two.done.out));
          t.check("again: no new temporary file or folder is left in TEMP", newTemp.length === 0, newTemp.join(", "));
        }
      }

      for (const cfg of [
        { name: "uhd", engine: "auto" },
        { name: "uhd-std", engine: "file-sequence-v1" },
      ].filter((c) => WANT.includes(c.name))) {
        await setCanvas(t, p, 3840, 2160);
        for (const a of order.length > 1 ? [order[0], order[1]] : order) {
          const { row, file } = await go(cfg, a, { limitMs: 25 * 60_000 });
          if (row.status === "Done") judgeFile(t, `${cfg.name} (${a ?? "this build"})`, file, { width: 3840, height: 2160, seconds: (COUNT * SHORT) / FPS });
          finished(t, `${cfg.name} (${a ?? "this build"}): the export finished`, row.status === "Done", `${row.status}${row.error ? `: ${row.error}` : ""}`, COUNT >= 10);
        }
      }

      if (WANT.includes("uhd-long")) {
        await setCanvas(t, p, 3840, 2160);
        await retime(t, p, ids, LONG);
        const cfg = { name: "uhd-long", engine: "auto" };
        for (const a of order) await go(cfg, a, { cancelAfterFirstMs: 120_000, limitMs: 40 * 60_000 });
      }
    },
  },
];

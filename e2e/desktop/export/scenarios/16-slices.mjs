// The streamed export's slices (art-daddy/backlog#474, art-daddy/artdaddy#148) in the REAL app: a streamed export's producers cut their
// lossless ffv1 intermediate into slices and encode them on as many threads, a final the graphics chip encodes reads it on as many threads,
// and a final x264 encodes reads it on one. The pictures must not change with the count, and a stop at the memory cap must start the export
// again on today's lean command (4 slices, the read on one thread). What a build must do is read from its own source (render.ts
// INTERMEDIATE_SLICES), so the same scenarios judge any build, and two builds are compared run against run on the delivered files.
// Every scenario exports through the app (the Export dialog, or the MCP door's clip_ids for a section), answers the app's own questions
// (Continue, never Start anyway: art-daddy/backlog#501), and judges the delivered file, the live command lines (every producer's -slices and
// ffv1 threads, the final's read threads and encoder) and the memory of the export's processes:
//   - s8-vertical, s8-1080p, s8-4k: one project each (a vertical 1080x1920 mix of 40 cuts, music, a title, captions, a crossfade and
//     effects; its 1920x1080 twin; the 4K cuts of b474-4k-cuts), exported on the processor (the dialog's Graphics chip switch Off,
//     artdaddy.chipPref.v1) and on the chip (its test for the size remembered first). Every file is branded (the stand-in server).
//   - s8-section: the 4K project's second clip exported on its own over MCP (clip_ids), on the processor and on the chip.
//   - s8-cancel: Cancel while the chip export of the 4K project runs (its final has read for 15 s); then the same export again.
//   - s8-chip-over-cap, s8-x264-over-cap, s8-unsliced-over-cap: the app's own watcher stops attempt 1 (memorySqueeze.mjs, as
//     15-memory-retry.mjs does): a chip export starts again once on the lean command (4 slices, the read on one thread) and delivers the
//     same file; an x264 export does the same where this build cuts more than 4 slices or runs its x264 on more threads than today's 2 at
//     4K (art-daddy/backlog#596, the normal setting only, as the faster one keeps 2: then the same frames, its size within 2%, as x264's
//     bytes follow its thread count; it has nothing leaner where it cuts 4 on 2); a 6K export, whose intermediate is not sliced and whose
//     x264 runs 2 threads either way, is not started again into the same command.
//   - s8-smallpc (named): the 4K chip export with the app, and every ffmpeg it starts, held to 4 logical processors (process affinity).
//   - s8-l10, s8-long (named, long): ten minutes of vertical video in 180 cuts with music (b474-l10-timed's project), and a project folder
//     ARTDADDY_QA_S8_LONG names (internals/timeline.json and library.json, its media found by file name in ARTDADDY_QA_STREAMED_MEDIA), on
//     the chip, with the app's whole tree sampled.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs s8-vertical,s8-1080p,s8-4k,s8-section,s8-cancel,s8-chip-over-cap,s8-x264-over-cap,s8-unsliced-over-cap
//   node --experimental-websocket e2e/desktop/export/run.mjs s8-smallpc        (ARTDADDY_QA_QUIET_WAIT_MIN=0: one look at the PC, no wait)
//   node --experimental-websocket e2e/desktop/export/run.mjs s8-l10
//
// Media: ARTDADDY_QA_STREAMED_MEDIA as 14-streamed-read.mjs reads it (`*4k*.mp4`, `vert*.mp4`, `music*.m4a`), and `hd*.mp4` (a
// 1920x1080 clip of 180 s or more); stand-ins otherwise. ARTDADDY_QA_L10_SPANS as b474-l10-timed reads it. ARTDADDY_QA_S8_LEDGER names a
// file that gets one JSON line per export (the build, its commands, files and memory), so two builds' runs can be compared.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { PAGE_ROOT } from "../app.mjs";
import { pressInDialog } from "../journey.mjs";
import { busyClip, decodesCleanly, ffprobe, probe, sha256 } from "../media.mjs";
import { outDir } from "./01-dialog.mjs";
import { addClips, chipKnown, clipsOn, fixtures, fourKProject, importLinked, judged, mcp, savedClips } from "./14-streamed-read.mjs";
import { afterRestart, calibrations, clipExport, noForeignEncoders, normalized, nothingLeft, sameAsReference, shared, stopLines, watchedRetry } from "./15-memory-retry.mjs";

// The words of 15-memory-retry.mjs (the app's own), for the memory stops below.
const GAP_WORDS = "Starting again on a gentler setting";
const AFTER_WORDS =
  "Started again on a gentler setting because your PC ran short of memory. It may take longer; your export settings are kept.";
/** Today's lean command (every streamed export before art-daddy/artdaddy#148): the producers cut 4 slices on as many ffv1 threads. A lean
 *  restart runs exactly that (#148's first head kept the faster 8 there). */
const STAGING_LEAN_SLICES = 4;

const MiB = 2 ** 20;
const GiB = 2 ** 30;
const mib = (b) => (typeof b === "number" && Number.isFinite(b) ? Math.round((b / MiB) * 10) / 10 : null);
const MEDIA = process.env.ARTDADDY_QA_STREAMED_MEDIA || "";
const LEDGER = process.env.ARTDADDY_QA_S8_LEDGER || "";
const CHIP_PREF = "artdaddy.chipPref.v1";
const LONG_PROJECT = process.env.ARTDADDY_QA_S8_LONG || "";
/** The 4 logical processors s8-smallpc holds the app to (8-11: two cores with both their threads, a 2-core 4-thread laptop). */
const SMALL_MASK = Number(process.env.ARTDADDY_QA_S8_MASK || 0xf00);

/** The medium of ARTDADDY_QA_STREAMED_MEDIA whose name matches `pattern`, or null. */
function mediaFile(pattern) {
  if (!MEDIA || !existsSync(MEDIA)) return null;
  const name = readdirSync(MEDIA).find((n) => pattern.test(n));
  return name ? path.join(MEDIA, name) : null;
}

/** The media of these projects: 14-streamed-read.mjs's (4K, vertical, music) and a 1920x1080 clip, stand-ins where ARTDADDY_QA_STREAMED_MEDIA
 *  names none; `byName` for a project folder's own media. */
function sources(t) {
  const dir = path.join(path.dirname(t.dir), "..", "fixtures");
  return {
    ...fixtures(t),
    hd: () => mediaFile(/^hd.*\.mp4$/i) ?? busyClip(dir, { seconds: 180, width: 1920, height: 1080 }),
    byName: (name) => {
      const file = MEDIA ? path.join(MEDIA, name) : null;
      if (!file || !existsSync(file)) throw new Error(`${name} is not in ARTDADDY_QA_STREAMED_MEDIA (${MEDIA || "unset"})`);
      return file;
    },
  };
}

function git(...args) {
  return spawnSync("git", ["-C", PAGE_ROOT, ...args], { encoding: "utf8" }).stdout.trim();
}
const HEAD = git("rev-parse", "HEAD");

/** The slice count this build's own source declares (src/timeline/render.ts INTERMEDIATE_SLICES): what its producers must use. */
function declaredSlices() {
  const src = readFileSync(path.join(PAGE_ROOT, "src", "timeline", "render.ts"), "utf8");
  return Number(/const INTERMEDIATE_SLICES = (\d+);/.exec(src)?.[1] ?? NaN);
}

/** The threads this build's streamed final x264 runs on for a picture of `width`x`height`, read from its own source (src/timeline/exportOptions.ts
 *  `finalEncoderPolicy`): `normal`, STREAMED_X264_THREADS up to STREAMED_X264_MAX_PIXELS at the normal setting (art-daddy/backlog#596), and
 *  `frugal`, the lean command's: today's one up to 1080p and two above, which is also the normal count of the faster setting (`faster`: x264's
 *  veryfast, which gained nothing from more threads) and of a build that declares neither. */
function x264ThreadsFor({ width, height }, faster = false) {
  const pixels = width * height;
  const frugal = pixels > 1920 * 1080 ? 2 : 1;
  const src = readFileSync(path.join(PAGE_ROOT, "src", "timeline", "exportOptions.ts"), "utf8");
  const threads = /export const STREAMED_X264_THREADS = (\d+);/.exec(src);
  const max = /export const STREAMED_X264_MAX_PIXELS = (\d+) \* (\d+);/.exec(src);
  return { normal: !faster && threads && max && pixels <= Number(max[1]) * Number(max[2]) ? Number(threads[1]) : frugal, frugal };
}

/** The final x264's own thread count from its command line (the flag after `-c:v libx264`; the read's comes before its input), or null. */
function x264Threads(cmd) {
  const m = /-c:v\s+"?libx264"?(?:\s+\S+)*?\s+-threads:v\s+"?(\d+)/.exec(String(cmd ?? ""));
  return m ? Number(m[1]) : null;
}

/** Whether the final x264 runs the faster setting (x264's veryfast) by its command line. */
function fasterX264(cmd) {
  return /-c:v\s+"?libx264"?(?:\s+\S+)*?\s+-preset\s+"?veryfast/.test(String(cmd ?? ""));
}

/** An x264 file made on another thread count than its reference: x264 splits each frame among its threads, so its bytes cannot be the
 *  reference's. As many frames, and its size within 2% of the reference's (art-daddy/backlog#596: within 0.05% where it was measured). */
function likeReference(t, how, got, key) {
  const ref = shared.ref[key];
  if (!ref) return t.notRun(`${how}: no ${key} reference in this run`);
  t.check(`${how}: as many frames as the ${key} export of the same project`, got.frames === ref.frames, `${got.frames} vs ${ref.frames}`);
  const off = Math.abs(got.bytes - ref.bytes) / ref.bytes;
  t.check(`${how}: its size within 2% of the ${key} export's (x264 on another thread count)`, off <= 0.02, `${got.bytes} vs ${ref.bytes} bytes (${(off * 100).toFixed(3)}%)`);
  return { sha: got.sha256, sizeOff: off };
}

function keepS8(t, name, value) {
  const file = path.join(t.dir, "s8.json");
  let all = {};
  try {
    all = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* first */
  }
  all[name] = value;
  writeFileSync(file, JSON.stringify(all, null, 2));
}

/** One line per export in the ledger, for the comparison of the two builds. */
function ledger(entry) {
  if (!LEDGER) return;
  mkdirSync(path.dirname(LEDGER), { recursive: true });
  appendFileSync(LEDGER, `${JSON.stringify({ at: new Date().toISOString(), head: HEAD, declaredSlices: declaredSlices(), ...entry })}\n`);
}

/** What one watched export ran: its finals and its producers (from their own command lines), its memory, the app's own record. */
export function summary(run) {
  const prods = (run.helpers ?? []).filter((h) => h.role === "producer");
  const newCals = Array.isArray(run.calibrationsAfter) && Array.isArray(run.calibrationsBefore) ? run.calibrationsAfter.slice(run.calibrationsBefore.length) : [];
  return {
    status: run.status,
    saveToEndMs: run.saveToEndMs ?? null,
    finals: (run.finals ?? []).map((f) => ({ n: f.n, pid: f.pid, encoder: f.encoder, readThreads: f.readThreads, firstAt: f.firstAt, lastAt: f.lastAt ?? null })),
    producers: prods.map((h) => ({ pid: h.pid, firstAt: h.firstAt, slices: h.slices, encodeThreads: h.encodeThreads })),
    sound: (run.helpers ?? []).filter((h) => h.role === "sound").length,
    memory: run.memory,
    freeAtSaveMiB: run.freeAtSaveMiB ?? null,
    capMiB: run.freeAtSaveMiB ? mib(Math.min(Math.max(((run.freeAtSaveMiB * MiB) / 4) * 3, 3.5 * GiB), 8 * GiB)) : null,
    questions: run.questions ?? [],
    encodersGoneMs: run.encodersGoneMs ?? null,
    partials: run.partials ?? [],
    appOwn: newCals.at(-1) ?? null,
  };
}

/** The checks every export here gets on what it ran (whatever the build): one final on the asked encoder, every producer on the
 *  build's declared slices with as many ffv1 threads, and the final's read on those slices on the chip and on one thread for x264. */
export function checkCommands(t, label, run, { chip, sliced = true, branded = null }) {
  const s = summary(run);
  const want = declaredSlices();
  const finalCmd = String(run.finals?.[0]?.cmd ?? "");
  s.branded = { watermark: /watermark-\w+\.png/.test(finalCmd), endCard: /endcard-\w+\.mp4/.test(finalCmd) };
  if (branded !== null)
    t.check(`${label}: ${branded ? "branded: the final lays the watermark and joins the end card" : "not branded"}`, s.branded.watermark === branded && s.branded.endCard === branded, JSON.stringify(s.branded));
  t.check(`${label}: one final, on ${chip ? "the graphics chip" : "libx264"}`, s.finals.length === 1 && (chip ? /_(amf|nvenc|qsv)$/.test(s.finals[0]?.encoder ?? "") : /^libx264/.test(s.finals[0]?.encoder ?? "")), JSON.stringify(s.finals.map((f) => [f.encoder, f.readThreads])));
  t.check(`${label}: it streamed (at least one producer writing the lossless intermediate)`, s.producers.length >= 1, `${s.producers.length} producer(s)`);
  if (sliced)
    t.check(`${label}: every producer cuts its intermediate into this build's ${want} slices and encodes them on as many threads`, s.producers.length >= 1 && s.producers.every((p) => p.slices === want && p.encodeThreads === want), JSON.stringify(s.producers.map((p) => [p.slices, p.encodeThreads])));
  const read = s.finals[0]?.readThreads ?? null;
  if (chip) t.check(`${label}: the chip's final reads the intermediate on as many threads as the slices (${sliced ? want : 1})`, read === (sliced ? want : 1), String(read));
  else t.check(`${label}: the x264 final reads the intermediate on one thread`, read === 1, String(read));
  return s;
}

function chipPref(t, off) {
  return t.d.eval(off ? `localStorage.setItem('${CHIP_PREF}', 'off'), localStorage.getItem('${CHIP_PREF}')` : `localStorage.removeItem('${CHIP_PREF}'), localStorage.getItem('${CHIP_PREF}')`);
}

/** One export of the open project through the Export dialog, on the processor (`chip` false: the Graphics chip switch Off for it) or on
 *  the chip (its test for `sizeClass` remembered first), watched and judged. */
async function exportOn(t, { label, file, dims, chip, sizeClass, endMs = 40 * 60_000, judge = true }) {
  if (chip) {
    await chipPref(t, false);
    const known = await chipKnown(t, sizeClass);
    t.note(`${label}: chip test for ${sizeClass}: ${JSON.stringify(known)}`);
  } else t.note(`${label}: Graphics chip Off (${CHIP_PREF} = ${await chipPref(t, true)})`);
  let run;
  try {
    run = await watchedRetry(t, file, { label, endMs });
  } finally {
    if (!chip) await chipPref(t, false);
  }
  t.time(`s8.${label.replaceAll(" ", "-")}.save-to-done`, run.saveToEndMs, { encoder: run.finals[0]?.encoder, readThreads: run.finals[0]?.readThreads });
  t.check(`${label}: the export finished and names the file`, run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
  const s = checkCommands(t, label, run, { chip, branded: true });
  let got = null;
  if (run.status === "Done" && existsSync(file)) got = judge ? await judged(t, file, dims) : { sha256: await sha256(file), ...probe(file) };
  nothingLeft(t, label, run);
  const entry = { saveAsMs: t.d.saveAsMs ?? null, scenario: t.result.name, label, encoder: chip ? "chip" : "x264", file: got && { sha256: got.sha256, bytes: got.bytes ?? got.size, frames: got.frames ?? null, duration: got.duration, join: got.join ?? null }, ...s };
  ledger(entry);
  keepS8(t, label, { ...run, summary: s, file: got });
  t.note(`${label}: ${run.status}; file ${got?.sha256 ?? "-"} (${got?.bytes ?? got?.size ?? "-"} B, ${got?.frames ?? "-"} frames); producers ${JSON.stringify(s.producers.map((p) => [p.slices, p.encodeThreads]))}; final ${JSON.stringify(s.finals.map((f) => [f.encoder, f.readThreads]))}; memory ${JSON.stringify(s.memory)}; cap ${s.capMiB} MiB; app's own ${JSON.stringify(s.appOwn)}`);
  await pressInDialog(t.d, "Close").catch(() => {});
  return { run, got, s };
}

/** b474-vertical-mix's project (14-streamed-read.mjs): 40 half-second cuts of a vertical clip (more sources than one command takes),
 *  music, a title, captions, a crossfade and two effects, on a 1080x1920 canvas. `size` and `source` make its landscape twin. */
async function mixProject(t, label, { size = "1080x1920", source }) {
  const p = await t.project(label);
  const client = await mcp(t);
  await client.call("set_project_settings", { size, fps: 30 });
  const vid = await importLinked(client, source);
  const music = await importLinked(client, sources(t).music());
  await addClips(client, Array.from({ length: 40 }, (_, k) => ({ media_ref: vid, timeline_in: k * 15, source_span: [k * 4 + 1, k * 4 + 1.5], with_audio: false })));
  await addClips(client, [{ media_ref: music, timeline_in: 0, source_span: [0, 20] }]);
  const titles = await client.call("add_text_clips", {
    entries: [
      { timeline_in: 0, timeline_out: 90, content: "Streamed read", style: { preset: "headline" } },
      { timeline_in: 120, timeline_out: 450, content: [{ text: "every" }, { text: "word", emphasis: true }, { text: "on screen" }], style: { preset: "boxed" } },
    ],
  });
  t.check(`${label}: the title and the captions were placed`, titles?.ok !== false && !titles?.error, JSON.stringify(titles).slice(0, 300));
  await savedClips(p, 43);
  const video = clipsOn(p)
    .filter((c) => c.trackKind === "video" || c.kind === "video")
    .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in));
  const crossed = await client.call("set_transition", { clip_id: video[10]?.id, transition_in: { kind: "crossfade", duration: 8 } });
  t.check(`${label}: a crossfade was set`, crossed?.ok !== false && !crossed?.error, JSON.stringify(crossed).slice(0, 300));
  const fx = await client.call("apply_effects", { clip_ids: [video[20]?.id, video[21]?.id], add: [{ type: "vignette" }, { type: "blur" }] });
  t.check(`${label}: effects were applied`, fx?.ok !== false && !fx?.error, JSON.stringify(fx).slice(0, 300));
  const [w, h] = size.split("x").map(Number);
  const shown = await (await t.app.alive()).eval(`(() => { const tl = window.__artdaddyTest.editor.getState().timeline;
    const frames = Math.max(0, ...(tl?.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => Number(c.timeline_out) || 0)));
    return { ...(tl?.canvas ?? {}), frames }; })()`);
  t.check(`${label}: the project is a ${size} canvas of 600 frames`, shown.width === w && shown.height === h && shown.frames === 600, JSON.stringify(shown));
  return p;
}

/** The project folder ARTDADDY_QA_S8_LONG names (for example the export research's 60-minute edit, art-daddy/backlog#220: 1080p 30 fps, 360
 *  cuts of three clips, music) rebuilt over the MCP door from its own files, its media found by file name in ARTDADDY_QA_STREAMED_MEDIA. */
async function longProject(t, label) {
  const timeline = JSON.parse(readFileSync(path.join(LONG_PROJECT, "internals", "timeline.json"), "utf8"));
  const library = JSON.parse(readFileSync(path.join(LONG_PROJECT, "internals", "library.json"), "utf8"));
  const p = await t.project(label);
  const client = await mcp(t);
  const { width, height, fps } = timeline.canvas;
  const settings = await client.call("set_project_settings", { size: `${width}x${height}`, fps });
  if (settings?.ok === false) throw new Error(`set_project_settings: ${JSON.stringify(settings).slice(0, 300)}`);
  const refs = new Map();
  for (const m of library.clips) refs.set(m.id, await importLinked(client, sources(t).byName(path.basename(String(m.path)))));
  const video = timeline.tracks.filter((tr) => tr.kind === "video");
  if (video.length !== 1) throw new Error(`the project has ${video.length} video tracks; this lane places one`);
  await addClips(client, video[0].clips.map((c) => ({ media_ref: refs.get(c.media_ref), timeline_in: c.timeline_in, source_span: [c.source_in / fps, c.source_out / fps], with_audio: false })));
  const sound = timeline.tracks.filter((tr) => tr.kind === "audio").flatMap((tr) => tr.clips);
  await addClips(client, sound.map((c) => ({ media_ref: refs.get(c.media_ref), timeline_in: c.timeline_in, source_span: [c.source_in / fps, c.source_out / fps] })));
  const total = timeline.tracks.reduce((n, tr) => n + tr.clips.length, 0);
  const placed = await savedClips(p, total, () => true, 180_000);
  const frames = Math.max(...timeline.tracks.flatMap((tr) => tr.clips.map((c) => c.timeline_out)));
  const shown = await (await t.app.alive()).eval(`(() => { const tl = window.__artdaddyTest.editor.getState().timeline;
    const frames = Math.max(0, ...(tl?.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => Number(c.timeline_out) || 0)));
    return { ...(tl?.canvas ?? {}), frames }; })()`);
  t.check(`LONG: the project is ${width}x${height} of ${frames} frames with every clip placed`, shown.width === width && shown.height === height && shown.frames === frames && placed.length === total, JSON.stringify({ ...shown, placed: placed.length, total }));
  return { p, frames, width, height, fps };
}

/** Every two seconds, the app's whole tree (the app, its web view's processes, its ffmpeg and ffprobe) and the PC's free memory
 *  (12-photo-slideshow.mjs `treeWatch`, without its stop). `stop()` returns the peaks, in MiB. */
export function appTreeSampler(appPid, everyMs = 2000) {
  const names = ["artdaddy.exe", "msedgewebview2.exe", "artdaddy-ffmpeg.exe", "artdaddy-ffprobe.exe"];
  const filter = names.map((n) => `Name='${n}'`).join(" OR ");
  const script =
    "$ErrorActionPreference = 'SilentlyContinue'; while ($true) { '#'; " +
    `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { 'p|{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $_.WorkingSetSize, $_.PrivatePageCount }; ` +
    `'free|' + (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory; '.'; [Console]::Out.Flush(); Start-Sleep -Milliseconds ${everyMs} }`;
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const peaks = { samples: 0, webPrivate: 0, webWs: 0, appPrivate: 0, appWs: 0, ffPrivate: 0, ffWs: 0, treePrivate: 0, freeMin: Infinity };
  let cur = null;
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "#") cur = { procs: [], free: null };
      else if (line.startsWith("p|") && cur) {
        const [pid, ppid, name, ws, priv] = line.slice(2).split("|");
        cur.procs.push({ pid: Number(pid), ppid: Number(ppid), name, ws: Number(ws), priv: Number(priv) });
      } else if (line.startsWith("free|") && cur) cur.free = Number(line.slice(5)) * 1024;
      else if (line === "." && cur) {
        const tree = new Set([Number(appPid)]);
        for (let grew = true; grew; ) {
          grew = false;
          for (const x of cur.procs) if (!tree.has(x.pid) && tree.has(x.ppid)) (tree.add(x.pid), (grew = true));
        }
        const mine = cur.procs.filter((x) => tree.has(x.pid));
        const sum = (f, pick) => mine.filter(f).reduce((n, x) => n + x[pick], 0);
        const isWeb = (x) => x.name === "msedgewebview2.exe";
        const isApp = (x) => x.name === "artdaddy.exe";
        const isFf = (x) => /^artdaddy-ff/.test(x.name);
        peaks.samples++;
        peaks.webPrivate = Math.max(peaks.webPrivate, sum(isWeb, "priv"));
        peaks.webWs = Math.max(peaks.webWs, sum(isWeb, "ws"));
        peaks.appPrivate = Math.max(peaks.appPrivate, sum(isApp, "priv"));
        peaks.appWs = Math.max(peaks.appWs, sum(isApp, "ws"));
        peaks.ffPrivate = Math.max(peaks.ffPrivate, sum(isFf, "priv"));
        peaks.ffWs = Math.max(peaks.ffWs, sum(isFf, "ws"));
        peaks.treePrivate = Math.max(peaks.treePrivate, sum(() => true, "priv"));
        if (cur.free !== null) peaks.freeMin = Math.min(peaks.freeMin, cur.free);
        cur = null;
      }
    }
  });
  return {
    stop() {
      child.kill();
      const m = (b) => (Number.isFinite(b) ? Math.round(b / MiB) : null);
      return { samples: peaks.samples, webPrivateMiB: m(peaks.webPrivate), webWsMiB: m(peaks.webWs), appPrivateMiB: m(peaks.appPrivate), appWsMiB: m(peaks.appWs), ffPrivateMiB: m(peaks.ffPrivate), ffWsMiB: m(peaks.ffWs), treePrivateMiB: m(peaks.treePrivate), freeMinMiB: m(peaks.freeMin) };
    },
  };
}

/** Hold the app to the processors of `mask` (its ffmpeg children are started with its affinity), and every ffmpeg of the app that
 *  appears meanwhile too (in case one does not inherit it): each one's mask as first seen and after, for the record. */
export function affinityGuard(appPid, mask) {
  const set = spawnSync("powershell", ["-NoProfile", "-Command", `$p = Get-Process -Id ${appPid}; $b = [int64]$p.ProcessorAffinity; $p.ProcessorAffinity = [IntPtr]${mask}; '{0}|{1}' -f $b, [int64](Get-Process -Id ${appPid}).ProcessorAffinity`], { encoding: "utf8", windowsHide: true });
  const [appBefore, appAfter] = String(set.stdout).trim().split("|").map(Number);
  const script = `$seen = @{}; while ($true) { Get-CimInstance Win32_Process -Filter "Name='artdaddy-ffmpeg.exe' AND ParentProcessId=${appPid}" | ForEach-Object { $id = [int]$_.ProcessId; if (-not $seen.ContainsKey($id)) { try { $p = Get-Process -Id $id -ErrorAction Stop; $b = [int64]$p.ProcessorAffinity; if ($b -ne ${mask}) { $p.ProcessorAffinity = [IntPtr]${mask} }; $a = [int64](Get-Process -Id $id -ErrorAction Stop).ProcessorAffinity; $seen[$id] = 1; '{0}|{1}|{2}|{3}' -f $id, $b, $a, $(if ($_.CommandLine -match 'segments\\.ffconcat') { 'final' } elseif ($_.CommandLine -match 'ffv1') { 'producer' } elseif ($_.CommandLine -match 'nut') { 'sound' } else { 'other' }) } catch { } } }; [Console]::Out.Flush(); Start-Sleep -Milliseconds 150 }`;
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const seen = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const [pid, before, after, role] = line.trim().split("|");
      if (role) seen.push({ pid: Number(pid), before: Number(before), after: Number(after), role, inherited: Number(before) === mask });
    }
  });
  return {
    app: { before: appBefore, after: appAfter },
    stop() {
      child.kill();
      const full = 2 ** os.cpus().length - 1;
      const back = spawnSync("powershell", ["-NoProfile", "-Command", `$p = Get-Process -Id ${appPid} -ErrorAction SilentlyContinue; if ($p) { $p.ProcessorAffinity = [IntPtr]${full}; [int64](Get-Process -Id ${appPid}).ProcessorAffinity }`], { encoding: "utf8", windowsHide: true });
      return { app: { before: appBefore, after: appAfter, restored: String(back.stdout).trim() === "" ? null : Number(String(back.stdout).trim()) }, ffmpeg: seen };
    },
  };
}

/** A 6K canvas (6144x3456, the "6k-unsliced" shape of src/timeline/intermediateReadShapes.smoke.e2e.ts): one 10 s cut of the 4K clip.
 *  Its intermediate is not sliced (over 4096x4096 pixels), so its lean command is its normal one. */
async function sixKProject(t, label) {
  const p = await t.project(label);
  const client = await mcp(t);
  const settings = await client.call("set_project_settings", { size: "6144x3456", fps: 30 });
  if (settings?.ok === false) throw new Error(`set_project_settings: ${JSON.stringify(settings).slice(0, 300)}`);
  const ref = await importLinked(client, sources(t).fourK());
  await addClips(client, [{ media_ref: ref, timeline_in: 0, source_span: [0, 10], with_audio: false }]);
  await savedClips(p, 1);
  const shown = await (await t.app.alive()).eval(`(() => { const tl = window.__artdaddyTest.editor.getState().timeline;
    const frames = Math.max(0, ...(tl?.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => Number(c.timeline_out) || 0)));
    return { ...(tl?.canvas ?? {}), frames }; })()`);
  t.check(`${label}: the project is a 6144x3456 canvas of 300 frames`, shown.width === 6144 && shown.height === 3456 && shown.frames === 300, JSON.stringify(shown));
  return p;
}

/** The export of the open project stopped by the app's own watcher while its first attempt runs (memorySqueeze.mjs takes the PC under the
 *  export's floor while attempt 1's final runs, as the retry's QA did), judged against what THIS build should do:
 *  - `expectRestart`: it starts again once by itself on today's lean command (producers on STAGING_LEAN_SLICES slices and as many ffv1
 *    threads, the final's read on one thread, the same encoder, an x264 on its frugal thread count), delivers, and the file is byte for byte
 *    `refKey`'s file of this run (an x264 restarted on fewer threads than the reference ran: as many frames, its size within 2%);
 *  - otherwise: it is not started again into the same command (one final), it ends Failed with the memory sentence, and nothing is left.
 *  `chip` false runs it on the processor (the Graphics chip switch Off). `sliced` false: an intermediate the producers do not slice. */
async function overCap(t, { label, file, chip, expectRestart, refKey, sliced = true, dims = { width: 3840, height: 2160, seconds: 30 } }) {
  if (!(await noForeignEncoders(t))) return t.notRun("an export of another ArtDaddy process kept running: no squeeze");
  const declared = declaredSlices();
  t.note(`${label}: this build declares ${declared} slices; it should ${expectRestart ? "start again once on today's lean command" : "not start again (no leaner command)"}`);
  if (!chip) t.note(`${label}: Graphics chip Off (${CHIP_PREF} = ${await chipPref(t, true)})`);
  let run;
  try {
    run = await watchedRetry(t, file, { label, squeezeIf: (f) => f.n === 1 });
  } finally {
    if (!chip) await chipPref(t, false);
  }
  t.time(`s8.${label.replaceAll(" ", "-")}.save-to-done`, run.saveToEndMs, { finals: run.finals.length });
  const [a1, a2] = run.finals;
  const a1End = a1?.lastAt ?? 0;
  const prods = (run.helpers ?? []).filter((h) => h.role === "producer");
  const byAttempt = {
    attempt1: prods.filter((h) => h.firstAt <= a1End).map((h) => ({ pid: h.pid, firstAt: h.firstAt, slices: h.slices, encodeThreads: h.encodeThreads })),
    attempt2: prods.filter((h) => h.firstAt > a1End).map((h) => ({ pid: h.pid, firstAt: h.firstAt, slices: h.slices, encodeThreads: h.encodeThreads })),
  };
  t.note(`${label}: producers by attempt (slices, ffv1 encode threads): ${JSON.stringify(byAttempt)}`);
  const wantEncoder = chip ? /_(amf|nvenc|qsv)$/ : /^libx264/;
  const normalRead = chip && sliced ? declared : 1;
  t.check(`${label}: attempt 1 is the normal command: ${chip ? "the chip" : "libx264"} reading on ${normalRead} thread(s), every producer on ${sliced ? `this build's ${declared} slices` : "no slices"}`,
    !!a1 && wantEncoder.test(a1.encoder ?? "") && a1.readThreads === normalRead && byAttempt.attempt1.length >= 1 && byAttempt.attempt1.every((p) => (sliced ? p.slices === declared && p.encodeThreads === declared : p.slices === null)),
    JSON.stringify({ final: a1 && [a1.encoder, a1.readThreads], producers: byAttempt.attempt1 }));
  const x264 = chip ? null : x264ThreadsFor(dims, fasterX264(a1?.cmd));
  if (x264)
    t.check(`${label}: attempt 1's x264 runs on this build's ${x264.normal} thread(s) for ${dims.width}x${dims.height} at its ${fasterX264(a1?.cmd) ? "faster" : "normal"} setting`, x264Threads(a1?.cmd) === x264.normal, String(x264Threads(a1?.cmd)));
  t.check(`${label}: the PC was taken under the export's floor while attempt 1 ran`, a1?.squeeze?.result?.underAtMs != null, JSON.stringify(a1?.squeeze ?? null).slice(0, 400));
  t.check(`${label}: attempt 1 was stopped while it ran: its final ended while the PC was short`, a1?.squeeze?.result?.end?.why === "target ended", JSON.stringify(a1?.squeeze?.result?.end ?? null));
  const stops = stopLines(run);
  t.check(`${label}: the app's own watcher stopped it: the native job says the PC's memory floor was crossed`, stops.some((s) => s.lines.some((l) => /floor crossed/.test(l))), JSON.stringify(stops).slice(0, 700));
  const rows = Array.isArray(run.rows) ? run.rows : [];
  const running = run.cards.map((c) => (c.cancel ?? []).filter((x) => x === `cancel ${path.basename(file)}`).length);
  t.check(`${label}: one export on the card: never two rows running for this file`, Math.max(0, ...running) <= 1, JSON.stringify(running));
  let got = null;
  let lean = null;
  if (expectRestart) {
    t.check(`${label}: the app started it again by itself, once: a second final ran, and no third`, run.finals.length === 2, `${run.finals.length} final(s)`);
    t.check(`${label}: the restart's final reads on one thread, on the same encoder`, a2?.readThreads === 1 && a2?.encoder === a1?.encoder, JSON.stringify(a2 && [a2.encoder, a2.readThreads]));
    t.check(`${label}: the restart's producers run today's lean command: ${STAGING_LEAN_SLICES} slices on ${STAGING_LEAN_SLICES} ffv1 threads (staging's)`,
      byAttempt.attempt2.length >= 1 && byAttempt.attempt2.every((p) => p.slices === STAGING_LEAN_SLICES && p.encodeThreads === STAGING_LEAN_SLICES), JSON.stringify(byAttempt.attempt2));
    if (x264)
      t.check(`${label}: the restart's x264 runs on today's ${x264.frugal} thread(s)`, x264Threads(a2?.cmd) === x264.frugal, String(x264Threads(a2?.cmd)));
    if (a1 && a2) {
      // The read's thread count, and the final x264's own (art-daddy/backlog#596), are what a frugal restart may change in the final.
      const masked = (cmd) => normalized(cmd).replace(/-threads:v \d+ -f concat/, "-threads:v N -f concat").replace(/(-c:v "?libx264"?(?: \S+)*? -threads:v )"?\d+"?/, "$1N");
      const one = masked(a1.cmd);
      const two = masked(a2.cmd);
      t.check(`${label}: the restart's final command is attempt 1's but for the read's thread count and the x264's`, one === two, one === two ? "" : `${one.slice(0, 300)} ... vs ... ${two.slice(0, 300)}`);
      lean = { final: normalized(a2.cmd), producers: prods.filter((h) => h.firstAt > a1End).map((h) => normalized(h.cmd)) };
    }
    t.check(`${label}: the export ended Done and names the file`, run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
    if (run.status === "Done" && existsSync(file)) {
      got = await judged(t, file, dims);
      Object.assign(got, x264 && x264.normal !== x264.frugal ? likeReference(t, label, got, refKey) : await sameAsReference(t, label, file, refKey));
    }
    t.check(`${label}: one row for this file in the export list at the end: done, attempt 2, started again for the extra memory`, rows.length === 1 && rows[0].state === "done" && rows[0].attempt === 2 && rows[0].restartReason === "extra_memory", JSON.stringify(run.rows).slice(0, 500));
    t.check(`${label}: the dialog says why it started again, in the memory restart's words`, run.series.some((s) => s.restarted === AFTER_WORDS), JSON.stringify([...new Set(run.series.map((s) => s.restarted))]));
    t.check(`${label}: the dialog never said Failed on the way`, run.flashes.length === 0, JSON.stringify(run.flashes));
    const after = afterRestart(run);
    t.check(`${label}: after the restart the bar went back and rose to the end without going back, and kept moving`, !!after && after.firstBar !== null && after.firstBar < 50 && after.neverBack && after.longestStandstillS < 30, JSON.stringify(after));
    t.note(`${label}: the gap's words (${GAP_WORDS}): ${run.cards.some((c) => c.text.includes(GAP_WORDS)) ? "seen" : "not caught"}; time-left words after the restart ${JSON.stringify(after?.paces)}`);
  } else {
    t.check(`${label}: not started again into the same command: one final`, run.finals.length === 1, `${run.finals.length} final(s): ${JSON.stringify(run.finals.map((f) => [f.encoder, f.readThreads]))}`);
    t.check(`${label}: it ends Failed with the memory sentence`, run.status === "Failed" && (run.error ?? "").includes("ran short of memory"), `${run.status}: ${run.error ?? ""}`);
    t.check(`${label}: no file at the destination`, !existsSync(file), file);
    t.check(`${label}: no row was started again (attempt 1 only)`, rows.every((r) => (r.attempt ?? 1) === 1), JSON.stringify(rows).slice(0, 400));
    t.note(`${label}: what the person is offered: card ${JSON.stringify(run.cards.at(-1) ?? null).slice(0, 400)}; dialog ${(run.dialogAfter ?? "").slice(0, 300)}`);
  }
  nothingLeft(t, label, run);
  const stopsKept = Array.isArray(run.calibrationsAfter) ? run.calibrationsAfter.filter((c) => c.stopped) : [];
  const s = summary(run);
  t.note(`${label}: ${run.status} in ${(run.saveToEndMs / 1000).toFixed(1)} s; memory per attempt ${JSON.stringify(run.memory)}; free at Save ${run.freeAtSaveMiB} MiB; floor estimate ${a1?.squeeze?.floorEstimateMiB} MiB; cap ${s.capMiB} MiB; stops kept ${JSON.stringify(stopsKept)}`);
  ledger({ saveAsMs: t.d.saveAsMs ?? null, scenario: t.result.name, label, encoder: chip ? "chip" : "x264", expectRestart, file: got && { sha256: got.sha256, bytes: got.bytes, frames: got.frames, duration: got.duration, join: got.join }, ...s, producersByAttempt: byAttempt, lean, stops, rows, stopsKept, error: run.error ?? null });
  keepS8(t, label, { ...run, summary: s, producersByAttempt: byAttempt, lean, stops, file: got });
  await pressInDialog(t.d, "Close").catch(() => {});
}

function needs4k(t) {
  if (!shared.project) {
    t.notRun("s8-4k made no 4K project in this run");
    return false;
  }
  return true;
}

export const scenarios = [
  {
    name: "s8-vertical",
    group: "s8",
    named: true,
    needsMcp: true,
    async run(t) {
      await mixProject(t, "s8 vertical", { size: "1080x1920", source: sources(t).vertical() });
      const dims = { width: 1080, height: 1920, seconds: 20 };
      const out = outDir(t);
      const x = await exportOn(t, { label: "vertical x264", file: path.join(out, "s8 vertical x264.mp4"), dims, chip: false });
      const c = await exportOn(t, { label: "vertical chip", file: path.join(out, "s8 vertical chip.mp4"), dims, chip: true, sizeClass: "hd" });
      t.check("vertical: both files have sound", !!x.got?.audio && !!c.got?.audio, JSON.stringify([x.got?.audio, c.got?.audio]));
    },
  },
  {
    name: "s8-1080p",
    group: "s8",
    named: true,
    needsMcp: true,
    async run(t) {
      await mixProject(t, "s8 1080p", { size: "1920x1080", source: sources(t).hd() });
      const dims = { width: 1920, height: 1080, seconds: 20 };
      const out = outDir(t);
      const x = await exportOn(t, { label: "1080p x264", file: path.join(out, "s8 1080p x264.mp4"), dims, chip: false });
      const c = await exportOn(t, { label: "1080p chip", file: path.join(out, "s8 1080p chip.mp4"), dims, chip: true, sizeClass: "hd" });
      t.check("1080p: both files have sound", !!x.got?.audio && !!c.got?.audio, JSON.stringify([x.got?.audio, c.got?.audio]));
    },
  },
  {
    name: "s8-4k",
    group: "s8",
    named: true,
    needsMcp: true,
    async run(t) {
      const p = await fourKProject(t, "s8 4k");
      shared.project = p;
      const dims = { width: 3840, height: 2160, seconds: 30 };
      const out = outDir(t);
      const xFile = path.join(out, "s8 4k x264.mp4");
      // ARTDADDY_QA_S8_CHIP_ONLY=1 leaves the processor's export out (a short run that needs only the chip reference, for b474r-over-cap).
      if (process.env.ARTDADDY_QA_S8_CHIP_ONLY !== "1") {
        const x = await exportOn(t, { label: "4k x264", file: xFile, dims, chip: false });
        if (x.got) (shared.ref.x264 = { ...x.got, file: xFile }), (shared.refFinal.x264 = x.run.finals[0]?.cmd ?? null);
      } else t.note("the processor's export is left out (ARTDADDY_QA_S8_CHIP_ONLY=1)");
      const cFile = path.join(out, "s8 4k chip.mp4");
      const c = await exportOn(t, { label: "4k chip", file: cFile, dims, chip: true, sizeClass: "uhd" });
      if (c.got) (shared.ref.chip = { ...c.got, file: cFile }), (shared.refFinal.chip = c.run.finals[0]?.cmd ?? null);
      t.note(`references for b474r-over-cap: x264 ${shared.ref.x264?.sha256 ?? "-"}, chip ${shared.ref.chip?.sha256 ?? "-"}`);
    },
  },
  {
    name: "s8-section",
    group: "s8",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!needs4k(t)) return;
      const clips = clipsOn(shared.project).filter((c) => c.trackKind === "video" || c.kind === "video").sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in));
      const clip = clips[1];
      if (!clip) return t.notRun("the 4K project has no second clip");
      const out = outDir(t);
      for (const chip of [false, true]) {
        const label = `section ${chip ? "chip" : "x264"}`;
        if (chip) t.note(`${label}: chip test for uhd: ${JSON.stringify(await chipKnown(t, "uhd"))}`);
        else t.note(`${label}: Graphics chip Off (${CHIP_PREF} = ${await chipPref(t, true)})`);
        let run;
        const calBefore = await calibrations(t.d);
        try {
          run = await clipExport(t, clip.id, path.join(out, chip ? "chip" : "x264"), { label });
        } finally {
          if (!chip) await chipPref(t, false);
        }
        const delivered = run.files.filter((n) => n.endsWith(".mp4"));
        t.check(`${label}: the clip is delivered as its own file`, delivered.length === 1, JSON.stringify(run.files));
        const s = checkCommands(t, label, { ...run, calibrationsAfter: run.calibrations, calibrationsBefore: Array.isArray(calBefore) ? calBefore : [] }, { chip });
        let got = null;
        if (delivered.length === 1) {
          const f = path.join(out, chip ? "chip" : "x264", delivered[0]);
          const info = probe(f);
          const dec = decodesCleanly(f);
          const frames = Number(spawnSync(ffprobe(), ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", f], { encoding: "utf8" }).stdout.trim());
          t.check(`${label}: the file is the clip's 4K picture, about 10 s, and every frame decodes`, info.video?.width === 3840 && info.video?.height === 2160 && Math.abs(info.duration - 10) < 3.5 && dec.ok, JSON.stringify({ duration: info.duration, video: info.video, dec }));
          got = { sha256: await sha256(f), bytes: info.size, frames, duration: info.duration };
        }
        t.check(`${label}: nothing left (process, partial, scratch)`, run.encodersGoneMs !== null && run.partials.length === 0 && run.finals.every((f) => f.scratchGone !== false), JSON.stringify({ gone: run.encodersGoneMs, partials: run.partials, scratch: run.finals.map((f) => f.scratchGone) }));
        ledger({ scenario: t.result.name, label, encoder: chip ? "chip" : "x264", file: got, ...s, saveToEndMs: run.replyAtS === null ? null : Math.round(run.replyAtS * 1000) });
        keepS8(t, label, { ...run, summary: s, file: got });
        t.note(`${label}: reply ${JSON.stringify(run.reply).slice(0, 300)}; file ${got?.sha256 ?? "-"} (${got?.bytes ?? "-"} B, ${got?.frames ?? "-"} frames); producers ${JSON.stringify(s.producers.map((p) => [p.slices, p.encodeThreads]))}; final ${JSON.stringify(s.finals.map((f) => [f.encoder, f.readThreads]))}; memory ${JSON.stringify(s.memory)}`);
      }
    },
  },
  {
    name: "s8-cancel",
    group: "s8",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!needs4k(t)) return;
      const out = outDir(t);
      const file = path.join(out, "s8 cancel.mp4");
      t.note(`chip test for uhd: ${JSON.stringify(await chipKnown(t, "uhd"))}`);
      const one = await watchedRetry(t, file, { label: "cancel", cancelIf: (finals) => (finals.length === 1 && Date.now() - finals[0].firstWall > 15_000 ? "attempt 1's final has read for 15 s" : null) });
      const s1 = summary(one);
      t.check("cancel: pressed while the 8-slice chip export ran (its final had read for 15 s)", !!one.cancelled && (s1.finals[0]?.readThreads ?? 0) > 1, JSON.stringify({ cancelled: one.cancelled, finals: s1.finals.map((f) => [f.encoder, f.readThreads]), producers: s1.producers.map((p) => [p.slices, p.encodeThreads]) }));
      t.check("cancel: Cancelled, within 60 s of the press", one.status === "Cancelled" && !!one.cancelled && one.saveToEndMs - (one.cancelled.wall - one.savedWall) < 60_000, `${one.status} ${one.cancelled ? one.saveToEndMs - (one.cancelled.wall - one.savedWall) : "-"} ms after the press`);
      t.check("cancel: no restart (one final)", one.finals.length === 1, `${one.finals.length}`);
      t.check("cancel: no file at the destination", !existsSync(file), file);
      t.check("cancel: nothing at all left in the destination folder", readdirSync(out).length === 0, JSON.stringify(readdirSync(out)));
      nothingLeft(t, "cancel", one);
      ledger({ scenario: t.result.name, label: "cancel", encoder: "chip", file: null, ...s1, cancelled: one.cancelled });
      keepS8(t, "cancel", { ...one, summary: s1 });
      await pressInDialog(t.d, "Close").catch(() => {});
      // The app is usable: the same export again, to the end.
      const again = await watchedRetry(t, file, { label: "again after cancel" });
      const s2 = summary(again);
      t.check("after the cancel the same export runs to the end", again.status === "Done" && again.saved === `Saved to ${file}`, `${again.status} ${again.saved ?? again.error ?? ""}`);
      let got = null;
      if (again.status === "Done" && existsSync(file)) {
        got = await judged(t, file, { width: 3840, height: 2160, seconds: 30 });
        if (shared.ref.chip) t.check("after the cancel the file is byte for byte this run's 4K chip export", got.sha256 === shared.ref.chip.sha256, `${got.sha256} vs ${shared.ref.chip.sha256}`);
      }
      nothingLeft(t, "again after cancel", again);
      ledger({ scenario: t.result.name, label: "again after cancel", encoder: "chip", file: got && { sha256: got.sha256, bytes: got.bytes, frames: got.frames, duration: got.duration, join: got.join }, ...s2 });
      keepS8(t, "again", { ...again, summary: s2, file: got });
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
  {
    name: "s8-chip-over-cap",
    group: "s8-retry",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!needs4k(t)) return;
      if (!shared.ref.chip) return t.notRun("s8-4k delivered no chip file in this run");
      t.note(`chip test for uhd: ${JSON.stringify(await chipKnown(t, "uhd"))}`);
      // Every build here restarts a chip export stopped with the faster read (the retry, #152); the lean attempt must be staging's.
      await overCap(t, { label: "chip over-cap", file: path.join(outDir(t), "s8 chip over cap.mp4"), chip: true, expectRestart: true, refKey: "chip" });
    },
  },
  {
    name: "s8-x264-over-cap",
    group: "s8-retry",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!needs4k(t)) return;
      // The reference: the same export, not squeezed, just before (a profile's first 4K x264 export runs on medium and the later ones on
      // veryfast, "x264_fast": the over-cap export is a later one). Where this build cuts 4 slices on today's threads it is also the lean file.
      const out = outDir(t);
      const refFile = path.join(out, "s8 x264 reference.mp4");
      const ref = await exportOn(t, { label: "x264 reference", file: refFile, dims: { width: 3840, height: 2160, seconds: 30 }, chip: false });
      if (ref.got) shared.ref.x264ref = { ...ref.got, file: refFile };
      // An x264 export that spends memory its lean command does not has a leaner command to start again on: producers that cut more than
      // today's lean 4 slices (round 2 of #148), or a final x264 on more threads than today's 2 at 4K (art-daddy/backlog#596: the normal
      // setting only, so the setting the reference just ran, which the over-cap export runs too). Staging before both (4 slices, 2 threads:
      // its normal command is the lean one) has nothing lighter to start.
      const threads = x264ThreadsFor({ width: 3840, height: 2160 }, fasterX264(ref.run.finals[0]?.cmd));
      const expectRestart = declaredSlices() > STAGING_LEAN_SLICES || threads.normal > threads.frugal;
      if (expectRestart && !shared.ref.x264ref) return t.notRun("the reference x264 export delivered no file");
      await overCap(t, { label: "x264 over-cap", file: path.join(out, "s8 x264 over cap.mp4"), chip: false, expectRestart, refKey: "x264ref" });
    },
  },
  {
    name: "s8-unsliced-over-cap",
    group: "s8-retry",
    named: true,
    needsMcp: true,
    async run(t) {
      // Last of a run: it opens a project of its own. A 6K export's intermediate is not sliced, so its lean command is its normal one: a
      // memory stop must not start it again into the same command.
      await sixKProject(t, "s8 6k");
      await overCap(t, { label: "6k over-cap", file: path.join(outDir(t), "s8 6k over cap.mp4"), chip: false, expectRestart: false, sliced: false, dims: { width: 6144, height: 3456, seconds: 10 } });
    },
  },
  {
    name: "s8-smallpc",
    group: "s8-timed",
    named: true,
    needsMcp: true,
    async run(t) {
      await fourKProject(t, "s8 smallpc");
      t.note(`chip test for uhd: ${JSON.stringify(await chipKnown(t, "uhd"))}`);
      // One look at the PC (ARTDADDY_QA_QUIET_WAIT_MIN=0: no waiting while the slot is held), written down beside the time.
      const quiet = await t.waitQuiet();
      const machine = await t.machine();
      t.note(`PC before the export: ${quiet.quiet ? "quiet" : "NOT quiet"}: ${quiet.said}; ${machine}`);
      const file = path.join(outDir(t), "s8 smallpc.mp4");
      const guard = affinityGuard(t.pid, SMALL_MASK);
      t.note(`the app held to processors ${SMALL_MASK.toString(16)}: ${JSON.stringify(guard.app)}`);
      const sampler = t.cpuSampler();
      let run;
      let affinity;
      let cpu;
      try {
        run = await watchedRetry(t, file, { label: "smallpc" });
      } finally {
        cpu = sampler.stop();
        affinity = guard.stop();
      }
      const s = summary(run);
      t.time("s8.smallpc.save-to-done", run.saveToEndMs, { mask: SMALL_MASK, quiet: quiet.quiet, machine, cpu, memory: s.memory, appOwn: s.appOwn });
      t.check("smallpc: the export finished", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      t.check("smallpc: the app ran on the 4 processors asked", affinity.app.after === SMALL_MASK, JSON.stringify(affinity.app));
      const ff = affinity.ffmpeg;
      t.check("smallpc: every ffmpeg of the export ran on those 4 processors (inherited from the app, or set the moment it was seen)", ff.length >= 2 && ff.every((p) => p.after === SMALL_MASK), JSON.stringify(ff));
      t.note(`smallpc: Save As answered ${t.d.saveAsMs ?? "-"} ms after Export was pressed`);
      t.note(`smallpc: ffmpeg processes that inherited the app's 4 processors: ${ff.filter((p) => p.inherited).length} of ${ff.length}`);
      checkCommands(t, "smallpc", run, { chip: true, branded: true });
      let got = null;
      if (run.status === "Done" && existsSync(file)) got = await judged(t, file, { width: 3840, height: 2160, seconds: 30 });
      nothingLeft(t, "smallpc", run);
      ledger({ saveAsMs: t.d.saveAsMs ?? null, scenario: t.result.name, label: "smallpc", encoder: "chip", file: got && { sha256: got.sha256, bytes: got.bytes, frames: got.frames, duration: got.duration, join: got.join }, ...s, mask: SMALL_MASK, affinity, cpu, quiet, machine });
      keepS8(t, "smallpc", { ...run, summary: s, file: got, affinity, cpu, quiet, machine });
      t.note(`smallpc: ${run.status} in ${(run.saveToEndMs / 1000).toFixed(1)} s (app's own ${s.appOwn?.elapsedSeconds ?? "-"} s); memory ${JSON.stringify(s.memory)}; cpu ${JSON.stringify(cpu)}`);
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
  {
    name: "s8-l10",
    group: "s8-long",
    named: true,
    needsMcp: true,
    async run(t) {
      // b474-l10-timed's project (14-streamed-read.mjs): ten minutes of vertical video in 180 cuts (16 producers) with music, on the chip;
      // memory against the cap, and whether it was started again.
      const spansFile = process.env.ARTDADDY_QA_L10_SPANS;
      const spans = spansFile && existsSync(spansFile)
        ? JSON.parse(readFileSync(spansFile, "utf8").replace(/^\uFEFF/, "")).clips
        : Array.from({ length: 180 }, (_, k) => ({ at: k * 100, from: 30 + ((k * 1800 + Math.floor(k / 3) * 135) % 5100), to: 130 + ((k * 1800 + Math.floor(k / 3) * 135) % 5100) }));
      const tree = appTreeSampler(t.pid);
      let run;
      let appTree = null;
      const file = path.join(outDir(t), "s8 l10.mp4");
      try {
        const p = await t.project("s8 l10");
        const client = await mcp(t);
        await client.call("set_project_settings", { size: "1080x1920", fps: 30 });
        const vid = await importLinked(client, sources(t).vertical());
        const music = await importLinked(client, sources(t).music());
        await addClips(client, spans.map((c) => ({ media_ref: vid, timeline_in: c.at, source_span: [c.from / 30, c.to / 30], with_audio: false })));
        await addClips(client, [{ media_ref: music, timeline_in: 0, source_span: [0, 600] }]);
        const cuts = await savedClips(p, 180, (c) => c.trackKind === "video" || c.kind === "video", 60_000);
        const shown = await (await t.app.alive()).eval(`(() => { const tl = window.__artdaddyTest.editor.getState().timeline;
          const frames = Math.max(0, ...(tl?.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => Number(c.timeline_out) || 0)));
          return { ...(tl?.canvas ?? {}), frames }; })()`);
        t.check("L10: ten minutes of vertical video in 180 cuts with music", shown.width === 1080 && shown.height === 1920 && shown.frames === 18000 && cuts.length === 180, JSON.stringify({ ...shown, cuts: cuts.length }));
        t.note(`chip test for hd: ${JSON.stringify(await chipKnown(t, "hd"))}`);
        t.note(`PC before the export: ${await t.machine()}`);
        run = await watchedRetry(t, file, { label: "l10", endMs: 60 * 60_000 });
      } finally {
        appTree = tree.stop();
        t.note(`l10: the app's tree, making the project and exporting it: ${JSON.stringify(appTree)}`);
      }
      if (!run) return t.check("l10: the export ran", false, "no export (see the error)");
      const s = summary(run);
      t.time("s8.l10.save-to-done", run.saveToEndMs, { memory: s.memory, appOwn: s.appOwn });
      t.check("l10: the export finished and names the file", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      t.check("l10: no restart (one final)", run.finals.length === 1, JSON.stringify(s.finals));
      checkCommands(t, "l10", run, { chip: true, branded: true });
      // Light judging here (the frames are decoded, counted and compared after the session, outside the slot).
      let got = null;
      if (run.status === "Done" && existsSync(file)) {
        const info = probe(file);
        got = { sha256: await sha256(file), bytes: info.size, duration: info.duration, video: info.video, audio: info.audio };
        t.check("l10: a 1080x1920 picture with sound, 600 s plus the end card", info.video?.width === 1080 && info.video?.height === 1920 && !!info.audio && info.duration > 600 && info.duration < 610, JSON.stringify({ duration: info.duration, video: info.video, audio: info.audio }));
      }
      nothingLeft(t, "l10", run);
      ledger({ saveAsMs: t.d.saveAsMs ?? null, scenario: t.result.name, label: "l10", encoder: "chip", file: got, ...s, appTree });
      keepS8(t, "l10", { ...run, series: run.series.filter((_, i) => i % 5 === 0), cards: run.cards.filter((_, i) => i % 15 === 0), summary: s, file: got, appTree });
      t.note(`l10: ${run.status} in ${(run.saveToEndMs / 1000).toFixed(1)} s (app's own ${s.appOwn?.elapsedSeconds ?? "-"} s); file ${got?.sha256 ?? "-"} ${got?.bytes ?? "-"} B; producers ${s.producers.length} ${JSON.stringify([...new Set(s.producers.map((p) => `${p.slices}/${p.encodeThreads}`))])}; final ${JSON.stringify(s.finals.map((f) => [f.encoder, f.readThreads]))}; memory ${JSON.stringify(s.memory)}; cap ${s.capMiB} MiB`);
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
  {
    name: "s8-long",
    group: "s8-long",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!LONG_PROJECT || !existsSync(path.join(LONG_PROJECT, "internals", "timeline.json")))
        return t.notRun(`ARTDADDY_QA_S8_LONG names no project folder (${LONG_PROJECT || "unset"})`);
      const tree = appTreeSampler(t.pid);
      let project;
      let run;
      let appTree = null;
      const file = path.join(outDir(t), "s8 long.mp4");
      try {
        project = await longProject(t, "s8 long");
        t.note(`chip test for hd: ${JSON.stringify(await chipKnown(t, "hd"))}`);
        const machine = await t.machine();
        t.note(`PC before the export: ${machine}`);
        run = await watchedRetry(t, file, { label: "long", endMs: 150 * 60_000 });
      } finally {
        appTree = tree.stop();
        t.note(`long: the app's tree, making the project and exporting it: ${JSON.stringify(appTree)}`);
      }
      if (!run) return t.check("long: the export ran", false, "no export (see the error)");
      const s = summary(run);
      t.time("s8.long.save-to-done", run.saveToEndMs, { memory: s.memory, appOwn: s.appOwn });
      t.check("long: the export finished and names the file", run.status === "Done" && run.saved === `Saved to ${file}`, `${run.status} ${run.saved ?? run.error ?? ""}`);
      t.check("long: no restart (one final)", run.finals.length === 1, JSON.stringify(s.finals));
      checkCommands(t, "long", run, { chip: true, branded: true });
      // Light judging here (the frames are decoded and counted after the session, outside the slot): streams, length, bytes.
      let got = null;
      if (run.status === "Done" && existsSync(file)) {
        const info = probe(file);
        got = { sha256: await sha256(file), bytes: info.size, duration: info.duration, video: info.video, audio: info.audio };
        t.check("long: a 1920x1080 picture with sound, 3600 s plus the end card", info.video?.width === 1920 && info.video?.height === 1080 && !!info.audio && info.duration > 3600 && info.duration < 3615, JSON.stringify({ duration: info.duration, video: info.video, audio: info.audio }));
      }
      nothingLeft(t, "long", run);
      ledger({ scenario: t.result.name, label: "long", encoder: "chip", file: got, ...s, appTree, project: { frames: project?.frames } });
      keepS8(t, "long", { ...run, series: run.series.filter((_, i) => i % 10 === 0), cards: run.cards.filter((_, i) => i % 30 === 0), summary: s, file: got, appTree });
      t.note(`long: ${run.status} in ${(run.saveToEndMs / 1000).toFixed(1)} s (app's own ${s.appOwn?.elapsedSeconds ?? "-"} s); file ${got?.sha256 ?? "-"} ${got?.bytes ?? "-"} B; producers ${s.producers.length} ${JSON.stringify([...new Set(s.producers.map((p) => `${p.slices}/${p.encodeThreads}`))])}; final ${JSON.stringify(s.finals.map((f) => [f.encoder, f.readThreads]))}; memory ${JSON.stringify(s.memory)}; cap ${s.capMiB} MiB`);
      await pressInDialog(t.d, "Close").catch(() => {});
    },
  },
];

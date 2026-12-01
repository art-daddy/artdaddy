// Photos that turn while they zoom, late on a phone-shaped reel (art-daddy/backlog#276; the fix is art-daddy/artdaddy#68).
// On 0.29.1 such an export sat in "Preparing" with no picture while ffmpeg's memory grew, until the memory cap stopped it
// with nothing written: ffmpeg rendered every frame of a turning, zooming photo long before it was shown, and held them.
//
// Built the way a person builds it, in the real app: a phone video, then four big photos after it, each given Fit cover
// and Scale and Rotate keyframes in the Inspector (the stopwatch, the playhead on the photo's first and last frame, typed
// values). Exported from the Export dialog through the real Save As, and judged on what a person waits for and gets:
// - the first picture (the dialog leaves "Preparing" and its percentage moves) about when the same reel without the turns
//   shows its own: that twin is built the same way, without touching Rotate, and exported in the same window;
// - the export's ffmpeg processes, their working set read every second while they run: flat once pictures come, and
//   under twice the twin's peak;
// - the delivered file: its size and length, every frame decodes, and at frames of the late photos the picture covers
//   s*s of the canvas and spans w*cos(a) + h*sin(a) across, as the keyframes say (the twin's spans have no turn in them),
//   and inside the photo's unturned box it is what the app's own stage shows at the same frame (outside it the stage cuts
//   the turned corners off: a known bug, held as one);
// - Cancel, while it still says Preparing and midway: ffmpeg stops, its memory comes back, the dialog names no file, no
//   partial is left, and the file already at that name is untouched.
//
// Runs only when named (`run.mjs turning`): it builds two projects and exports four times (about 15 minutes). The waits
// also go to the shared timing file (e2e/lib/timing.mjs); they have no budget in e2e/timing-budgets.json because nothing
// runs this scenario nightly: the twin is its budget. Setup that is not under test (a clip placed and trimmed at a frame,
// the playhead put on a frame, the selection cleared before a picture of the stage) goes through the editor's own
// commands, as the other scenarios' setup does.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { record } from "../../../lib/timing.mjs";
import { root } from "../app.mjs";
import {
  cardState,
  canvas,
  dialogState,
  importFiles,
  openExportDialog,
  place,
  pressInDialog,
  savedTimeline,
  sleep,
  startExport,
  waitForEnd,
} from "../journey.mjs";
import { busyClip, decodesCleanly, endCardSeconds, ffmpeg, partialsIn, probe, sha256 } from "../media.mjs";
import { near, outDir } from "./01-dialog.mjs";
import { waitForPercent } from "./02-cancel.mjs";

const FPS = 30;
const W = 1080;
const H = 1920;
const LEAD_SECONDS = 6;
/** The phone video, then four photos of PHOTO frames each: the photos are the last 12 s of an 18 s reel. */
const LEAD = LEAD_SECONDS * FPS;
const PHOTO = 90;
/** Each photo zooms from SCALE[0] to SCALE[1] of the canvas over its own length; a turning one turns 0 to `turn` degrees. The
 *  picture stays inside the canvas all the way, so what it covers and how far it spans can be read off a decoded frame. */
const SCALE = [0.7, 0.45];
const PHOTOS = [
  { colour: "0xF0D060", grid: "0xA08030", turn: 15 },
  { colour: "0x60D0F0", grid: "0x3080A0", turn: -15 },
  { colour: "0xF09060", grid: "0xA05030", turn: 15 },
  { colour: "0xA0F070", grid: "0x60A040", turn: -15 },
];
/** Frames of the late photos where the picture is measured (clip-relative: start, middle, end). */
const MEASURED = [1, 44, 88];
/** Where the stage is compared with the export: the second photo's middle and the third's end. */
const STAGE_FRAMES = [LEAD + PHOTO + 44, LEAD + 2 * PHOTO + 88];
const MiB = 1024 * 1024;

const fixturesDir = () => path.join(root, "reports", "qa", "export", "fixtures");

/** Found by this scenario's QA on 1 Dec 2026 (the same mismatch is the parity case "turning-zoom"). */
const TURNED_CORNERS =
  "The preview cuts a turned picture off at its unturned box, while the export shows the whole turned picture (QA of art-daddy/artdaddy#68, 1 Dec)";

/** A 12-megapixel phone-sized photo (3024x4032): one bright colour under a darker grid. Made once and reused. */
function photoFile(i) {
  const dir = fixturesDir();
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `turning-photo-${i + 1}_3024x4032.jpg`);
  if (existsSync(file) && statSync(file).size > 0) return file;
  const { colour, grid } = PHOTOS[i];
  const r = spawnSync(
    ffmpeg(),
    ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${colour}:s=3024x4032,drawgrid=w=252:h=252:t=12:c=${grid}`,
      "-frames:v", "1", "-pix_fmt", "yuvj420p", "-q:v", "3", file],
    { windowsHide: true, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`the photo fixture could not be made: ${String(r.stderr).slice(-400)}`);
  return file;
}

const setup = (d, call) => d.eval(`Promise.resolve(window.__artdaddyTest.editor.getState().${call}).then(() => 'ok', (e) => 'threw: ' + String(e))`);

function v1Clips(project) {
  const doc = savedTimeline(project);
  const v1 = (doc?.tracks ?? []).find((t) => t.id === "v1");
  return [...(v1?.clips ?? [])].sort((a, b) => a.timeline_in - b.timeline_in);
}

/** Wait until the saved clip `id` passes `ok`; returns it. */
async function savedClip(project, id, ok, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const c = v1Clips(project).find((x) => x.id === id);
    if (c && ok(c)) return c;
    if (Date.now() > end) throw new Error(`${what}: not saved within ${ms} ms (${JSON.stringify(c ?? null).slice(0, 400)})`);
    await sleep(150);
  }
}

async function playheadAt(d, frame) {
  const r = await setup(d, `setPlayhead(${frame} / ${FPS})`);
  if (r !== "ok") throw new Error(`setPlayhead: ${r}`);
  await d.waitFor(`Math.round(window.__artdaddyTest.editor.getState().playhead * ${FPS}) === ${frame}`, 5000);
}

/** Click an Inspector number field, type a value over what it shows, and press Enter: what a person does to key a value. */
async function typeInto(d, name, value) {
  await d.click(`[role=spinbutton][aria-label="${name}"]`);
  await d.waitFor(`document.activeElement?.matches?.('input[aria-label="${name}"]') ?? false`, 5000);
  await d.key("Control+a");
  await d.type(String(value));
  await d.key("Enter");
}

const keys = (curve) => (Array.isArray(curve) ? curve.map((k) => [k.t, k.v]) : curve);

/** The reel, built through the app: import, place and trim (setup), then each photo's look in the Inspector (under test). */
async function buildReel(t, label, turning) {
  const p = await t.project(label);
  const lead = busyClip(fixturesDir(), { seconds: LEAD_SECONDS, width: W, height: H });
  const photos = PHOTOS.map((_, i) => photoFile(i));
  const t0 = performance.now();
  const lib = await importFiles(t.d, p, [lead, ...photos]);
  t.time("turning.import.five-files", performance.now() - t0);
  await place(t.d, p, lib[path.basename(lead)], "v1", 0);
  for (let i = 0; i < photos.length; i++) {
    const at = LEAD + i * PHOTO;
    await place(t.d, p, lib[path.basename(photos[i])], "v1", at);
    const c = v1Clips(p).find((x) => x.timeline_in === at);
    if (!c) throw new Error(`photo ${i + 1} is not on v1 at frame ${at}`);
    if (c.timeline_out !== at + PHOTO) {
      const r = await setup(t.d, `trimClip(${JSON.stringify(c.id)}, { timeline_out: ${at + PHOTO} })`);
      if (r !== "ok") throw new Error(`trim photo ${i + 1}: ${r}`);
      await savedClip(p, c.id, (x) => x.timeline_out === at + PHOTO, `photo ${i + 1} trimmed`);
    }
  }
  const cv = await canvas(t.d);
  t.check(`${label}: the canvas took the phone video's shape (1080x1920 at 30 fps) and the reel is 18 s`, cv.width === W && cv.height === H && cv.fps === FPS && cv.frames === LEAD + 4 * PHOTO, JSON.stringify(cv));

  const k0 = performance.now();
  const photoClips = v1Clips(p).filter((c) => c.timeline_in >= LEAD);
  for (const [i, clip] of photoClips.entries()) {
    const turn = turning ? PHOTOS[i].turn : null;
    await t.d.click(`[data-track-id] [data-clip-id="${clip.id}"]`);
    await t.d.waitFor(`window.__artdaddyTest.editor.getState().selection === ${JSON.stringify(clip.id)} && !!document.querySelector('[aria-label="keyframe rotate"]')`, 10_000);
    await t.d.select('select[aria-label="fit"]', "cover");
    await savedClip(p, clip.id, (c) => c.fit === "cover", `photo ${i + 1}: Fit cover`);
    await playheadAt(t.d, clip.timeline_in);
    await typeInto(t.d, "scale", SCALE[0]);
    await savedClip(p, clip.id, (c) => c.transform?.scale === SCALE[0], `photo ${i + 1}: Scale ${SCALE[0]}`);
    await t.d.click('[aria-label="keyframe scale"]');
    await savedClip(p, clip.id, (c) => Array.isArray(c.transform?.scale), `photo ${i + 1}: Scale keyed`);
    if (turn !== null) {
      await t.d.click('[aria-label="keyframe rotate"]');
      await savedClip(p, clip.id, (c) => Array.isArray(c.rotate), `photo ${i + 1}: Rotate keyed`);
    }
    await playheadAt(t.d, clip.timeline_out - 1);
    await typeInto(t.d, "scale", SCALE[1]);
    await savedClip(p, clip.id, (c) => c.transform?.scale?.length === 2, `photo ${i + 1}: Scale's second key`);
    if (turn !== null) {
      await typeInto(t.d, "rotate", turn);
      await savedClip(p, clip.id, (c) => c.rotate?.length === 2, `photo ${i + 1}: Rotate's second key`);
    }
  }
  t.time(`turning.inspector.${turning ? "scale-and-rotate" : "scale"}-keys-on-four-photos`, performance.now() - k0);

  // What the Inspector saved, in frames from each photo's own start.
  const saved = v1Clips(p).filter((c) => c.timeline_in >= LEAD);
  t.check(`${label}: four photos, ${PHOTO} frames each, from frame ${LEAD} on`, saved.length === 4 && saved.every((c, i) => c.kind === "image" && c.timeline_in === LEAD + i * PHOTO && c.timeline_out === LEAD + (i + 1) * PHOTO), JSON.stringify(saved.map((c) => [c.kind, c.timeline_in, c.timeline_out])));
  for (const [i, c] of saved.entries()) {
    const want = { fit: "cover", scale: [[0, SCALE[0]], [PHOTO - 1, SCALE[1]]], rotate: turning ? [[0, 0], [PHOTO - 1, PHOTOS[i].turn]] : undefined };
    const got = { fit: c.fit, scale: keys(c.transform?.scale), rotate: keys(c.rotate) };
    t.check(`${label}: photo ${i + 1} saved ${turning ? "Fit cover, Scale and Rotate keys" : "Fit cover and Scale keys, no Rotate"} at its first and last frame`, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
  }
  await setup(t.d, "select(null)");
  return p;
}

// ---- the export's ffmpeg, watched while it runs ---------------------------------------------------------------------

function parentOf(pid) {
  const r = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`], { encoding: "utf8", windowsHide: true });
  const n = Number(String(r.stdout).trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Every second: each ffmpeg the app ships that is running (working set, private bytes, Windows' own peak working set), and
 *  the PC's free memory. `stop()` returns the samples with only this app's ffmpeg in them (its children, or theirs). */
function ffmpegWatch(appPid) {
  const script =
    "$ErrorActionPreference = 'SilentlyContinue'; while ($true) { '#' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); " +
    "Get-CimInstance Win32_Process -Filter \"Name like 'artdaddy-ffmpeg%'\" | ForEach-Object { 'p:{0}:{1}:{2}:{3}:{4}' -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize, $_.PrivatePageCount, $_.PeakWorkingSetSize }; " +
    "'free:' + (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory; '.'; [Console]::Out.Flush(); Start-Sleep -Milliseconds 1000 }";
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const raw = [];
  let buffer = "";
  let cur = null;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("#")) cur = { at: Number(line.slice(1)), procs: [], free: null };
      else if (line.startsWith("p:") && cur) {
        const [pid, ppid, ws, priv, peakKb] = line.slice(2).split(":").map(Number);
        cur.procs.push({ pid, ppid, ws, priv, peak: peakKb * 1024 });
      } else if (line.startsWith("free:") && cur) cur.free = Number(line.slice(5)) * 1024;
      else if (line === "." && cur) (raw.push(cur), (cur = null));
    }
  });
  const mine = new Map();
  const isMine = (pid, ppid) => {
    if (!mine.has(pid)) mine.set(pid, ppid === appPid || (ppid !== null && parentOf(ppid) === appPid));
    return mine.get(pid);
  };
  return {
    latest: () => raw.at(-1) ?? null,
    stop() {
      child.kill();
      return raw.map((s) => {
        const procs = s.procs.filter((x) => isMine(x.pid, x.ppid));
        return {
          at: s.at,
          free: s.free,
          pids: procs.map((x) => x.pid),
          ws: procs.reduce((n, x) => n + x.ws, 0),
          priv: procs.reduce((n, x) => n + x.priv, 0),
          peak: Math.max(0, ...procs.map((x) => x.peak)),
        };
      });
    },
  };
}

/** The app's ffmpeg processes running now (its children, or theirs). */
function appFfmpeg(appPid) {
  const r = spawnSync("powershell", ["-NoProfile", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name like 'artdaddy-ffmpeg%'\" | ForEach-Object { '{0}:{1}' -f $_.ProcessId, $_.ParentProcessId }"], { encoding: "utf8", windowsHide: true });
  return String(r.stdout).split(/\r?\n/).filter(Boolean).map((l) => l.split(":").map(Number))
    .filter(([, ppid]) => ppid === appPid || parentOf(ppid) === appPid).map(([pid]) => pid);
}

async function ffmpegGone(appPid, ms = 30_000) {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    if (appFfmpeg(appPid).length === 0) return performance.now() - t0;
    await sleep(250);
  }
  return null;
}

const freeNow = () => {
  const r = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { encoding: "utf8", windowsHide: true });
  return Number(String(r.stdout).trim()) * 1024;
};
const gib = (b) => `${(b / 1024 ** 3).toFixed(2)} GiB`;

/** The encoder the app's newest finished export used, from this PC's export history (what the time estimates are made of). */
async function lastEncoder(d) {
  return d.eval(`(() => { try { const all = JSON.parse(localStorage.getItem('artdaddy-export-calibration-v4') ?? '[]');
    const last = all[all.length - 1]; return last ? String(last.encoder ?? 'unknown') : 'none'; } catch (e) { return 'unreadable: ' + e; } })()`);
}

/** Export the open project to `file` from the Export dialog, timing what a person waits for and watching ffmpeg. Graphics
 *  chip is set to Off under Advanced settings first: both reels then run on the processor (the PCs the bug stopped had no
 *  working chip), and the first export of a fresh app, which runs on the processor while the chip is still untested, cannot
 *  be weighed against a later one on the chip (the first run of this scenario did exactly that: 1.55 GB on x264 against
 *  0.67 GB on the chip). */
async function timedExport(t, label, file) {
  t.note(`PC before the ${label} export: ${await t.machine()}`);
  await openExportDialog(t.d);
  const off = '[aria-label="export video"] input[name="chip-pref"][value="off"]';
  const shown = `(() => { const e = document.querySelector('${off}'); return !!e && e.getBoundingClientRect().width > 0; })()`;
  if (!(await t.d.eval(shown))) await pressInDialog(t.d, "Advanced settings");
  const row = await t.d.waitFor(shown, 15_000).catch(() => false);
  if (row) {
    await t.d.click(off);
    await t.d.waitFor(`document.querySelector('${off}')?.checked === true`, 5000);
  } else t.note(`${label}: no Graphics chip row in the dialog; the export runs on what the app picks`);
  const watch = ffmpegWatch(t.pid);
  const { savedAt } = await startExport(t.d, t.pid, file);
  const said = [];
  let rendering = null;
  let firstPicture = null;
  let renderEnd = null;
  let end;
  let samples = [];
  try {
    end = await waitForEnd(t.d, {
      ms: 900_000,
      every: 200,
      onSample: (s) => {
        const at = performance.now() - savedAt;
        const status = s.status ?? "";
        const stage = status.replace(/\s*·?\s*\d+%/, "");
        if (stage && said.at(-1)?.stage !== stage) said.push({ at: Math.round(at), stage });
        const percent = Number(/(\d+)%/.exec(status)?.[1] ?? NaN);
        if (rendering === null && /^(Rendering|Encoding)/.test(status)) rendering = at;
        if (firstPicture === null && ((Number.isFinite(percent) && percent >= 1) || (typeof s.bar === "number" && s.bar > 0))) firstPicture = at;
        if (/^(Rendering|Encoding)/.test(status)) renderEnd = at;
      },
    });
  } finally {
    samples = watch.stop();
  }
  const total = performance.now() - savedAt;
  t.note(`${label}: the dialog said, by stage: ${said.map((x) => `${(x.at / 1000).toFixed(1)} s ${x.stage}`).join(" → ")}`);
  writeFileSync(path.join(t.dir, `${label}.memory.json`), JSON.stringify({ savedAtEpoch: Date.now() - total, samples }, null, 1));
  const startEpoch = Date.now() - total;
  const rel = (s) => s.at - startEpoch;
  const peakWs = Math.max(0, ...samples.map((s) => s.ws));
  const peakPriv = Math.max(0, ...samples.map((s) => s.priv));
  const peakOs = Math.max(0, ...samples.map((s) => s.peak));
  // Flat: over the second half of the render the working set stays within a quarter (and 256 MiB) of what it was in the
  // first fifth after the first picture. Rendering every photo frame ahead grew it the whole way to the first picture.
  let flat = null;
  if (firstPicture !== null && renderEnd !== null && renderEnd > firstPicture) {
    const span = renderEnd - firstPicture;
    const early = samples.filter((s) => rel(s) >= firstPicture && rel(s) <= firstPicture + 0.2 * span).map((s) => s.ws);
    const late = samples.filter((s) => rel(s) >= firstPicture + 0.5 * span && rel(s) <= renderEnd).map((s) => s.ws);
    if (early.length && late.length) flat = { early: Math.max(...early), late: Math.max(...late) };
  }
  const beforePicture = samples.filter((s) => firstPicture !== null && rel(s) < firstPicture).map((s) => s.ws);
  return {
    end,
    total,
    rendering,
    firstPicture,
    renderEnd,
    samples,
    peakWs,
    peakPriv,
    peakOs,
    flat,
    wsAtFirstPicture: beforePicture.length ? Math.max(...beforePicture) : 0,
    processes: new Set(samples.flatMap((s) => s.pids)).size,
    encoder: end.status === "Done" ? await lastEncoder(t.d) : null,
  };
}

// ---- the delivered file, read back -----------------------------------------------------------------------------------

/** The watermark's alpha at the output size: its pixels are left out of every measurement (the preview never draws it). */
let wmMask = null;
function watermark() {
  if (wmMask) return wmMask;
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-i", path.join(root, "src-tauri", "resources", "brand", "watermark-9x16.png"),
    "-vf", `scale=${W}:${H},format=rgba,alphaextract`, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 64 * MiB, windowsHide: true });
  if (r.status !== 0 || r.stdout.length < W * H) throw new Error(`the watermark could not be read: ${String(r.stderr).slice(-300)}`);
  wmMask = r.stdout.subarray(0, W * H);
  return wmMask;
}

/** Frame `n` of `file` (the first frame at or after (n - 0.5) / fps) as `pixFmt` raw pixels, scaled by `vf` if given. */
function frameOf(file, n, { pixFmt = "gray", vf = null, size = W * H } = {}) {
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-ss", ((n - 0.5) / FPS).toFixed(6), "-i", file, "-frames:v", "1",
    ...(vf ? ["-vf", vf] : []), "-f", "rawvideo", "-pix_fmt", pixFmt, "-"], { maxBuffer: 64 * MiB, windowsHide: true });
  if (r.status !== 0 || r.stdout.length < size) throw new Error(`frame ${n} of ${path.basename(file)} did not decode: ${String(r.stderr).slice(-300)}`);
  return r.stdout.subarray(0, size);
}

/** The photo's picture in a decoded frame: the share of the canvas it covers, and how far it spans across and down. */
function pictureIn(gray) {
  const mask = watermark();
  let lit = 0;
  let [x0, x1, y0, y1] = [W, -1, H, -1];
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (mask[i] > 8 || gray[i] <= 64) continue;
      lit++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  return { area: lit / (W * H), across: x1 - x0 + 1, down: y1 - y0 + 1 };
}

/** What the keyframes say photo i looks like at its frame k (linear keys, as the export and the preview both read them). */
function expected(k, turn) {
  const s = SCALE[0] + ((SCALE[1] - SCALE[0]) * k) / (PHOTO - 1);
  const a = (Math.abs(turn ?? 0) * k * Math.PI) / ((PHOTO - 1) * 180);
  const [bw, bh] = [s * W, s * H];
  return { area: s * s, across: bw * Math.cos(a) + bh * Math.sin(a), down: bw * Math.sin(a) + bh * Math.cos(a) };
}

function checkPictures(t, label, file, turning) {
  for (const i of [1, 2]) {
    for (const k of MEASURED) {
      const n = LEAD + i * PHOTO + k;
      const got = pictureIn(frameOf(file, n));
      const want = expected(k, turning ? PHOTOS[i].turn : null);
      const ok = Math.abs(got.area - want.area) < 0.015 && Math.abs(got.across - want.across) < 16 && Math.abs(got.down - want.down) < 16;
      t.check(
        `${label}: at frame ${n} (photo ${i + 1}, its frame ${k}) the picture has its zoom${turning ? " and its turn" : ""}`,
        ok,
        `covers ${(got.area * 100).toFixed(1)} % (keys: ${(want.area * 100).toFixed(1)} %), spans ${got.across} x ${got.down} px (keys: ${want.across.toFixed(0)} x ${want.down.toFixed(0)})`,
      );
    }
  }
}

// ---- the app's own stage, against the export ---------------------------------------------------------------------------

const GRID = [54, 96];

/** RGB means of GRID blocks (20 px squares at 1080x1920). */
function blocksOfPng(png) {
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-i", png, "-vf", `scale=${GRID[0]}:${GRID[1]}:flags=area`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 16 * MiB, windowsHide: true });
  if (r.status !== 0) throw new Error(`could not read ${png}: ${String(r.stderr).slice(-300)}`);
  return r.stdout.subarray(0, GRID[0] * GRID[1] * 3);
}

/** Blocks the watermark touches, left out of the comparison. */
let wmBlocks = null;
function watermarkBlocks() {
  if (wmBlocks) return wmBlocks;
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-i", path.join(root, "src-tauri", "resources", "brand", "watermark-9x16.png"),
    "-vf", `format=rgba,alphaextract,scale=${GRID[0]}:${GRID[1]}:flags=area`, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 16 * MiB, windowsHide: true });
  wmBlocks = r.stdout.subarray(0, GRID[0] * GRID[1]);
  return wmBlocks;
}

/** Mean difference (0-255) and the share of blocks more than 60 apart, over the blocks the watermark leaves alone: inside
 *  the photo's unturned box (one block in from its edges) and, outside it, how many blocks are that far apart. */
function blockDifference(a, b, scale) {
  const skip = watermarkBlocks();
  const [gw, gh] = GRID;
  const box = { x0: Math.ceil((gw - scale * gw) / 2) + 1, x1: Math.floor((gw + scale * gw) / 2) - 1, y0: Math.ceil((gh - scale * gh) / 2) + 1, y1: Math.floor((gh + scale * gh) / 2) - 1 };
  let sum = 0;
  let n = 0;
  let far = 0;
  let farOutside = 0;
  for (let y = 0; y < gh; y++)
    for (let x = 0; x < gw; x++) {
      const i = y * gw + x;
      if (skip[i] > 1) continue;
      const d = (Math.abs(a[3 * i] - b[3 * i]) + Math.abs(a[3 * i + 1] - b[3 * i + 1]) + Math.abs(a[3 * i + 2] - b[3 * i + 2])) / 3;
      const inBox = x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1;
      const onEdge = !inBox && x >= box.x0 - 2 && x < box.x1 + 2 && y >= box.y0 - 2 && y < box.y1 + 2;
      if (inBox) {
        sum += d;
        n++;
        if (d > 60) far++;
      } else if (!onEdge && d > 60) farOutside++;
    }
  return { mean: sum / n, far: far / n, farOutside };
}

/** The stage's picture at timeline frame `frame`: nothing selected, the playhead there, captured once two looks agree. */
async function stagePicture(t, frame, name) {
  await setup(t.d, "select(null)");
  await playheadAt(t.d, frame);
  const rect = await t.d.eval(`(() => { const tabs = document.querySelector('[role=tablist][aria-label="preview tabs"]');
    const c = tabs?.parentElement?.querySelector('canvas'); if (!c) return null; const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  if (!rect || rect.width < 50) throw new Error(`the stage's canvas is not on screen: ${JSON.stringify(rect)}`);
  let last = null;
  let settled = null;
  for (let i = 0; i < 25 && settled === null; i++) {
    await sleep(600);
    const { data } = await t.d.cdp.send("Page.captureScreenshot", { format: "png", clip: { ...rect, scale: 1 } });
    if (data === last) settled = data;
    last = data;
  }
  const png = path.join(t.dir, `${name}.stage.png`);
  writeFileSync(png, Buffer.from(settled ?? last, "base64"));
  if (settled === null) t.note(`the stage at frame ${frame} never held still for 600 ms; compared its last picture`);
  return png;
}

function exportBlocks(t, file, n, name) {
  const png = path.join(t.dir, `${name}.export.png`);
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-y", "-ss", ((n - 0.5) / FPS).toFixed(6), "-i", file, "-frames:v", "1", png], { windowsHide: true });
  if (r.status !== 0) throw new Error(`frame ${n} could not be saved: ${String(r.stderr).slice(-300)}`);
  return blocksOfPng(png);
}

// ---- cancelling it ------------------------------------------------------------------------------------------------

async function cancelRun(t, label, file, { at }) {
  const old = existsSync(file) ? await sha256(file) : null;
  const freeBefore = freeNow();
  await openExportDialog(t.d);
  const { savedAt } = await startExport(t.d, t.pid, file, { overwrite: old !== null });
  let saidAtCancel;
  if (at === "preparing") {
    saidAtCancel = await t.d.waitFor(`(() => { const s = document.querySelector('[aria-label="export video"] [data-testid=export-status]')?.innerText ?? ''; return s ? s : null; })()`, 30_000, 50);
  } else {
    saidAtCancel = await waitForPercent(t.d, 25, 300_000);
  }
  const running = appFfmpeg(t.pid);
  const freeAtCancel = freeNow();
  t.note(`${label}: cancelled ${((performance.now() - savedAt) / 1000).toFixed(1)} s after Save, when the dialog said "${saidAtCancel}"; ${running.length} ffmpeg running; PC free memory ${gib(freeBefore)} before, ${gib(freeAtCancel)} at Cancel`);
  if (at !== "preparing") t.check(`${label}: an ffmpeg is running for it when Cancel is pressed`, running.length >= 1, `${running.length} process(es)`);
  const c0 = performance.now();
  await pressInDialog(t.d, "Cancel render");
  const end = await waitForEnd(t.d, { ms: 60_000, every: 100 });
  const toCancelled = performance.now() - c0;
  const gone = await ffmpegGone(t.pid);
  const stopped = gone === null ? null : gone + toCancelled;
  await sleep(3000);
  const freeAfter = freeNow();
  t.time(`turning.cancel-${at}.to-dialog-cancelled`, toCancelled);
  if (stopped !== null) {
    t.time(`turning.cancel-${at}.to-ffmpeg-stopped`, stopped);
    record(`export: cancel a turning-photo export ${at === "preparing" ? "while it prepares" : "midway"}, to its ffmpeg stopped (dev build)`, stopped);
  }
  t.check(`${label}: the dialog says Cancelled and names no saved file`, end.status === "Cancelled" && !end.saved, end.all);
  t.check(`${label}: every ffmpeg of the export stopped within 10 s of Cancel`, stopped !== null && stopped < 10_000, stopped === null ? `still running 30 s on: ${appFfmpeg(t.pid).join(", ")}` : `${Math.round(stopped)} ms`);
  t.check(`${label}: the memory came back (PC free memory 3 s after ffmpeg stopped is within 512 MiB of before the export)`, freeAfter >= freeBefore - 512 * MiB, `${gib(freeBefore)} before, ${gib(freeAtCancel)} at Cancel, ${gib(freeAfter)} after`);
  t.check(`${label}: the queue lists it as Cancelled`, end.queue.some((r) => r.name === path.basename(file) && /Cancelled/.test(r.text)), JSON.stringify(end.queue));
  const card = await cardState(t.d);
  t.check(`${label}: nothing offers it as exported`, !(card?.text ?? "").includes(`Exported “${path.basename(file)}”`), card?.text ?? "no card");
  if (old !== null) t.check(`${label}: the file already at that name is untouched`, (await sha256(file)) === old);
  else t.check(`${label}: no file was written at that name`, !existsSync(file));
  t.check(`${label}: no partial is left beside it`, partialsIn(path.dirname(file)).length === 0, partialsIn(path.dirname(file)).join(", "));
  await pressInDialog(t.d, "Close");
}

/** Run one part of the journey; a part that fails is a failed check, the app is put back as a person would leave it (no
 *  export running, the dialog closed), and the later parts still run. */
async function phase(t, name, fn) {
  try {
    return await fn();
  } catch (e) {
    t.check(`${name}: ran to its end`, false, String(e?.message ?? e).split("\n")[0]);
    await t.shot(`error-${name.replace(/\W+/g, "-")}`).catch(() => {});
    try {
      const s = await dialogState(t.d);
      if (s.open && s.buttons.includes("Cancel render")) {
        await pressInDialog(t.d, "Cancel render");
        await waitForEnd(t.d, { ms: 60_000 });
      }
      if ((await dialogState(t.d)).open) await pressInDialog(t.d, "Close").catch(() => t.d.key("Escape"));
    } catch {
      /* the next part starts from wherever this left the app */
    }
    return null;
  }
}

/** The turned reel's file, judged: what it holds, and what the stage showed at the same frames. */
function judgeTurned(t, file, stage) {
  const card = endCardSeconds(W, H);
  const info = probe(file);
  t.check("turned: the file is 1080x1920 at 30 fps, the reel's 18 s plus the end card", info.video?.width === W && info.video?.height === H && near(info.video?.fps ?? 0, FPS, 0.01) && near(info.duration, 18 + card, 0.3), `${JSON.stringify(info.video)} ${info.duration} s`);
  const decoded = decodesCleanly(file);
  t.check("turned: every frame decodes without an error", decoded.ok, decoded.errors);
  checkPictures(t, "turned", file, true);
  // The stage against the file at the same frame. Inside the photo's unturned box both painters draw the same picture;
  // outside it the preview cuts the turned corners off, which the export keeps (a known bug, not this fix's).
  const scaleAt = (f) => SCALE[0] + ((SCALE[1] - SCALE[0]) * ((f - LEAD) % PHOTO)) / (PHOTO - 1);
  for (const f of STAGE_FRAMES) {
    const d = blockDifference(blocksOfPng(stage[f]), exportBlocks(t, file, f, `turned@${f}`), scaleAt(f));
    t.check(`turned: at frame ${f}, inside the photo's box, the file shows what the stage showed (turn, zoom and colours)`, d.mean <= 8 && d.far <= 0.05, `mean ${d.mean.toFixed(1)} of 255, ${(d.far * 100).toFixed(1)} % of blocks over 60 apart`);
    t.knownBug(TURNED_CORNERS, `turned: at frame ${f}, outside the photo's box, the stage shows the turned corners the file has`, d.farOutside === 0, `${d.farOutside} blocks over 60 apart outside the box`);
  }
  // The comparison can tell two moments apart: the stage at the first frame against the file at the second.
  const [f1, f2] = STAGE_FRAMES;
  const cross = blockDifference(blocksOfPng(stage[f1]), exportBlocks(t, file, f2, `turned@${f2}-control`), scaleAt(f1));
  t.check("turned: the comparison tells two moments apart (the stage at one frame against the file at another differs)", !(cross.mean <= 8 && cross.far <= 0.05), `mean ${cross.mean.toFixed(1)}, ${(cross.far * 100).toFixed(1)} % far`);
}

export const scenarios = [
  {
    name: "turning-photos",
    group: "turning",
    named: true,
    needsMcp: true,
    async run(t) {
      const out = outDir(t);
      const stage = await phase(t, "turned: build the reel in the Inspector, then look at the stage", async () => {
        await buildReel(t, "turning photos", true);
        // The stage first, while the project is fresh: what the person saw before exporting.
        const shots = {};
        for (const f of STAGE_FRAMES) shots[f] = await stagePicture(t, f, `turned@${f}`);
        return shots;
      });
      if (!stage) return;

      const quiet = await t.waitQuiet();
      t.note(`PC before the timed exports: ${quiet.quiet ? "quiet" : "NOT quiet"}: ${quiet.said}`);
      if (!quiet.quiet && process.env.ARTDADDY_QA_ALLOW_BUSY !== "1") {
        t.notRun(`the PC never got quiet enough to time an export (${quiet.said})`);
        return;
      }
      const turnedFile = path.join(out, "turning photos.mp4");
      const a = await phase(t, "turned: export", async () => {
        const r = await timedExport(t, "turned", turnedFile);
        t.check("turned: the export finished", r.end.status === "Done" && r.end.saved === `Saved to ${turnedFile}`, r.end.saved ?? r.end.all);
        await pressInDialog(t.d, "Close");
        return r;
      });
      if (a?.end.status === "Done") await phase(t, "turned: the file", async () => judgeTurned(t, turnedFile, stage));

      // Cancel, on the same reel: while it prepares, and midway over a file that is already there.
      await phase(t, "cancel while preparing", () => cancelRun(t, "cancel while preparing", path.join(out, "cancel early.mp4"), { at: "preparing" }));
      await phase(t, "cancel midway", async () => {
        const midway = path.join(out, "cancel midway.mp4");
        copyFileSync(t.fixtures.red(), midway);
        await cancelRun(t, "cancel midway", midway, { at: "midway" });
      });

      // The twin: the same reel, Rotate never touched.
      const twinFile = path.join(out, "unturned twin.mp4");
      const b = await phase(t, "twin: build and export", async () => {
        await buildReel(t, "unturned twin", false);
        const r = await timedExport(t, "twin", twinFile);
        t.check("twin: the export finished", r.end.status === "Done", r.end.all);
        await pressInDialog(t.d, "Close");
        if (r.end.status === "Done") checkPictures(t, "twin", twinFile, false);
        return r;
      });

      for (const [label, r] of [["turned", a], ["twin", b]]) {
        if (!r) continue;
        t.time(`turning.${label}.save-to-done`, r.total, { peakWorkingSet: r.peakWs, peakPrivate: r.peakPriv, peakOs: r.peakOs, processes: r.processes, encoder: r.encoder });
        if (r.rendering !== null) t.time(`turning.${label}.save-to-rendering`, r.rendering);
        if (r.firstPicture !== null) t.time(`turning.${label}.save-to-first-picture`, r.firstPicture);
        t.note(`${label}: first picture ${r.firstPicture === null ? "never" : `${(r.firstPicture / 1000).toFixed(1)} s`} after Save, done at ${(r.total / 1000).toFixed(1)} s; ffmpeg peak working set ${gib(r.peakWs)} (Windows' own peak ${gib(r.peakOs)}), private ${gib(r.peakPriv)}, ${r.processes} process(es); ${r.flat ? `working set early ${gib(r.flat.early)}, late ${gib(r.flat.late)}` : "no flat reading"}`);
        const name = label === "turned" ? "export: photos that turn and zoom, late on an 18 s phone reel" : "export: the same reel without the turns";
        if (r.end.status === "Done") {
          if (r.firstPicture !== null) record(`${name}, Save to the first picture (dev build)`, r.firstPicture);
          record(`${name}, Save to done (dev build)`, r.total);
        }
      }
      if (!a || !b) return;
      t.check("both reels ran on the same encoder, so their memory can be weighed against each other", a.encoder === b.encoder, `turned ${a.encoder}, twin ${b.encoder}`);
      t.check("the turned reel shows its first picture about when the unturned twin does (within twice its time plus 2 s)", a.firstPicture !== null && b.firstPicture !== null && a.firstPicture < 2 * b.firstPicture + 2000, `turned ${a.firstPicture} ms, twin ${b.firstPicture} ms`);
      t.check("the turned reel's ffmpeg working set stays under twice the twin's peak", a.peakWs > 0 && b.peakWs > 0 && a.peakWs < 2 * b.peakWs && a.peakOs < 2 * Math.max(b.peakOs, b.peakWs), `turned ${gib(a.peakWs)} (OS peak ${gib(a.peakOs)}), twin ${gib(b.peakWs)} (OS peak ${gib(b.peakOs)})`);
      t.check("the turned reel's ffmpeg working set is flat once pictures come (the render's second half within a quarter and 256 MiB of its start)", !!a.flat && a.flat.late <= a.flat.early * 1.25 + 256 * MiB, a.flat ? `${gib(a.flat.early)} then ${gib(a.flat.late)}` : "no reading");
      // The total is recorded, not judged against the twin: turning a big picture on every frame costs time of its own, so the
      // ratio grows with the share of the reel that turns (two thirds here). What the fix must not do is hold the first picture
      // back or let memory climb, which the checks above judge; 0.29.1 did both.
      t.note(`total: turned ${(a.total / 1000).toFixed(1)} s, twin ${(b.total / 1000).toFixed(1)} s (${(a.total / b.total).toFixed(2)} times)`);
    },
  },
];
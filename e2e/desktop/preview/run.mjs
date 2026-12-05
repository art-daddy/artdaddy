// The preview lane: QA of art-daddy/backlog#294 (H.264 originals play in a RELEASE build) in the real app, on this
// PC's WebView2 and graphics chip, judged on what the stage draws (every test clip carries its frame number; stage.mjs
// reads it from each frame the preview commits) and on the project's files (the preview copies and the markers in
// internals/cache/proxies). One invocation is one app session on one built page:
//
//   node --experimental-websocket e2e/desktop/preview/run.mjs --label branch --dist <built page> --exe <staged shell>
//        --media <clips folder> --out <run folder> --scenarios proof,first,kinds,... [--round 1] [--state <file>]
//
// Build the page with app.mjs buildPage (vite build --mode e2e: the field's kind of build) and the shell with
// buildShell; make the clips with media.mjs ensureMedia. Run it inside the real-app slot
// (python <wiki>/scripts/dispatch.py slot real-app --item <item> -- <command>). It refuses to start while another
// ArtDaddy holds the MCP port (19787); when another program holds it (an eval host), the app's MCP door is opened on the
// lane's side port instead (app.mjs openMcpDoor). Projects are named <prefix>-... (--prefix, default sweep_qa101, always
// sweep_...); the lane removes the ones it made
// when it ends, except the old-copies project, which lives across runs until a run with --scenarios cleanup.
//
// Scenarios: proof (the build's kind, from the markers and the app's own log), first (time to the first picture of
// each clip; with --smooth also seeks, a scrub, 20 s of playback and memory), kinds (H.264 the check clip does not
// prove, and what WebView2 answers to VideoDecoder.isConfigSupported for each), window (what the stage shows before
// such a file is looked at), containers, hevc (poster while the copy is made, reads of the original), rotation,
// accuracy (VFR and open-GOP B-frames), export, many (20 videos at once), old-create / old-reopen (copies made under a
// failing check), interrupt (the app closed during a copy).
//
// For art-daddy/artdaddy#104 (the HEVC check, and a seek into an open GOP): proof also imports an 8-bit HEVC and asks
// the web view about HEVC; hevckinds (every HEVC kind at 1080p and 4K: the copy, the poster before it, the markers and
// the copy's bytes, to compare builds), first --smooth --given (the frame shown at given frames, among them the
// pictures that lead an open GOP's keyframe, against ffmpeg's), mixed (H.264 originals and HEVC copies cut together,
// played across every cut), frag (fragmented MP4s played to their end and scrubbed across a late fragment), export
// --export-files (which two clips), and old-create / old-reopen with --set frag (a fragmented H.264 approved on one
// build, reopened on another).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { startBackend } from "../export/backend.mjs";
import { projectsRoot } from "../webdriver.mjs";
import {
  API_PORT,
  App,
  IDENTIFIER,
  Mcp,
  mcpPortHolder,
  openMcpDoor,
  processInfo,
  memWindow,
  otherApps,
  startMemSampler,
  startPage,
  watchWorkers,
} from "./app.mjs";
import * as M from "./media.mjs";
import { stopAndVerify } from "./shutdown.mjs";
import * as S from "./stage.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const LABEL = arg("label");
const DIST = arg("dist");
const EXE = arg("exe");
const MEDIA = arg("media");
const OUT = arg("out");
const ROUND = Number(arg("round", "1"));
const STATE = arg("state", OUT ? path.join(path.dirname(OUT), "old-project.json") : "");
const SCEN = (arg("scenarios", "proof") ?? "").split(",").filter(Boolean);
const CLIPS = (arg("clips", "phone1080_g30.mp4,phone4k_g30_45m.mp4,screen1080_g300.mp4") ?? "")
  .split(",")
  .filter(Boolean);
const SMOOTH = argv.includes("--smooth");
/** Project names start with this; the lane removes only projects of its own prefix, and only sweep_ ones. */
const PREFIX = arg("prefix", "sweep_qa101");
if (!PREFIX.startsWith("sweep_")) throw new Error("--prefix must start with sweep_");
/** Frames whose picture --smooth also checks, each set by a click on the transport at its exact time (frames on the
 *  transport's 0.05 s grid: a multiple of 3 at 30 fps). */
const GIVEN = (arg("given", "") ?? "").split(",").filter(Boolean).map(Number);
const EXPORT_FILES = (arg("export-files", "phone1080_g30.mp4,k_high10.mp4") ?? "").split(",");
/** Which project old-create / old-reopen keep across runs: main (copies and originals of every codec) or frag. */
const SET = arg("set", "main");
/** The files of each kept project, the seconds each clip takes on its timeline, where in a clip a seek lands, and how
 *  long it may wait for its frame. A fragmented clip is placed whole and played to its end. */
const OLD_SETS = {
  main: {
    files: [
      "phone1080_g30.mp4",
      "k_high10.mp4",
      "hv8_hvc1_1080.mp4",
      "hv10_1080.mp4",
      "vp9_360.mp4",
    ],
    clip: 5,
    seekAt: 1.5,
    seekMs: 120_000,
  },
  frag: {
    files: ["frag_h264_1080.mp4", "frag_h264_late.mp4"],
    clip: 12,
    seekAt: 0.5,
    seekMs: 20_000,
    playThrough: true,
  },
};
if (!OLD_SETS[SET]) throw new Error(`--set is one of ${Object.keys(OLD_SETS).join(", ")}`);
const stateFile = () =>
  SET === "main" ? STATE : path.join(path.dirname(STATE), `old-${SET}-project.json`);
if (!LABEL || !DIST || !EXE || !MEDIA || !OUT)
  throw new Error("--label, --dist, --exe, --media and --out are required");
mkdirSync(OUT, { recursive: true });
const tag = `${LABEL}-r${ROUND}`;
const media = (name) => path.join(MEDIA, name);

const report = {
  lane: "e2e/desktop/preview",
  label: LABEL,
  round: ROUND,
  started: new Date().toISOString(),
  build: {},
  results: {},
  checks: [],
};
let failed = 0;
function check(label, ok, detail = "") {
  report.checks.push({
    label,
    ok: !!ok,
    detail: typeof detail === "string" ? detail : JSON.stringify(detail),
  });
  if (!ok) failed += 1;
  console.log(
    `  ${ok ? "ok  " : "FAIL"} ${label}${detail !== "" ? ` - ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`,
  );
  return !!ok;
}
const save = () =>
  writeFileSync(path.join(OUT, `report-${tag}.json`), JSON.stringify(report, null, 1));

// ---- project files

const projectDir = (id) => path.join(projectsRoot(), id);
function proxies(id) {
  const dir = path.join(projectDir(id), "internals", "cache", "proxies");
  const files = existsSync(dir) ? readdirSync(dir) : [];
  const stat = (f) => {
    try {
      const s = statSync(path.join(dir, f));
      return { f, bytes: s.size, mtime: s.mtimeMs };
    } catch {
      return { f, bytes: null, mtime: null };
    }
  };
  return {
    copies: files.filter((f) => /\.r\d+\.mp4$/.test(f) && !/\.tmp-/.test(f)).map(stat),
    tmps: files.filter((f) => /\.tmp-/.test(f)).map(stat),
    webok: files.filter((f) => f.endsWith(".webok")),
    webno: files.filter((f) => f.endsWith(".webno")),
    other: files.filter((f) => !/\.(webok|webno|mp4)$/.test(f)),
  };
}
function posters(id) {
  const dir = path.join(projectDir(id), "internals", "cache", "posters");
  return existsSync(dir) ? readdirSync(dir).filter((f) => !/\.tmp-/.test(f)) : [];
}
/** Wait until the proxies folder has not changed for 5 s (what a build looks at again after a project opens has been
 *  looked at), at most `ms`. Returns how long that took and the listing. */
async function settleProxies(id, ms) {
  const t0 = Date.now();
  const key = () => JSON.stringify(proxies(id));
  let last = key();
  let since = Date.now();
  while (Date.now() - t0 < ms && Date.now() - since < 5000) {
    await sleep(500);
    const now = key();
    if (now !== last) {
      last = now;
      since = Date.now();
    }
  }
  return { ms: Date.now() - t0, quiet: Date.now() - since >= 5000 };
}
const created = [];

// ---- the app's own record of what it decided, per file

/** key -> file name, from "[mediaProxy] processImported source=... key=K abs=A". */
function keysToFiles(app) {
  const map = {};
  for (const l of app.lines(/\[mediaProxy\] processImported/)) {
    const m = /key=(\S+) abs=(.+)$/.exec(l);
    if (m) map[m[1]] = path.basename(m[2].trim());
  }
  return map;
}
/** What the app said about `file`: its proxy decision and how the preview resolved it. */
function decisions(app, file, since = 0) {
  const keys = keysToFiles(app);
  const mine = Object.keys(keys).filter((k) => keys[k] === file);
  const base = path.basename(file);
  return {
    proxyCheck: app
      .lines(/\[mediaProxy\] proxy check/, since)
      .filter((l) => mine.some((k) => l.includes(`key=${k} `))),
    resolve: app
      .lines(/\[resolve\]/, since)
      .filter((l) => l.includes(base) || mine.some((k) => l.includes(k))),
  };
}
/** Each file's markers and copy, named by the file the app logged for its key. */
function byFile(px) {
  const keys = keysToFiles(app);
  const out = {};
  const add = (name, what) => {
    const key = name.split(".")[0];
    const file = keys[key] ?? `key ${key}`;
    out[file] ??= { webok: [], webno: [], copy: false };
    if (what === "copy") out[file].copy = true;
    else out[file][what].push(name.slice(key.length + 1));
  };
  for (const f of px.webok) add(f, "webok");
  for (const f of px.webno) add(f, "webno");
  for (const c of px.copies) add(c.f, "copy");
  return out;
}

// ---- one project, one clip

let app;
/** Whether the page under test carries the HEVC check (#104): its markers then name the HEVC answer too. */
let HAS_HEVC = false;
/** What the running scenario has found so far: kept with its error if it fails half-way (an app that ends mid-way). */
let PARTIAL = {};
/** STATUS_HEAP_CORRUPTION, 0xC0000374, as a Windows process exit code. */
const HEAP_CORRUPTION = 3221226356;
/** Such an exit was art-daddy/backlog#285 (Tauri's Windows runtime freed its event-loop runner while other threads still
 *  used it), reported here as an expected failure until the Tauri 2.13 upgrade fixed it. It now fails the scenario like
 *  any other end of the app, and the report names the card. */
const HEAP_NOTE =
  "heap corruption (0xC0000374), the crash of art-daddy/backlog#285, fixed by the Tauri 2.13 upgrade: is it back?";
let mcp;
let memFile;
let d;

async function newProject(name) {
  const r = await mcp.tool("manage_project", { action: "create", name, aspect: "16:9", fps: 30 });
  if (!r?.created || r.ready !== true)
    throw new Error(`the project did not open: ${JSON.stringify(r)}`);
  created.push(r.created);
  await d.waitFor(
    `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(r.created)}`,
    60_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  return r.created;
}
async function openProject(id) {
  const r = await mcp.tool("manage_project", { action: "open", id });
  if (r?.ready !== true) throw new Error(`the project did not open: ${JSON.stringify(r)}`);
  await d.waitFor(
    `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(id)}`,
    60_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  await S.installProbe(d);
}
/** add_clips, then watch the stage: its canvas exists once the timeline has something on it. */
async function place(args) {
  const r = await mcp.tool("add_clips", args);
  await S.installProbe(d);
  return r;
}
const refOf = (imp) => imp?.media_ref ?? imp?.imported?.[0]?.media_ref ?? null;
async function importFile(file) {
  const imp = await mcp.tool("import_media", { source: { path: file } });
  const ref = refOf(imp);
  if (!ref) throw new Error(`no media_ref for ${file}: ${JSON.stringify(imp).slice(0, 300)}`);
  return ref;
}
async function lengthAtLeast(seconds, ms = 60_000) {
  return d.waitFor(
    `(() => { const s = [...document.querySelectorAll('span')].map((e) => e.textContent.trim())
    .find((t) => /^\\d+\\.\\d\\ds \\/ \\d+\\.\\d\\ds$/.test(t)); const n = s ? Number(s.split('/ ')[1].replace('s', '')) : 0;
    return n >= ${seconds} ? n : null; })()`,
    ms,
  );
}

/** Put the playhead at `seconds` and wait for the stage to draw the source frame there: frame numbers within one of
 *  (seconds - start) x fps, `start` being where the clip begins on the timeline (each clip numbers its frames from 0). */
async function seekAndWait(seconds, { fps = 30, start = 0, ms = 15_000 } = {}) {
  const p = await S.pageNow(d);
  const at = await S.clickTransport(d, seconds);
  const want = Math.round((at - start) * fps);
  const hit = await S.waitN(d, want - 1, want + 1, p, ms);
  const press = (await S.pointerSince(d, p)).find((x) => x.type === "pointerdown");
  return {
    target: +seconds.toFixed(2),
    at,
    want,
    n: hit?.n ?? null,
    ms: hit && press ? Math.round(hit.t - press.t) : null,
  };
}

/** The stage now, as a PNG, and how it compares with ffmpeg's decode of the same frame: the frame its barcode names,
 *  or `nHint` (the frame the stage probe read from the canvas) where something on the page covers the barcode (the
 *  "Processing imported" pill sits over its right end while copies are made). */
function frameMatch(png, file, { matrix = "bt709", range = "tv" } = {}, nHint = null) {
  const read = M.pngFrameNumber(png);
  const n = read ?? nHint;
  if (n === null || n === undefined) return { n: null, diff: null };
  return {
    n,
    from: read === null ? "probe" : "picture",
    diff: M.rgbDiff(M.pngRgb(png), M.ffmpegFrameRgb(file, { index: n, matrix, range })),
  };
}

// Ten seek times per clip, the same for every build and round (a fixed generator).
function seekTimes(len, seed) {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  return Array.from({ length: 10 }, () => +(1 + rnd() * (len - 2)).toFixed(2));
}
const seedOf = (name) => [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

async function smoothness(file, len) {
  const out = { seeks: [] };
  for (const t of seekTimes(len, seedOf(path.basename(file))))
    out.seeks.push(await seekAndWait(t, { ms: 10_000 }));
  // A scrub: press at 5 s, drag to 15 s over 2 s, release.
  await seekAndWait(5);
  const p1 = await S.pageNow(d);
  const end = await S.dragTransport(d, 5, Math.min(15, len - 1), 2000, 40);
  const ptr = await S.pointerSince(d, p1);
  const down = ptr.find((x) => x.type === "pointerdown");
  const up = ptr.find((x) => x.type === "pointerup");
  const want = Math.round(end * 30);
  const hit = await S.waitN(d, want - 1, want + 1, up?.t ?? p1, 10_000);
  const during = down && up ? await S.framesSince(d, down.t, up.t) : [];
  out.scrub = {
    to: end,
    dragMs: down && up ? Math.round(up.t - down.t) : null,
    during: S.summarise(during),
    settleMs: hit && up ? Math.round(hit.t - up.t) : null,
  };
  // 20 s of playback from 2 s.
  await seekAndWait(2);
  const ph0 = await S.playhead(d);
  const T1 = Date.now();
  const pp = await S.pageNow(d);
  await S.pressPlay(d);
  await sleep(20_000);
  await S.pressPause(d);
  const pp2 = await S.pageNow(d);
  const ph1 = await S.playhead(d);
  const frames = await S.framesSince(d, pp, pp2);
  const sum = S.summarise(frames);
  out.playback = {
    wallMs: Math.round(pp2 - pp),
    playheadFrom: ph0,
    playheadTo: ph1,
    expectedFrames: Math.round((ph1 - ph0) * 30),
    ...sum,
    shownPerExpected:
      sum.distinct && ph1 > ph0 ? +(sum.distinct / ((ph1 - ph0) * 30)).toFixed(3) : null,
    // Where the picture stood still: [ms after Play, frame shown, how long it stayed] for every stay of 150 ms or more.
    stays: frames
      .filter((f) => f.n !== null)
      .reduce((acc, f) => {
        const last = acc[acc.length - 1];
        if (last && last.n === f.n) last.until = f.t;
        else acc.push({ n: f.n, t: f.t, until: f.t });
        return acc;
      }, [])
      .filter((s) => s.until - s.t >= 150)
      .map((s) => [Math.round(s.t - pp), s.n, Math.round(s.until - s.t)])
      .slice(0, 40),
    memory: memWindow(memFile, T1, Date.now()),
  };
  if (GIVEN.length) out.given = await givenFrames(file, len);
  return out;
}

const sha16 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);

/** Click the transport at exactly `seconds` (a time on its 0.05 s grid): a click that lands on the step beside it is
 *  made again a little to the side, as a person nudges the pointer. Returns where the playhead landed. */
async function clickExact(seconds) {
  let at = await S.clickTransport(d, seconds);
  for (const dx of [0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2]) {
    if (Math.abs(at - seconds) < 1e-6) break;
    at = await S.clickTransport(d, seconds, dx);
  }
  return at;
}

/** The picture at each --given frame of `file` (placed at 0 at 30 fps): the playhead set to the frame's own time by a
 *  click, then the frame the stage settles on, against ffmpeg's decode of that frame (from the file's start). Among
 *  them, for an open-GOP file, the pictures that lead a keyframe (decoded after it, shown before it): #104 starts
 *  their decoder at the keyframe before. */
async function givenFrames(file, len, fps = 30) {
  const frames = GIVEN.filter((k) => k / fps < len - 0.5);
  for (const k of frames) M.frameRef(file, k);
  await sleep(1500);
  const out = [];
  for (const k of frames) {
    // A click on the transport's thumb does not move it: a target within a second of where the playhead stands is
    // reached from the far side of the clip.
    if (Math.abs((await S.playhead(d)) - k / fps) < 1) {
      await S.clickTransport(d, k / fps < len / 2 ? len - 2 : 1);
      await sleep(400);
    }
    const p = await S.pageNow(d);
    const at = await clickExact(k / fps);
    const want = Math.round(at * fps);
    const hit = await S.waitN(d, want, want, p, 15_000);
    await sleep(600);
    const shown = (await S.framesSince(d, p)).filter((x) => x.n !== null).pop()?.n ?? null;
    const press = (await S.pointerSince(d, p)).filter((x) => x.type === "pointerdown").pop();
    const ref = M.frameRef(file, want);
    // The picture too: a leading picture decoded without the frames it refers to can carry the right barcode over a
    // wrong picture.
    const png = path.join(OUT, `${tag}-given-${path.basename(file)}-${k}.png`);
    await S.captureStage(d, png);
    out.push({
      frame: k,
      at,
      onFrame: Math.abs(at * fps - want) < 1e-6,
      want,
      ffmpeg: ref.n,
      shown,
      exact: shown === want && ref.n === want,
      exactMs: hit && press ? Math.round(hit.t - press.t) : null,
      diff: M.rgbDiff(M.pngRgb(png), ref.rgb),
    });
  }
  return out;
}

/** Play the clip at [start, start + len) on the timeline from its first frame to its end at 1x, then scrub across it
 *  from 1 s to 2 s before its end: what the stage drew, read from the barcodes (the clip's frame n at start + n/fps).
 *  It plays when the last frames show, the picture never stands still for a second or goes black on the way, and the
 *  scrub shows frames past its first two seconds and settles on the frame where it ends. */
async function playThrough(start, len, fps = 30) {
  const total = Math.round(len * fps);
  const first = await seekAndWait(start + 0.1, { fps, start, ms: 20_000 });
  const pp = await S.pageNow(d);
  await S.pressPlay(d);
  await sleep((len + 1.2) * 1000);
  if (await d.hasText("pause", "button")) await S.pressPause(d);
  const pp2 = await S.pageNow(d);
  const frames = await S.framesSince(d, pp, pp2);
  // The clip's own time on screen: from Play until a moment before its end (the timeline ends with it).
  const inClip = frames.filter((f) => f.t <= pp + (len - 0.1 - 0.3) * 1000);
  let maxN = -1;
  let lastT = null;
  let maxStallMs = 0;
  let stallAfterN = null;
  for (const f of frames) {
    if (f.n === null || f.n <= maxN) continue;
    if (lastT !== null && f.t - lastT > maxStallMs) {
      maxStallMs = Math.round(f.t - lastT);
      stallAfterN = maxN;
    }
    maxN = f.n;
    lastT = f.t;
  }
  const play = {
    ...S.summarise(frames),
    totalFrames: total,
    lastN: maxN,
    reachedEnd: maxN >= total - 4,
    // A stand-still before the end counts; the wait after the last frame (the timeline is over) does not.
    maxStallMs,
    stallAfterN,
    blackInClip: inClip.filter((f) => f.mean < 12).length,
    lastNewFrameAfterMs: lastT !== null ? Math.round(lastT - pp) : null,
  };
  await seekAndWait(start + 1, { fps, start, ms: 30_000 });
  const p1 = await S.pageNow(d);
  const to = await S.dragTransport(d, start + 1, start + len - 2, 2000, 40);
  const ptr = await S.pointerSince(d, p1);
  const down = ptr.find((x) => x.type === "pointerdown");
  const up = ptr.find((x) => x.type === "pointerup");
  const want = Math.round((to - start) * fps);
  const hit = await S.waitN(d, want - 1, want + 1, up?.t ?? p1, 15_000);
  const during = down && up ? await S.framesSince(d, down.t, up.t + 15_000) : [];
  // A drag that ends on a frame already drawn draws nothing new after the release: that frame is where it settled.
  const atRelease = up ? during.filter((f) => f.t <= up.t && f.n !== null).pop() : null;
  const settledAtRelease = !!atRelease && Math.abs(atRelease.n - want) <= 1;
  const scrub = {
    to,
    want,
    settled: settledAtRelease || !!hit,
    settleMs: settledAtRelease ? 0 : hit && up ? Math.round(hit.t - up.t) : null,
    during: S.summarise(during),
    lateFrames: new Set(during.filter((f) => f.n !== null && f.n > 2 * fps).map((f) => f.n)).size,
    black: during.filter((f) => f.mean < 12).length,
  };
  const plays =
    play.reachedEnd &&
    play.maxStallMs < 1000 &&
    play.blackInClip === 0 &&
    scrub.settled &&
    scrub.lateFrames > 0 &&
    scrub.black === 0;
  return { first, play, scrub, plays };
}

async function firstPicture(name) {
  const file = media(name);
  const info = M.probe(file);
  const id = await newProject(`${PREFIX}-${tag}-${name.replace(/\W+/g, "_")}`);
  const since = Date.now();
  const p0 = await S.pageNow(d);
  const T0 = Date.now();
  const ref = await importFile(file);
  const importMs = Date.now() - T0;
  await place({ entries: [{ media_ref: ref, timeline_in: 0 }] });
  const placedMs = Date.now() - T0;
  const len = await lengthAtLeast(Math.floor(info.duration) - 0.5);
  const at = await S.clickTransport(d, len / 2);
  const want = Math.round(at * 30);
  const hit = await S.waitN(d, want - 1, want + 1, p0, 300_000);
  const frames = await S.framesSince(d, p0);
  const firstAny = frames.find((f) => f.mean >= 12);
  await sleep(1500);
  const px = proxies(id);
  const png = path.join(OUT, `${tag}-${name}-first.png`);
  await S.captureStage(d, png);
  const r = {
    file: name,
    probe: info,
    project: id,
    importMs,
    placedMs,
    playheadAt: at,
    want,
    shown: hit?.n ?? null,
    firstPictureMs: hit ? Math.round(hit.t - p0) : null,
    firstAnyMs: firstAny ? Math.round(firstAny.t - p0) : null,
    stageBefore: frames
      .filter((f) => !hit || f.t <= hit.t)
      .reduce((acc, f) => {
        const k = f.mean < 12 ? "black" : f.n === null ? "unreadable" : `n${f.n}`;
        if (acc[acc.length - 1]?.k !== k) acc.push({ k, at: Math.round(f.t - p0) });
        return acc;
      }, [])
      .slice(0, 30),
    proxies: px,
    copy: px.copies.length > 0,
    decision: decisions(app, name, since),
    frameMatch: frameMatch(png, file),
    memory: memWindow(memFile, T0, Date.now()),
  };
  console.log(
    `  ${name}: first picture ${r.firstPictureMs} ms (any ${r.firstAnyMs} ms), copy ${r.copy}, markers ${px.webok.concat(px.webno).join(" ")}, frame diff ${JSON.stringify(r.frameMatch.diff)}`,
  );
  // Smoothness on the MP4 of each kind: the MOV holds the same streams, and the decoder sees the same samples.
  if (SMOOTH && name.endsWith(".mp4")) r.smooth = await smoothness(file, len);
  return r;
}

// ---- scenarios

const scenarios = {
  // 0. The build's kind: whether its H.264 check passes, from the markers and the app's own log; and since #104 the
  // HEVC check's answer, which the markers carry in their names (`.h264-1.hevc-0.`), beside what this web view says
  // when asked for HEVC directly (VideoDecoder.isConfigSupported).
  async proof() {
    const id = await newProject(`${PREFIX}-${tag}-proof`);
    const since = Date.now();
    const files = ["vp9_360.mp4", "c_src.mp4", "hv8_hvc1_1080.mp4"];
    for (const f of files) await importFile(media(f));
    const end = Date.now() + 180_000;
    let px = proxies(id);
    while (Date.now() < end && px.webok.length + px.copies.length < files.length) {
      await sleep(500);
      px = proxies(id);
    }
    const r = {
      proxies: px,
      perFile: byFile(px),
      vp9: decisions(app, "vp9_360.mp4", since),
      h264: decisions(app, "c_src.mp4", since),
      hevc: decisions(app, "hv8_hvc1_1080.mp4", since),
    };
    r.answers = [
      ...new Set(
        [...px.webok, ...px.webno].map(
          (f) => /\.r\d+\.(?:m\d+\.)?(.+)\.web(?:ok|no)$/.exec(f)?.[1],
        ),
      ),
    ].filter(Boolean);
    r.h264Copied = r.perFile["c_src.mp4"]?.copy ?? null;
    r.hevcCopied = r.perFile["hv8_hvc1_1080.mp4"]?.copy ?? null;
    const hvc = hvcConfig(media("hv8_hvc1_1080.mp4"));
    r.hevcSupport =
      await d.eval(`(async (desc) => { const out = {}; const d = Uint8Array.from(atob(desc), (c) => c.charCodeAt(0));
      const asks = { 'hvc1 Main + file hvcC': { codec: 'hvc1.1.6.L120.90', description: d }, 'hvc1 Main': { codec: 'hvc1.1.6.L120.90' },
        'hev1 Main': { codec: 'hev1.1.6.L120.90' }, 'hvc1 Main 10': { codec: 'hvc1.2.4.L120.90' } };
      for (const [name, c] of Object.entries(asks)) { const r = {};
        for (const hw of ['no-preference', 'prefer-hardware', 'prefer-software']) { try { r[hw] = (await VideoDecoder.isConfigSupported({ ...c, codedWidth: 1920, codedHeight: 1080, ...(hw === 'no-preference' ? {} : { hardwareAcceleration: hw }) })).supported; } catch (e) { r[hw] = 'threw ' + String(e).slice(0, 80); } }
        out[name] = r; }
      out.canPlayType = document.createElement('video').canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"');
      return out; })(${JSON.stringify(hvc)})`);
    check(
      "every file was looked at (a marker each, a copy for the HEVC)",
      Object.keys(r.perFile).length === files.length,
      r.perFile,
    );
    if (HAS_HEVC)
      check(
        "the markers carry the HEVC check's answer",
        [...px.webok, ...px.webno].every((m) => /\.hevc-[01]\./.test(m)),
        r.answers,
      );
    console.log(
      `  answers ${r.answers.join(" ")}; ${JSON.stringify(r.perFile)}; HEVC asked: ${JSON.stringify(r.hevcSupport)}`,
    );
    return r;
  },

  async first() {
    const out = [];
    for (const c of CLIPS) out.push(await firstPicture(c));
    return out;
  },

  // 3. H.264 the check clip does not prove: each kind in MP4 and MOV, one after another on one timeline. The HDR-tagged
  // kinds have their own scenario (hdr), which isolates what happens when the stage shows them; kinds16 puts all
  // sixteen files on one timeline, as the run in which the app ended did.
  async kinds(all = false) {
    const kinds = ["k_high10", "k_high422", "k_high444", "k_1080i", "k_fullrange"];
    if (all) kinds.push("k_hlg10", "k_pq10", "k_hlg8");
    const files = kinds.flatMap((k) => [`${k}.mp4`, `${k}.mov`]);
    const asked = [...kinds, "k_hlg10", "k_pq10", "k_hlg8"].flatMap((k) => [
      `${k}.mp4`,
      `${k}.mov`,
    ]);
    const id = await newProject(`${PREFIX}-${tag}-${all ? "kinds16" : "kinds"}`);
    PARTIAL.project = id;
    const since = Date.now();
    // What this web view says it can decode, asked as the preview's VideoSource asks (codec, size, avcC).
    const configs = asked.map((f) => ({ name: f, ...avcConfig(media(f)) }));
    const support =
      await d.eval(`(async (cs) => { const out = {}; for (const c of cs) { const desc = Uint8Array.from(atob(c.desc), (ch) => ch.charCodeAt(0)); const r = { codec: c.codec };
      for (const hw of ['no-preference', 'prefer-hardware', 'prefer-software']) { try { r[hw] = (await VideoDecoder.isConfigSupported({ codec: c.codec, codedWidth: c.w, codedHeight: c.h, description: desc, ...(hw === 'no-preference' ? {} : { hardwareAcceleration: hw }) })).supported; } catch (e) { r[hw] = 'threw ' + String(e).slice(0, 80); } }
      out[c.name] = r; } return out; })(${JSON.stringify(configs)})`);
    PARTIAL.support = support;
    const refs = [];
    for (const f of files) refs.push(await importFile(media(f)));
    await place({
      entries: refs.map((ref, i) => ({ media_ref: ref, timeline_in: i * 150, duration: 150 })),
    });
    await lengthAtLeast(files.length * 5 - 0.5);
    const out = (PARTIAL.perFile = {});
    for (const [i, f] of files.entries()) {
      const fps = f.startsWith("k_1080i") ? 30000 / 1001 : 30;
      const s = await seekAndWait(i * 5 + 2.5, { fps, start: i * 5, ms: 180_000 });
      const png = path.join(OUT, `${tag}-${all ? "k16-" : ""}${f}.png`);
      await S.captureStage(d, png);
      const range = f.startsWith("k_fullrange") ? "pc" : "tv";
      out[f] = {
        seek: s,
        frameMatch: frameMatch(png, media(f), { range }, s.n),
        probe: M.probe(media(f)),
        support: support?.[f],
        alive: app.running(),
      };
    }
    await sleep(1000);
    const px = proxies(id);
    for (const f of files) out[f].decision = decisions(app, f, since);
    return { project: id, perFile: out, proxies: px, support };
  },
  kinds16() {
    return scenarios.kinds(true);
  },

  // 3c. HDR-tagged H.264 (10-bit HLG, 10-bit PQ, and 8-bit HLG, which the rule approves): the stage shown each one in
  // three passes, first with nothing of this lane's in the page (no probe, no screenshot), then with the probe, then
  // with screenshots, the app's life checked after every step. In one run the app ended right after the stage showed
  // a PQ clip, in both builds; this says whether the app itself or this lane's instruments end it.
  async hdr() {
    const files = ["k_hlg10.mp4", "k_pq10.mp4", "k_hlg8.mp4"];
    const id = await newProject(`${PREFIX}-${tag}-hdr`);
    PARTIAL.project = id;
    const since = Date.now();
    const refs = [];
    for (const f of files) refs.push(await importFile(media(f)));
    await mcp.tool("add_clips", {
      entries: refs.map((ref, i) => ({ media_ref: ref, timeline_in: i * 150, duration: 150 })),
    });
    await lengthAtLeast(files.length * 5 - 0.5);
    // Let each file be looked at and its copy made before the passes.
    const end = Date.now() + 120_000;
    while (Date.now() < end && proxies(id).copies.length + proxies(id).webok.length < files.length)
      await sleep(1000);
    const steps = (PARTIAL.steps = []);
    const alive = async () =>
      app.running() &&
      (await d.eval("1").then(
        () => true,
        () => false,
      ));
    const revive = async () => {
      steps.push({ revived: true, at: new Date().toISOString() });
      if (app.running()) app.kill();
      await app.launch();
      d = app.d;
      mcp = new Mcp(await openMcpDoor(d));
      await mcp.connect();
      await openProject(id);
    };
    for (const pass of ["bare", "probe", "screenshot"]) {
      if (pass !== "bare") await S.installProbe(d);
      for (const [i, f] of files.entries()) {
        const step = { pass, file: f, at: new Date().toISOString() };
        try {
          if (pass === "bare") {
            await S.clickTransport(d, i * 5 + 2.5);
            await sleep(4000);
          } else {
            step.seek = await seekAndWait(i * 5 + 2.5, { start: i * 5, ms: 60_000 });
            await sleep(3000);
          }
          if (pass === "screenshot") {
            const png = path.join(OUT, `${tag}-hdr-${f}.png`);
            await S.captureStage(d, png);
            step.picture = M.pngRgb(png, { w: 4, h: 2 })?.toString("hex") ?? null;
            await sleep(3000);
          }
          step.alive = await alive();
        } catch (e) {
          step.error = String(e?.message ?? e).slice(0, 200);
          step.alive = await alive();
        }
        steps.push(step);
        console.log(
          `  hdr ${pass} ${f}: alive ${step.alive}${step.error ? ` (${step.error})` : ""}`,
        );
        if (!step.alive) await revive();
      }
    }
    return {
      project: id,
      steps,
      appDied: steps.some((s) => s.alive === false),
      proxies: proxies(id),
      decision: Object.fromEntries(files.map((f) => [f, decisions(app, f, since)])),
    };
  },

  // 3b. The moments before a kind the check does not prove is looked at: what the stage shows between the import and
  // its copy, when its markers and copy appear, and how often its original is read. A kind whose profile is not
  // 66/77/100 is refused by the reader itself; full range and interlaced are High (100), so they may be tried as they
  // are until they are looked at.
  async window() {
    const out = {};
    for (const f of ["k_fullrange.mp4", "k_1080i.mp4", "k_high10.mp4", "k_high422.mp4"]) {
      const net = await watchWorkers();
      try {
        const id = await newProject(`${PREFIX}-${tag}-window-${f.replace(/\W+/g, "_")}`);
        const since = Date.now();
        const p0 = await S.pageNow(d);
        const T0 = Date.now();
        const ref = await importFile(media(f));
        await place({ entries: [{ media_ref: ref, timeline_in: 0 }] });
        await lengthAtLeast(4.5);
        const at = await S.clickTransport(d, 2.5);
        const fps = f.startsWith("k_1080i") ? 30000 / 1001 : 30;
        const want = Math.round(at * fps);
        let done = false;
        const hitP = S.waitN(d, want - 1, want + 1, p0, 120_000).then((h) => ((done = true), h));
        const seen = {};
        while (!done) {
          const px = proxies(id);
          for (const k of [
            ...px.webok,
            ...px.webno,
            ...px.copies.map((c) => c.f),
            ...px.tmps.map((c) => c.f),
          ])
            seen[k] ??= Date.now() - T0;
          await sleep(100);
        }
        const hit = await hitP;
        const frames = await S.framesSince(d, p0, hit ? hit.t + 2000 : Infinity);
        const states = frames.reduce((acc, x) => {
          const k = x.mean < 12 ? "black" : x.n === null ? "unreadable" : `n${x.n}`;
          if (acc[acc.length - 1]?.k !== k) acc.push({ k, ms: Math.round(x.t - p0), rgb: x.rgb });
          return acc;
        }, []);
        const reads = net.requests.filter((q) => decodeURIComponent(q.url).endsWith(f));
        out[f] = {
          readyMs: hit ? Math.round(hit.t - p0) : null,
          states: states.slice(0, 40),
          filesAppearedMs: seen,
          originalReads: reads.length,
          originalReadMs: reads.map((q) => q.at - T0).slice(0, 20),
          resolve: decisions(app, f, since).resolve,
          proxyCheck: decisions(app, f, since).proxyCheck,
          workerConsole: net.workerConsole
            .filter((l) => /no check proves|unsupported|decode/i.test(l.text))
            .slice(0, 6),
        };
        console.log(
          `  ${f}: right frame at ${out[f].readyMs} ms; original read ${reads.length}x; files ${JSON.stringify(seen)}`,
        );
      } finally {
        net.close();
      }
    }
    return out;
  },

  // 4. Containers the demuxer cannot read: each must keep its copy and play.
  async containers() {
    const files = ["c_h264.mkv", "c_h264.mts", "c_h264.avi", "c_mkv_named.mp4"];
    const id = await newProject(`${PREFIX}-${tag}-containers`);
    const since = Date.now();
    const out = {};
    const placed = [];
    for (const f of files) {
      try {
        placed.push({ f, ref: await importFile(media(f)) });
        out[f] = { imported: true };
      } catch (e) {
        out[f] = { imported: false, error: e.message.slice(0, 300) };
      }
    }
    await place({
      entries: placed.map((p, i) => ({ media_ref: p.ref, timeline_in: i * 150, duration: 150 })),
    });
    await lengthAtLeast(placed.length * 5 - 0.5);
    for (const [i, p] of placed.entries()) {
      out[p.f].seek = await seekAndWait(i * 5 + 2.5, { start: i * 5, ms: 180_000 });
      const png = path.join(OUT, `${tag}-${p.f}.png`);
      await S.captureStage(d, png);
      out[p.f].frameMatch = frameMatch(png, media(p.f));
      out[p.f].decision = decisions(app, p.f, since);
    }
    return { project: id, perFile: out, proxies: proxies(id) };
  },

  // 6. HEVC: the poster while its copy is made, how often the original is read, and the copy playing.
  async hevc() {
    const out = {};
    for (const f of ["hevc8_4k.mp4", "hevc10_4k.mp4"]) {
      const net = await watchWorkers();
      try {
        const id = await newProject(`${PREFIX}-${tag}-${f.replace(/\W+/g, "_")}`);
        const since = Date.now();
        const p0 = await S.pageNow(d);
        const T0 = Date.now();
        const ref = await importFile(media(f));
        await place({ entries: [{ media_ref: ref, timeline_in: 0 }] });
        await lengthAtLeast(29.5);
        const at = await S.clickTransport(d, 15);
        const want = Math.round(at * 30);
        const hit = await S.waitN(d, want - 1, want + 1, p0, 300_000);
        const readyMs = hit ? Math.round(hit.t - p0) : null;
        const frames = await S.framesSince(d, p0, hit?.t ?? Infinity);
        const firstLit = frames.findIndex((f2) => f2.mean >= 12);
        const afterPoster = firstLit >= 0 ? frames.slice(firstLit) : [];
        const reads = net.requests.filter((q) => decodeURIComponent(q.url).endsWith(f));
        const copyReads = net.requests.filter((q) =>
          /cache[\\/]+proxies[\\/]+[^\\/]+\.r\d+\.mp4$/.test(decodeURIComponent(q.url)),
        );
        const tmpReads = net.requests.filter((q) => /\.tmp-/.test(decodeURIComponent(q.url)));
        // The copy plays: 3 s from where it stands.
        const pp = await S.pageNow(d);
        await S.pressPlay(d);
        await sleep(3000);
        await S.pressPause(d);
        const played = S.summarise(await S.framesSince(d, pp));
        out[f] = {
          project: id,
          readyMs,
          firstLitMs: firstLit >= 0 ? Math.round(frames[firstLit].t - p0) : null,
          blackBeforePoster: firstLit,
          blackAfterPoster: afterPoster.filter((f2) => f2.mean < 12).length,
          distinctPicturesBeforeReady: [...new Set(afterPoster.map((f2) => f2.n))],
          originalReads: reads.length,
          originalReadsAfterImportS: reads
            .map((q) => +((q.at - T0) / 1000).toFixed(2))
            .slice(0, 40),
          copyReads: copyReads.length,
          tmpReads: tmpReads.length,
          playedAfter: played,
          proxies: proxies(id),
          decision: decisions(app, f, since),
          workerConsole: net.workerConsole
            .filter((l) => /unsupported|decode|hvc|hev/i.test(l.text))
            .slice(0, 10),
          memory: memWindow(memFile, T0, Date.now()),
        };
        console.log(
          `  ${f}: picture of the copy at ${readyMs} ms, poster at ${out[f].firstLitMs} ms, black after poster ${out[f].blackAfterPoster}, original read ${reads.length}x, tmp read ${tmpReads.length}x`,
        );
      } finally {
        net.close();
      }
    }
    return out;
  },

  // #104, 1. Every HEVC kind, at 1080p and 4K, each in a project of its own: on a web view that refuses HEVC (or a build
  // with no HEVC check) each keeps its copy; the poster stands in until the copy's picture, never black after it; the
  // copy plays. Its marker names the answers it was decided under, and its copy's bytes are kept so builds compare.
  async hevckinds() {
    const out = (PARTIAL.perFile = {});
    for (const f of M.HEVC_KINDS.map((c) => c.name)) {
      const net = await watchWorkers();
      try {
        const info = M.probe(media(f));
        const id = await newProject(`${PREFIX}-${tag}-${f.replace(/\W+/g, "_")}`);
        const since = Date.now();
        const p0 = await S.pageNow(d);
        const T0 = Date.now();
        const ref = await importFile(media(f));
        await place({ entries: [{ media_ref: ref, timeline_in: 0 }] });
        const len = await lengthAtLeast(Math.floor(info.duration) - 0.5);
        const at = await S.clickTransport(d, len / 2);
        const want = Math.round(at * 30);
        const hit = await S.waitN(d, want - 1, want + 1, p0, 300_000);
        const frames = await S.framesSince(d, p0, hit?.t ?? Infinity);
        const firstLit = frames.findIndex((x) => x.mean >= 12);
        const before = firstLit >= 0 ? frames.slice(firstLit) : [];
        const counts = {};
        for (const x of before) counts[x.n] = (counts[x.n] ?? 0) + 1;
        await sleep(1000);
        const png = path.join(OUT, `${tag}-${f}-copy.png`);
        await S.captureStage(d, png);
        const pp = await S.pageNow(d);
        await S.pressPlay(d);
        await sleep(3000);
        if (await d.hasText("pause", "button")) await S.pressPause(d);
        const played = S.summarise(await S.framesSince(d, pp));
        const px = proxies(id);
        const dir = path.join(projectDir(id), "internals", "cache", "proxies");
        const r = {
          project: id,
          probe: info,
          readyMs: hit ? Math.round(hit.t - p0) : null,
          posterMs: firstLit >= 0 ? Math.round(frames[firstLit].t - p0) : null,
          blackBeforePoster: firstLit,
          blackAfterPoster: before.filter((x) => x.mean < 12).length,
          picturesBeforeReady: counts,
          frameMatch: frameMatch(png, media(f), {}, hit?.n ?? null),
          played,
          proxies: px,
          markers: [...px.webok, ...px.webno],
          copySha: px.copies.map((c) => sha16(path.join(dir, c.f))),
          originalReads: net.requests.filter((q) => decodeURIComponent(q.url).endsWith(f)).length,
          copyReads: net.requests.filter((q) =>
            /cache[\\/]+proxies[\\/]+[^\\/]+\.r\d+\.mp4$/.test(decodeURIComponent(q.url)),
          ).length,
          tmpReads: net.requests.filter((q) => /\.tmp-/.test(decodeURIComponent(q.url))).length,
          decision: decisions(app, f, since),
          workerConsole: net.workerConsole
            .filter((l) => /not decodable|unsupported|no_index|decode/i.test(l.text))
            .map((l) => l.text.slice(0, 240))
            .slice(0, 6),
          memory: memWindow(memFile, T0, Date.now()),
        };
        const kept =
          px.copies.length === 1 &&
          px.webok.length === 0 &&
          px.webno.length === 1 &&
          (!HAS_HEVC || /\.hevc-0\.webno$/.test(px.webno[0]));
        r.ok = kept && !!hit && r.blackAfterPoster === 0 && played.distinct >= 60;
        check(`${f}: its copy is made and plays, the poster before it`, r.ok, {
          copies: px.copies.length,
          markers: r.markers,
          readyMs: r.readyMs,
          posterMs: r.posterMs,
          blackAfterPoster: r.blackAfterPoster,
          played: played.distinct,
        });
        out[f] = r;
      } finally {
        net.close();
      }
    }
    return { perFile: out };
  },

  // #104, 3. A timeline that cuts between H.264 originals and HEVC copies every 2.5 s, played from its start across
  // every cut. Each clip is a span of its source whose frame numbers no neighbour (and no poster) shares, so the
  // barcode says which clip the stage shows: at a cut it goes from one clip's last frames to the next one's first,
  // with nothing black and no other picture between.
  async mixed() {
    const plan = [
      ["phone1080_g30.mp4", 20, 22.5],
      ["hv8_hvc1_1080.mp4", 1.5, 4],
      ["screen1080_g300.mp4", 24, 26.5],
      ["hv10_1080.mp4", 4, 6.5],
      ["phone4k_g30_45m.mp4", 10, 12.5],
      ["hv_hlg10_1080.mov", 6.5, 9],
    ];
    const fps = 30;
    const span = 2.5;
    const id = await newProject(`${PREFIX}-${tag}-mixed`);
    PARTIAL.project = id;
    const since = Date.now();
    const T0 = Date.now();
    const refs = [];
    for (const [f] of plan) refs.push(await importFile(media(f)));
    await place({
      entries: plan.map(([, a, b], i) => ({
        media_ref: refs[i],
        timeline_in: Math.round(i * span * fps),
        source_span: [a, b],
      })),
    });
    await lengthAtLeast(plan.length * span - 0.5);
    const end = Date.now() + 300_000;
    let px = proxies(id);
    while (Date.now() < end && px.webok.length + px.copies.length < plan.length) {
      await sleep(1000);
      px = proxies(id);
    }
    PARTIAL.lookedMs = Date.now() - T0;
    const ranges = plan.map(([, a, b]) => [Math.round(a * fps), Math.round(b * fps) - 1]);
    // Each clip once, so the run starts from a timeline whose every clip has shown its picture.
    const visits = [];
    for (const [i, [f, a]] of plan.entries()) {
      const p = await S.pageNow(d);
      const at = await S.clickTransport(d, i * span + 1.2);
      const want = Math.round(a * fps + (at - i * span) * fps);
      const hit = await S.waitN(d, want - 1, want + 1, p, 120_000);
      visits.push({ clip: f, at, want, ms: hit ? Math.round(hit.t - p) : null });
    }
    const p = await S.pageNow(d);
    await S.clickTransport(d, 0);
    const atStart = await S.waitN(d, ranges[0][0], ranges[0][0] + 1, p, 30_000);
    const pp = await S.pageNow(d);
    await S.pressPlay(d);
    await sleep((plan.length * span + 1.0) * 1000);
    if (await d.hasText("pause", "button")) await S.pressPause(d);
    const frames = await S.framesSince(d, pp);
    let cur = 0;
    const seq = frames.map((x) => {
      if (x.mean < 12) return { t: x.t, n: x.n, k: "black" };
      if (x.n === null) return { t: x.t, n: null, k: "unreadable" };
      const hit = ranges.findIndex((r) => x.n >= r[0] && x.n <= r[1]);
      if (hit < 0) return { t: x.t, n: x.n, k: "other" };
      if (hit < cur) return { t: x.t, n: x.n, k: "back" };
      cur = hit;
      return { t: x.t, n: x.n, k: hit };
    });
    const lastOf = (i) => seq.findLastIndex((s) => s.k === i);
    const firstOf = (i) => seq.findIndex((s) => s.k === i);
    const cuts = [];
    for (let i = 0; i + 1 < plan.length; i++) {
      const a = lastOf(i);
      const b = firstOf(i + 1);
      cuts.push({
        from: plan[i][0],
        to: plan[i + 1][0],
        lastN: seq[a]?.n ?? null,
        firstN: seq[b]?.n ?? null,
        between:
          a >= 0 && b > a
            ? seq.slice(a + 1, b).map((s) => (typeof s.k === "number" ? s.n : s.k))
            : [],
        gapMs: a >= 0 && b >= 0 ? Math.round(seq[b].t - seq[a].t) : null,
      });
    }
    const played = seq.slice(0, lastOf(plan.length - 1) + 1);
    const perClip = plan.map(([f], i) => ({
      clip: f,
      distinct: new Set(seq.filter((s) => s.k === i).map((s) => s.n)).size,
      of: ranges[i][1] - ranges[i][0] + 1,
    }));
    const r = {
      project: id,
      visits,
      startShown: !!atStart,
      proxies: proxies(id),
      perFile: byFile(proxies(id)),
      cuts,
      perClip,
      black: played.filter((s) => s.k === "black").length,
      other: played.filter((s) => s.k === "other" || s.k === "back").map((s) => s.n),
      unreadable: played.filter((s) => s.k === "unreadable").length,
      lastClipReached: lastOf(plan.length - 1) >= 0,
      decision: Object.fromEntries(plan.map(([f]) => [f, decisions(app, f, since).resolve])),
      memory: memWindow(memFile, T0, Date.now()),
    };
    r.ok =
      r.lastClipReached &&
      r.black === 0 &&
      cuts.every((c) => c.lastN !== null && c.firstN !== null && c.between.length === 0);
    check("mixed: plays across every cut, nothing black or foreign between clips", r.ok, {
      black: r.black,
      other: r.other.slice(0, 10),
      cuts: cuts.map((c) => `${c.lastN}>${c.firstN} ${c.gapMs}ms [${c.between.join(" ")}]`),
    });
    return r;
  },

  // #104 round 2. Fragmented MP4s (an empty moov, a moof and mdat per keyframe): the H.264 ones (approved where the
  // H.264 check passes) and an HEVC one, each played from its first frame to its end and scrubbed across its later
  // fragments; one H.264 has its first fragment 3 MiB into the file. Each plays to its end from its original or takes
  // its copy and plays; never a stand-still, a black stage or a "no_index" failure.
  async frag() {
    const out = (PARTIAL.perFile = {});
    for (const f of M.FRAGMENTED.map((c) => c.name)) {
      const net = await watchWorkers();
      try {
        const info = M.probe(media(f));
        const id = await newProject(`${PREFIX}-${tag}-${f.replace(/\W+/g, "_")}`);
        const since = Date.now();
        const p0 = await S.pageNow(d);
        const T0 = Date.now();
        const ref = await importFile(media(f));
        await place({ entries: [{ media_ref: ref, timeline_in: 0 }] });
        const len = await lengthAtLeast(Math.floor(info.duration) - 0.5);
        const firstSeek = await seekAndWait(0.5, { ms: 60_000 });
        // Looked at: approved (a webok), or its copy made.
        const end = Date.now() + 180_000;
        let px = proxies(id);
        while (Date.now() < end && !(px.webok.length || (px.webno.length && px.copies.length))) {
          await sleep(500);
          px = proxies(id);
        }
        const lookedMs = Date.now() - T0;
        const pt = await playThrough(0, len);
        // The preview's own word on the file, from the page or its worker (the runtime runs in either): its media ref.
        const said = /not decodable|no_index|no sample index|unsupported|read_failed/i;
        const failures = [
          ...app.lines(said, since),
          ...net.workerConsole.filter((l) => said.test(l.text)).map((l) => l.text),
        ]
          .filter((t) => t.includes(ref))
          .map((t) => t.slice(0, 300));
        const after = proxies(id);
        const r = {
          project: id,
          fragments: M.fragInfo(media(f)),
          probe: info,
          firstSeek,
          lookedMs,
          proxies: after,
          perFile: byFile(after),
          copyPath: after.copies.length > 0,
          ...pt,
          failures: failures.slice(0, 8),
          noIndex: failures.some((t) => /no_index|no sample index/i.test(t)),
          originalReads: net.requests.filter((q) => decodeURIComponent(q.url).endsWith(f)).length,
          decision: decisions(app, f, since),
        };
        r.ok = pt.plays && !r.noIndex;
        check(
          `${f}: plays to its end${r.copyPath ? " (from its copy)" : " (from its original)"}`,
          r.ok,
          {
            lastN: pt.play.lastN,
            of: pt.play.totalFrames,
            maxStallMs: pt.play.maxStallMs,
            blackInClip: pt.play.blackInClip,
            scrubLate: pt.scrub.lateFrames,
            scrubSettled: pt.scrub.settled,
            noIndex: r.noIndex,
            markers: [...after.webok, ...after.webno],
          },
        );
        console.log(
          `  ${f}: last frame ${pt.play.lastN}/${pt.play.totalFrames - 1}, stall ${pt.play.maxStallMs} ms after n${pt.play.stallAfterN}, black ${pt.play.blackInClip}, scrub late ${pt.scrub.lateFrames} settled ${pt.scrub.settled}, copy ${r.copyPath}, no_index ${r.noIndex}`,
        );
        out[f] = r;
      } finally {
        net.close();
      }
    }
    return { perFile: out };
  },

  // #104 round 2, its stated residual: a video not looked at yet is tried from its original, so a fragmented one shows
  // only its first fragments until it is looked at. Staged as a phone's videos imported together: two 4K HEVC copies
  // keep the media queue busy, then a fragmented H.264 is placed and the transport clicked at 5 s (past its first
  // fragment) at once. With no click after that one: what the stage shows until the clip's copy plays, and whether
  // the right picture comes back by itself.
  async fragwindow() {
    const f = "frag_h264_1080.mp4";
    const id = await newProject(`${PREFIX}-${tag}-fragwindow`);
    PARTIAL.project = id;
    for (const h of ["hv8_hvc1_4k.mp4", "hv10_4k.mp4"]) await importFile(media(h));
    const T0 = Date.now();
    const ref = await importFile(media(f));
    await place({ entries: [{ media_ref: ref, timeline_in: 0 }] });
    await lengthAtLeast(11.5);
    const placedMs = Date.now() - T0;
    const p0 = await S.pageNow(d);
    const at = await S.clickTransport(d, 5);
    const want = Math.round(at * 30);
    const clickedMs = Date.now() - T0;
    const mine = () => byFile(proxies(id))[f] ?? { webok: [], webno: [], copy: false };
    const firstSeen = {};
    let copyAt = null;
    const end = Date.now() + 240_000;
    while (Date.now() < end && copyAt === null) {
      const m = mine();
      if (m.webok.length) {
        // Approved: its original is all it will play, and no copy comes.
        firstSeen.webok ??= Date.now() - T0;
        break;
      }
      if (m.webno.length) firstSeen.webno ??= Date.now() - T0;
      if (m.copy) {
        firstSeen.copy = Date.now() - T0;
        copyAt = await S.pageNow(d);
      }
      await sleep(100);
    }
    const hit = await S.waitN(d, want - 1, want + 1, p0, copyAt === null ? 5_000 : 60_000);
    await sleep(1500);
    const frames = await S.framesSince(d, p0);
    const states = frames.reduce((acc, x) => {
      const k = x.mean < 12 ? "black" : x.n === null ? "unreadable" : `n${x.n}`;
      if (acc[acc.length - 1]?.k !== k) acc.push({ k, ms: Math.round(x.t - p0) });
      else acc[acc.length - 1].until = Math.round(x.t - p0);
      return acc;
    }, []);
    const lit = frames.findIndex((x) => x.mean >= 12);
    const r = {
      project: id,
      placedMs,
      clickedMs,
      clickedAt: at,
      want,
      filesSeenMs: firstSeen,
      markers: mine(),
      rightPictureMs: hit ? Math.round(hit.t - p0) : null,
      afterCopyMs: hit && copyAt !== null ? Math.round(hit.t - copyAt) : null,
      recoveredByItself: !!hit,
      blackAfterLit: lit >= 0 ? frames.slice(lit).filter((x) => x.mean < 12).length : null,
      states: states.slice(0, 40),
      resolve: app
        .lines(/\[resolve\]/)
        .filter((l) => l.includes(ref))
        .slice(0, 8),
      failures: app
        .lines(/not decodable|no sample index|unsupported/)
        .filter((l) => l.includes(ref))
        .slice(0, 4),
    };
    check(
      `${f}, shown before it is looked at: the right picture comes back by itself`,
      r.recoveredByItself,
      {
        rightPictureMs: r.rightPictureMs,
        afterCopyMs: r.afterCopyMs,
        filesSeenMs: firstSeen,
        states: states.slice(0, 12).map((s) => `${s.k}@${s.ms}`),
      },
    );
    console.log(
      `  ${f}: placed ${placedMs} ms, clicked 5 s at ${clickedMs} ms; marker ${JSON.stringify(firstSeen)}; right picture at ${r.rightPictureMs} ms (${r.afterCopyMs} ms after the copy); states ${states
        .slice(0, 10)
        .map((s) => `${s.k}@${s.ms}`)
        .join(" ")}`,
    );
    return r;
  },

  // 7. Rotated phone videos: upright at the right display size. Each 2-frame fixture in a project of its own, at the
  // playhead's start, so no seek has to land inside a 0.067 s clip.
  async rotation() {
    const dir = path.join(OUT, "rotation");
    const expected = M.rotationFixtures(dir);
    const out = (PARTIAL.perFile = {});
    for (const f of M.ROTATIONS) {
      const id = await newProject(`${PREFIX}-${tag}-rot-${f.replace(/\W+/g, "_")}`);
      const since = Date.now();
      await place({
        entries: [{ media_ref: await importFile(path.join(dir, f)), timeline_in: 0 }],
      });
      const want = expected[f];
      let shot = null;
      const end = Date.now() + 90_000;
      while (Date.now() < end) {
        await sleep(800);
        const png = path.join(OUT, `${tag}-${f}.png`);
        await S.captureStage(d, png);
        shot = boxAndCorners(png);
        if (shot.box && shot.corners.every((c) => c !== "black")) break;
      }
      const aspect = want.display[0] / want.display[1];
      out[f] = {
        project: id,
        expected: want,
        seen: shot,
        upright: !!shot?.box && JSON.stringify(shot.corners) === JSON.stringify(want.corners),
        aspectOk: !!shot?.box && Math.abs(shot.box.aspect - aspect) / aspect < 0.08,
        decision: decisions(app, f, since),
        proxies: proxies(id),
      };
      console.log(
        `  ${f}: upright ${out[f].upright}, size ${out[f].aspectOk} (${shot?.box?.aspect} for ${want.display.join("x")})`,
      );
    }
    return { perFile: out };
  },

  // 8. Frame accuracy: the frame shown at five times is ffmpeg's frame there, within one.
  async accuracy() {
    const files = ["vfr_phone.mp4", "bframes_opengop.mp4"];
    const id = await newProject(`${PREFIX}-${tag}-accuracy`);
    const refs = [];
    for (const f of files) refs.push(await importFile(media(f)));
    await place({
      entries: refs.map((ref, i) => ({ media_ref: ref, timeline_in: i * 300, duration: 300 })),
    });
    await lengthAtLeast(19.5);
    const out = {};
    for (const [i, f] of files.entries()) {
      const times = M.frameTimes(media(f));
      out[f] = [];
      for (const t of [0.5, 1.97, 2.0, 5.55, 8.43]) {
        const p = await S.pageNow(d);
        const at = await S.clickTransport(d, i * 10 + t);
        const src = at - i * 10;
        // ffmpeg's frame at src: the last frame presented at or before it (its barcode is its index).
        const expect = times.filter((x) => x <= src + 1e-6).length - 1;
        const ffN = M.ffmpegFrameNumber(media(f), { t: src });
        const hit = await S.waitN(d, expect - 3, expect + 3, p, 120_000);
        await sleep(400);
        const last = (await S.framesSince(d, p)).filter((x) => x.n !== null).pop();
        out[f].push({
          t: src,
          expected: expect,
          ffmpeg: ffN,
          shown: last?.n ?? null,
          firstMatchAfterMs: hit ? Math.round(hit.t - p) : null,
          within1: last?.n !== undefined && Math.abs(last.n - expect) <= 1,
        });
      }
    }
    return { project: id, perFile: out, proxies: proxies(id) };
  },

  // 9. Export: two clips (--export-files; #101's run: one from scenario 1 and one from 3; #104's: an H.264 and an HEVC),
  // rendered from the originals. Compared across builds.
  async export() {
    const id = await newProject(`${PREFIX}-${tag}-export`);
    const a = await importFile(media(EXPORT_FILES[0]));
    const b = await importFile(media(EXPORT_FILES[1]));
    await place({
      entries: [
        { media_ref: a, timeline_in: 0, duration: 60 },
        { media_ref: b, timeline_in: 60, duration: 60 },
      ],
    });
    const file = path.join(OUT, `export-${tag}.mp4`);
    rmSync(file, { force: true });
    const t0 = Date.now();
    const reply = await mcp.tool("export", { output_path: file });
    let size = -1;
    const end = Date.now() + 300_000;
    while (Date.now() < end) {
      const s = existsSync(file) ? statSync(file).size : -1;
      if (s > 0 && s === size) break;
      size = s;
      await sleep(1000);
    }
    const ms = Date.now() - t0;
    const md5 = (map) =>
      spawnSync(M.ffmpegPath(), ["-v", "error", "-i", file, "-map", map, "-f", "framemd5", "-"], {
        encoding: "utf8",
        maxBuffer: 64 << 20,
      }).stdout;
    const v = md5("0:v")
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith("#"));
    const aud = md5("0:a")
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith("#"));
    const hash = (lines) => createHash("sha256").update(lines.join("\n")).digest("hex");
    return {
      project: id,
      reply,
      ms,
      file,
      bytes: existsSync(file) ? statSync(file).size : null,
      videoFrames: v.length,
      videoHash: hash(v),
      audioPackets: aud.length,
      audioHash: hash(aud),
      probe: existsSync(file) ? M.probe(file) : null,
    };
  },

  // 11. Twenty distinct H.264 videos at once (one folder, one import), then placed and played across their cuts.
  async many() {
    const dir = M.ensureMany(MEDIA, 20);
    const id = await newProject(`${PREFIX}-${tag}-many`);
    await d.eval(
      `(() => { window.__qaLong = []; try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__qaLong.push(Math.round(e.duration)); }).observe({ type: 'longtask' }); } catch {} return true; })()`,
    );
    const T0 = Date.now();
    const rtts = [];
    let importing = true;
    const pinger = (async () => {
      while (importing) {
        const t = Date.now();
        await d.eval("1").catch(() => {});
        rtts.push(Date.now() - t);
        await sleep(200);
      }
    })();
    const imp = await mcp.tool("import_media", { source: { path: dir } });
    const importMs = Date.now() - T0;
    const refs = (imp?.imported ?? []).map((x) => x.media_ref);
    Object.assign(PARTIAL, {
      project: id,
      importMs,
      refs: refs.length,
      distinctRefs: new Set(refs).size,
    });
    // Wait for every clip to be looked at: a marker (or a copy) each.
    const end = Date.now() + 240_000;
    let px = proxies(id);
    while (Date.now() < end && px.webok.length + px.webno.length + px.copies.length < 20) {
      await sleep(500);
      px = proxies(id);
    }
    const settledMs = Date.now() - T0;
    const looked = { webok: px.webok.length, webno: px.webno.length, copies: px.copies.length };
    Object.assign(PARTIAL, { settledMs, looked, posters: posters(id).length });
    // Each clip is 3 s: placed 5 s apart, the timeline ends 3 s after the last one starts.
    await place({
      entries: refs.map((ref, i) => ({ media_ref: ref, timeline_in: i * 150 })),
    });
    await lengthAtLeast((refs.length - 1) * 5 + 2.5);
    await seekAndWait(11, { start: 10, ms: 60_000 }).catch(() => null);
    const pp = await S.pageNow(d);
    await S.pressPlay(d);
    await sleep(10_000);
    await S.pressPause(d);
    const played = S.summarise(await S.framesSince(d, pp));
    await sleep(3000);
    importing = false;
    await pinger;
    const sorted = [...rtts].sort((a, b) => a - b);
    return {
      project: id,
      imported: refs.length,
      distinctRefs: new Set(refs).size,
      importMs,
      settledMs,
      proxies: looked,
      copiesAfterPlay: proxies(id).copies.length,
      posters: posters(id).length,
      uiRoundTripMs: {
        samples: rtts.length,
        p50: sorted[Math.floor(sorted.length / 2)],
        p95: sorted[Math.floor(sorted.length * 0.95)],
        max: sorted[sorted.length - 1],
      },
      longTasks: await d.eval("(window.__qaLong ?? []).slice()"),
      played,
      memory: memWindow(memFile, T0, Date.now()),
    };
  },

  // 5. Copies and approvals made under one build, reopened under another (state in --state): #101's copies made while
  // the H.264 check failed, and #104's markers named by the HEVC answer too (--set main: H.264 approved, an H.264 and
  // two HEVC with copies, a VP9), or a fragmented H.264 approved by a build whose reader saw only its first fragment
  // (--set frag). The project lives across runs until a run with --scenarios cleanup.
  async "old-create"() {
    const set = OLD_SETS[SET];
    const files = set.files;
    const id = await newProject(`${PREFIX}-old-${SET}-${Date.now().toString(36)}`);
    created.pop(); // lives across runs
    const refs = [];
    for (const f of files) refs.push(await importFile(media(f)));
    await place({
      entries: refs.map((ref, i) => ({
        media_ref: ref,
        timeline_in: i * set.clip * 30,
        duration: set.clip * 30,
      })),
    });
    const end = Date.now() + 240_000;
    let px = proxies(id);
    while (Date.now() < end && px.copies.length + px.webok.length < files.length) {
      await sleep(1000);
      px = proxies(id);
    }
    const seen = [];
    for (const [i, f] of files.entries())
      seen.push({
        f,
        seek: await seekAndWait(i * set.clip + set.seekAt, { start: i * set.clip, ms: set.seekMs }),
      });
    writeFileSync(
      stateFile(),
      JSON.stringify({ id, set: SET, files, createdBy: LABEL, proxies: px }, null, 1),
    );
    return { project: id, proxies: px, perFile: byFile(px), seen };
  },
  async "old-reopen"() {
    const set = OLD_SETS[SET];
    const state = JSON.parse(readFileSync(stateFile(), "utf8"));
    const before = proxies(state.id);
    const since = Date.now();
    await openProject(state.id);
    // Each clip at once, then again once what this build looks at again has been looked at: a video must not flip
    // into a broken state on the way.
    const pass = async (label) => {
      const seen = [];
      for (const [i, f] of state.files.entries()) {
        const s = await seekAndWait(i * set.clip + set.seekAt, {
          start: i * set.clip,
          ms: set.seekMs,
        });
        const png = path.join(OUT, `${tag}-old-${SET}-${label}-${f}.png`);
        await S.captureStage(d, png);
        seen.push({ f, seek: s, frameMatch: frameMatch(png, media(f), {}, s.n) });
      }
      return seen;
    };
    const first = await pass("open");
    const settled = await settleProxies(state.id, 90_000);
    const second = await pass("settled");
    const after = proxies(state.id);
    // A fragmented file must play to its end now, from its original or its copy.
    const plays = {};
    if (set.playThrough)
      for (const [i, f] of state.files.entries()) {
        const pt = await playThrough(i * set.clip, Math.min(set.clip, M.probe(media(f)).duration));
        plays[f] = pt;
        check(`${f}, reopened: plays to its end`, pt.plays, {
          lastN: pt.play.lastN,
          of: pt.play.totalFrames,
          maxStallMs: pt.play.maxStallMs,
          blackInClip: pt.play.blackInClip,
          scrubLate: pt.scrub.lateFrames,
        });
      }
    const perFile = Object.fromEntries(state.files.map((f) => [f, decisions(app, f, since)]));
    const sameCopies = before.copies.every((c) =>
      after.copies.some((a) => a.f === c.f && a.bytes === c.bytes && a.mtime === c.mtime),
    );
    const newMarkers = [...after.webok, ...after.webno].filter(
      (m) => !before.webok.includes(m) && !before.webno.includes(m),
    );
    const r = {
      project: state.id,
      set: SET,
      createdBy: state.createdBy,
      before,
      after,
      byFileBefore: byFile(before),
      byFileAfter: byFile(after),
      settled,
      oldCopiesKeptUnchanged: sameCopies,
      newCopies: after.copies
        .filter((a) => !before.copies.some((c) => c.f === a.f))
        .map((c) => c.f),
      newMarkers,
      seen: first,
      seenSettled: second,
      plays,
      perFile,
    };
    check("reopened: no copy lost or changed", sameCopies, {
      before: before.copies.map((c) => c.f),
      after: after.copies.map((c) => c.f),
    });
    if (!set.playThrough)
      check(
        "reopened: every clip shows its own frame, at once and after it is looked at again",
        [...first, ...second].every((s) => s.seek.n !== null),
        [...first, ...second].map((s) => `${s.f}:${s.seek.n}/${s.seek.want}`),
      );
    return r;
  },

  // 10. The app closed while an HEVC copy is made, then opened again.
  async interrupt() {
    const f = "hevc8_4k_60s.mp4";
    const id = await newProject(`${PREFIX}-${tag}-interrupt`);
    const ref = await importFile(media(f));
    await place({ entries: [{ media_ref: ref, timeline_in: 0 }] });
    await lengthAtLeast(59);
    await S.clickTransport(d, 30);
    const end = Date.now() + 120_000;
    let px = proxies(id);
    while (Date.now() < end && !px.tmps.length) {
      await sleep(250);
      px = proxies(id);
    }
    const copyStarted = px.tmps.length > 0;
    await sleep(5000);
    const beforeClose = proxies(id);
    const c0 = Date.now();
    const closed = await app.close(30_000);
    const closeMs = Date.now() - c0;
    if (!closed) app.kill();
    await sleep(3000);
    const orphans = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "Name like '%ffmpeg%'" | Where-Object { $_.CommandLine -like '*${id}*' } | ForEach-Object { $_.ProcessId }`,
      ],
      { encoding: "utf8" },
    ).stdout.trim();
    const afterClose = proxies(id);
    // Open it again.
    await app.launch();
    d = app.d;
    mcp = new Mcp(await openMcpDoor(d));
    await mcp.connect();
    const net = await watchWorkers();
    try {
      const since = Date.now();
      const p0 = await S.pageNow(d);
      await openProject(id);
      const at = await S.clickTransport(d, 30);
      const want = Math.round(at * 30);
      const hit = await S.waitN(d, want - 1, want + 1, p0, 300_000);
      const frames = await S.framesSince(d, p0, hit?.t ?? Infinity);
      const firstLit = frames.findIndex((x) => x.mean >= 12);
      await sleep(2000);
      return {
        project: id,
        copyStarted,
        beforeClose,
        closedByWindowClose: closed,
        closeMs,
        ffmpegLeftRunning: orphans ? orphans.split(/\s+/) : [],
        afterClose,
        reopened: {
          readyMs: hit ? Math.round(hit.t - p0) : null,
          firstLitMs: firstLit >= 0 ? Math.round(frames[firstLit].t - p0) : null,
          blackAfterPoster:
            firstLit >= 0 ? frames.slice(firstLit).filter((x) => x.mean < 12).length : null,
          tmpReads: net.requests.filter((q) => /\.tmp-/.test(decodeURIComponent(q.url))).length,
          originalReads: net.requests.filter((q) => decodeURIComponent(q.url).endsWith(f)).length,
          copyReads: net.requests.filter((q) =>
            /cache[\\/]+proxies[\\/]+[^\\/]+\.r\d+\.mp4$/.test(decodeURIComponent(q.url)),
          ).length,
          resolve: app.lines(/\[resolve\]/, since).slice(0, 10),
          proxies: proxies(id),
        },
      };
    } finally {
      net.close();
    }
  },

  // Remove the old-copies project kept across runs (--set says which).
  async cleanup() {
    const state = existsSync(stateFile()) ? JSON.parse(readFileSync(stateFile(), "utf8")) : null;
    if (state?.id && /^sweep_/.test(state.id)) created.push(state.id);
    return { removing: state?.id ?? null };
  },
};

/** hvcC of an MP4/MOV (its moov is at the front): the decoder description the preview's reader hands WebCodecs. */
function hvcConfig(file) {
  const fd = readFileSync(file).subarray(0, 8 << 20);
  const at = fd.indexOf(Buffer.from("hvcC"));
  if (at < 4) return "";
  const size = fd.readUInt32BE(at - 4);
  return Buffer.from(fd.subarray(at + 4, at - 4 + size)).toString("base64");
}

/** avcC of an MP4/MOV (its moov is at the front): the codec string and description the preview's decoder is given. */
function avcConfig(file) {
  const fd = readFileSync(file).subarray(0, 8 << 20);
  const at = fd.indexOf(Buffer.from("avcC"));
  if (at < 4) return { codec: null, desc: "", w: 1920, h: 1080 };
  const size = fd.readUInt32BE(at - 4);
  const body = fd.subarray(at + 4, at - 4 + size);
  const hex = (b) => b.toString(16).padStart(2, "0");
  const info = M.probe(file);
  return {
    codec: `avc1.${hex(body[1])}${hex(body[2])}${hex(body[3])}`,
    desc: Buffer.from(body).toString("base64"),
    w: info.width,
    h: info.height,
  };
}

/** In a stage capture: the box of the lit picture (aspect) and the colour at the centre of each quarter. */
function boxAndCorners(png) {
  const W = 320;
  const H = 180;
  const rgb = M.pngRgb(png, { w: W, h: H });
  if (!rgb) return { box: null, corners: [] };
  let x0 = W;
  let y0 = H;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      if (rgb[i] + rgb[i + 1] + rgb[i + 2] > 90) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
      }
    }
  if (x1 < 0) return { box: null, corners: ["black", "black", "black", "black"] };
  const name = (x, y) => {
    const i = (Math.round(y) * W + Math.round(x)) * 3;
    const [r, g, b] = [rgb[i], rgb[i + 1], rgb[i + 2]];
    if (r > 170 && g > 170 && b > 170) return "white";
    if (r > 150 && g < 110 && b < 110) return "red";
    if (g > 120 && r < 110 && b < 110) return "green";
    if (b > 150 && r < 110 && g < 120) return "blue";
    if (r + g + b < 60) return "black";
    return `(${r},${g},${b})`;
  };
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  return {
    box: { x0, y0, w: bw, h: bh, aspect: +(bw / bh).toFixed(3) },
    corners: [
      name(x0 + bw / 4, y0 + bh / 4),
      name(x0 + (3 * bw) / 4, y0 + bh / 4),
      name(x0 + bw / 4, y0 + (3 * bh) / 4),
      name(x0 + (3 * bw) / 4, y0 + (3 * bh) / 4),
    ],
  };
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  const holder = mcpPortHolder();
  if (holder) {
    // Another ArtDaddy (maybe the owner's) is never driven or disturbed; another program there (an eval host) only
    // means this app's MCP door opens on the lane's side port instead.
    const who = processInfo(holder);
    report.mcpPortTakenBy = who;
    if (/artdaddy/i.test(who.name))
      throw new Error(`port 19787 is held by ${who.name} (${holder}): another ArtDaddy is running`);
    console.log(
      `port 19787 is held by ${who.name} (${holder}); this app's MCP door opens on its side port`,
    );
  }
  report.othersAtStart = otherApps();
  // The lab gate's reading at the start: a time or memory figure counts only from a run that began READY.
  const wiki = process.env.ARTDADDY_WIKI_DIR;
  if (wiki) {
    const gate = spawnSync(
      "powershell",
      ["-NoProfile", "-File", path.join(wiki, "scripts", "lab", "lab_ready.ps1")],
      { encoding: "utf8" },
    );
    report.lab = (gate.stdout || gate.stderr || "").trim().split(/\r?\n/).pop();
    console.log(`lab gate: ${report.lab}`);
  }
  const page = JSON.parse(readFileSync(path.join(DIST, "qa-build.json"), "utf8"));
  const shell = JSON.parse(readFileSync(path.join(path.dirname(EXE), "build.json"), "utf8"));
  report.build = { page: { dist: DIST, ...page }, shell };
  HAS_HEVC = (page.checkClips ?? []).some((c) => c.box === "hvcC");
  report.build.hevcCheckInPage = HAS_HEVC;
  const backend = await startBackend(API_PORT);
  const pageServer = await startPage(DIST);
  app = new App(EXE, OUT, tag);
  try {
    const boot = await app.launch();
    d = app.d;
    report.build.launchMs = boot.ms;
    report.build.identifier = await d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.version = await d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')");
    report.build.pid = app.pid;
    report.build.pageUrl = await d.eval("location.origin");
    report.build.userAgent = await d.eval("navigator.userAgent");
    report.build.webviewArgsMuted = true;
    if (report.build.identifier !== IDENTIFIER)
      throw new Error(`the app says it is ${report.build.identifier}: a foreign build`);
    memFile = path.join(OUT, `mem-${tag}.jsonl`);
    const sampler = startMemSampler(app.pid, memFile, 1000);
    try {
      const port = await openMcpDoor(d);
      mcp = new Mcp(port);
      await mcp.connect();
      report.build.mcpPort = port;
      report.build.mcpPortHolder = mcpPortHolder(port);
      check(
        "the MCP door is this app's",
        report.build.mcpPortHolder === app.pid,
        `port ${port}, holder ${report.build.mcpPortHolder}, app ${app.pid}`,
      );
      console.log(
        `build ${LABEL}: page ${page.head?.slice(0, 10)} (data: clips ${page.dataUrlClips}), shell ${shell.exeSha256.slice(0, 12)}, v${report.build.version}, pid ${app.pid}, up in ${boot.ms} ms`,
      );
      for (const s of SCEN) {
        console.log(`\n> ${s}`);
        const t0 = Date.now();
        PARTIAL = {};
        // An app that ended in an earlier scenario is started again, so one failure costs that scenario only.
        if (!app.running()) {
          await app.launch();
          d = app.d;
          mcp = new Mcp(await openMcpDoor(d));
          await mcp.connect();
          report.relaunchedBefore = [...(report.relaunchedBefore ?? []), s];
        }
        try {
          const r = await scenarios[s]();
          report.results[s] = Array.isArray(r) ? { items: r } : r;
        } catch (e) {
          const died = !app.running();
          // How it ended arrives a moment after the connection drops.
          const last = app.launches[app.launches.length - 1];
          for (let i = 0; died && !last?.exit && i < 30; i++) await sleep(100);
          const heap = died && last?.exit?.code === HEAP_CORRUPTION;
          report.results[s] = {
            error: String(e?.stack ?? e).slice(0, 2000),
            appEnded: died,
            exit: last?.exit ?? null,
            ...(heap ? { heapCorruption: HEAP_NOTE } : {}),
            partial: PARTIAL,
          };
          check(
            `${s} ran to its end`,
            false,
            `${died ? `the app ended (${JSON.stringify(last?.exit ?? null)}${heap ? `: ${HEAP_NOTE}` : ""}); ` : ""}${String(e?.message ?? e).slice(0, 300)}`,
          );
          await d?.screenshot(path.join(OUT, `${tag}-${s}-error.png`)).catch(() => {});
        }
        if (report.results[s]) report.results[s].ms = Date.now() - t0;
        save();
      }
    } finally {
      sampler.stop();
    }
  } finally {
    report.console = app.console
      .filter(
        (l) =>
          /\[mediaProxy\]|\[resolve\]|\[transcode\]|unsupported|error|exception/i.test(l.text) ||
          l.type === "exception" ||
          l.type === "error",
      )
      .slice(-400);
    report.launches = app.launches;
    await stopAndVerify(app, SCEN, check);
    await pageServer.close();
    report.standIn = backend.seen.slice(0, 200);
    await backend.close();
    await sleep(1500);
    report.removed = [];
    for (const id of created) {
      // The app derives a project's id from its name (sweep_qa104-staging-r1-... becomes sweep_qa104_staging_r1_...).
      if (!id.startsWith(PREFIX) || !id.startsWith("sweep_")) continue;
      try {
        rmSync(projectDir(id), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
        report.removed.push(id);
      } catch (e) {
        report.removed.push(`${id}: ${e.message}`);
      }
    }
    report.finished = new Date().toISOString();
    save();
  }
}

await main().catch((e) => {
  console.error(e);
  report.fatal = String(e?.stack ?? e);
  failed += 1;
  save();
});
console.log(
  `\n${failed ? `${failed} check(s) failed` : "done"}; report ${path.join(OUT, `report-${tag}.json`)}`,
);
process.exit(failed ? 1 : 0);

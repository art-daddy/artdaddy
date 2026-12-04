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
// lane's side port instead (app.mjs openMcpDoor). Projects are named sweep_qa101-...; the lane removes the ones it made
// when it ends, except the old-copies project, which lives across runs until a run with --scenarios cleanup.
//
// Scenarios: proof (the build's kind, from the markers and the app's own log), first (time to the first picture of
// each clip; with --smooth also seeks, a scrub, 20 s of playback and memory), kinds (H.264 the check clip does not
// prove, and what WebView2 answers to VideoDecoder.isConfigSupported for each), window (what the stage shows before
// such a file is looked at), containers, hevc (poster while the copy is made, reads of the original), rotation,
// accuracy (VFR and open-GOP B-frames), export, many (20 videos at once), old-create / old-reopen (copies made under a
// failing check), interrupt (the app closed during a copy).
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

// ---- one project, one clip

let app;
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
    memory: memWindow(memFile, T1, Date.now()),
  };
  return out;
}

async function firstPicture(name) {
  const file = media(name);
  const info = M.probe(file);
  const id = await newProject(`sweep_qa101-${tag}-${name.replace(/\W+/g, "_")}`);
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
  // 0. The build's kind: whether its H.264 check passes, from the markers and the app's own log.
  async proof() {
    const id = await newProject(`sweep_qa101-${tag}-proof`);
    const since = Date.now();
    for (const f of ["vp9_360.mp4", "c_src.mp4"]) await importFile(media(f));
    const end = Date.now() + 120_000;
    let px = proxies(id);
    while (Date.now() < end && px.webok.length + px.copies.length < 2) {
      await sleep(500);
      px = proxies(id);
    }
    const r = {
      proxies: px,
      vp9: decisions(app, "vp9_360.mp4", since),
      h264: decisions(app, "c_src.mp4", since),
    };
    r.answers = [
      ...new Set(
        [...px.webok, ...px.webno].map((f) => /\.(h264-\d)\./.exec(f)?.[1]).filter(Boolean),
      ),
    ];
    r.h264Copied = px.copies.length > 0;
    console.log(
      `  markers ${[...px.webok, ...px.webno].join(" ")}; copies ${px.copies.map((c) => c.f).join(" ") || "none"}`,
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
    const id = await newProject(`sweep_qa101-${tag}-${all ? "kinds16" : "kinds"}`);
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
    const id = await newProject(`sweep_qa101-${tag}-hdr`);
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
        const id = await newProject(`sweep_qa101-${tag}-window-${f.replace(/\W+/g, "_")}`);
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
    const id = await newProject(`sweep_qa101-${tag}-containers`);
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
        const id = await newProject(`sweep_qa101-${tag}-${f.replace(/\W+/g, "_")}`);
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

  // 7. Rotated phone videos: upright at the right display size. Each 2-frame fixture in a project of its own, at the
  // playhead's start, so no seek has to land inside a 0.067 s clip.
  async rotation() {
    const dir = path.join(OUT, "rotation");
    const expected = M.rotationFixtures(dir);
    const out = (PARTIAL.perFile = {});
    for (const f of M.ROTATIONS) {
      const id = await newProject(`sweep_qa101-${tag}-rot-${f.replace(/\W+/g, "_")}`);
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
    const id = await newProject(`sweep_qa101-${tag}-accuracy`);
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

  // 9. Export: a clip from scenario 1 and one from scenario 3, rendered from the originals. Compared across builds.
  async export() {
    const id = await newProject(`sweep_qa101-${tag}-export`);
    const a = await importFile(media("phone1080_g30.mp4"));
    const b = await importFile(media("k_high10.mp4"));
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
    const id = await newProject(`sweep_qa101-${tag}-many`);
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

  // 5. Copies made while the check failed. Made under one build, reopened under another (state in --state).
  async "old-create"() {
    const files = ["phone1080_g30.mp4", "c_src.mp4", "k_high10.mp4"];
    const id = await newProject(`sweep_qa101-old-${Date.now().toString(36)}`);
    created.pop(); // lives across runs
    const refs = [];
    for (const f of files) refs.push(await importFile(media(f)));
    await place({
      entries: refs.map((ref, i) => ({ media_ref: ref, timeline_in: i * 150, duration: 150 })),
    });
    const end = Date.now() + 240_000;
    let px = proxies(id);
    while (Date.now() < end && px.copies.length + px.webok.length < files.length) {
      await sleep(1000);
      px = proxies(id);
    }
    for (const [i] of files.entries())
      await seekAndWait(i * 5 + 2.5, { start: i * 5, ms: 120_000 });
    writeFileSync(STATE, JSON.stringify({ id, files, createdBy: LABEL, proxies: px }, null, 1));
    return { project: id, proxies: px };
  },
  async "old-reopen"() {
    const state = JSON.parse(readFileSync(STATE, "utf8"));
    const before = proxies(state.id);
    const since = Date.now();
    await openProject(state.id);
    const seen = [];
    for (const [i, f] of state.files.entries()) {
      const s = await seekAndWait(i * 5 + 2.5, { start: i * 5, ms: 180_000 });
      const png = path.join(OUT, `${tag}-old-${f}.png`);
      await S.captureStage(d, png);
      seen.push({ f, seek: s, frameMatch: frameMatch(png, media(f)) });
    }
    await sleep(3000);
    const after = proxies(state.id);
    const perFile = Object.fromEntries(state.files.map((f) => [f, decisions(app, f, since)]));
    const sameCopies = before.copies.every((c) =>
      after.copies.some((a) => a.f === c.f && a.bytes === c.bytes && a.mtime === c.mtime),
    );
    return {
      project: state.id,
      createdBy: state.createdBy,
      before,
      after,
      oldCopiesKeptUnchanged: sameCopies,
      newCopies: after.copies
        .filter((a) => !before.copies.some((c) => c.f === a.f))
        .map((c) => c.f),
      seen,
      perFile,
    };
  },

  // 10. The app closed while an HEVC copy is made, then opened again.
  async interrupt() {
    const f = "hevc8_4k_60s.mp4";
    const id = await newProject(`sweep_qa101-${tag}-interrupt`);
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

  // Remove the old-copies project kept across runs.
  async cleanup() {
    const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : null;
    if (state?.id && /^sweep_/.test(state.id)) created.push(state.id);
    return { removing: state?.id ?? null };
  },
};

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
      if (!/^sweep_qa101/.test(id)) continue;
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

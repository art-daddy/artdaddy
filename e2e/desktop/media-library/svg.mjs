// An SVG picture in the REAL app (art-daddy/backlog#338, art-daddy/artdaddy#102): every door it comes in by, the picture
// drawn from it (its size, its clear parts, its colours), its thumbnail and the preview, the hostile files, the local
// tools over MCP, the drawn PNG gone missing, exports through both engines against a PNG twin and against the drawn PNG
// composited by ffmpeg, the other imports, and remove and undo. What the browser lane (e2e/ui/media-library/svgDraw.spec.ts)
// and the Node lane (src/media/svgPicture.smoke.e2e.ts) cannot reach: the web view of the real app drawing a real file,
// the person's doors, the shell's drag, the native Open and Save dialogs, and MCP from another program.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/media-library/svg.mjs [filter]
//
// `filter` picks the scenarios whose name holds one of its words, comma-separated (door, kinds, svgz, hostile, heavy,
// tools, others, undo, export, missing, relink, named; and the SVG leftovers' of art-daddy/artdaddy#118: corners, seen,
// seen-stop, slow, gc, reimport). ARTDADDY_QA_SVG_HEAVY_DIR names a folder of further SVG files whose draw time is
// measured (scenario 5).
//
// `reimport` is the review's finding on #118: a linked SVG imported red, turned blue where it lies and imported again by
// each door (MCP, the + button, File > Import Media, drops on the library, a track and the chat box) and relinked; what
// came in must show blue in the picture drawn from it, in what inspect_media shows a model and in an exported frame.
// Its tile, a clip's thumbnail and a generation reference's bytes may keep the red one (#102's known issue
// art-daddy/backlog#390), and so may the stage until the project is opened again (found pre-existing by the QA of #118):
// each marked as such. Its files and project stand alone, so
// `node --experimental-websocket e2e/desktop/media-library/svg.mjs reimport` re-runs only it.
//
// It MOVES THE PC'S MOUSE and holds its button for about two seconds per drop (five drops): run it only inside the
// real-app slot. The drop helper lets go only over this run's own window (by process id).
//
// The app is the MCP lane's (../mcp/app.mjs): built from THIS worktree under the QA identity `com.artdaddy.qa.mcp`, a
// window titled as a test, its web view's storage in the run folder, the page served by Vite, the API on the shared
// stand-in server (scripts/qa/standInServer.mjs: 503 for everything but the build check, never 401 on a sign-in route),
// so no request can reach a model or a vendor; nothing is ever sent from the chat box. It holds port 19787 while it runs;
// it starts nothing while another program holds that port, and sends an MCP request only after Windows says this run's
// app holds it. It makes two projects, `sweep_qa-svg` and `sweep_qa-svg export`, and removes them through the app at the
// end; the files it makes stay in the run folder as evidence (the 17 MB one is removed).
//
// Output: reports/qa/svg/run-<stamp>/report.json. Exit code 1 when a check failed that is not a known bug.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import {
  dialogState,
  nativeDialog,
  openExportDialog,
  openMenu,
  pressInDialog,
  projectDir,
  removeProjects,
  saveAs,
  waitForEnd,
} from "../export/journey.mjs";
import { ffmpeg, ffprobe, probe } from "../export/media.mjs";
import {
  App,
  artdaddyProcesses,
  buildShell,
  IDENTIFIER,
  linkKeyExists,
  MCP_PORT,
  portHolder,
  processCommandLine,
  removeLinkKey,
  root,
  signInLinkTarget,
  sleep,
  startPage,
  WINDOW_TITLE,
} from "../mcp/app.mjs";
import { doorAnswers, MCP_URL, mcpClient, NotOurPort } from "../mcp/client.mjs";
import { judgeDrawn, rgbaOf, writeHostile, writeKinds } from "./svgFiles.mjs";
import {
  png,
  SAYS,
  swapSvg,
  writeBigNotes,
  writeCorners,
  writeSeen,
  writeSlow,
} from "./svgLeftoverFiles.mjs";

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const wanted = (process.argv[2] ?? "")
  .split(",")
  .map((f) => f.trim())
  .filter(Boolean);
const runDir = path.join(root, "reports", "qa", "svg", `run-${stamp}`);
const filesDir = path.join(runDir, "files");
const exportsDir = path.join(runDir, "exports");
mkdirSync(exportsDir, { recursive: true });
const FIXTURES = path.join(root, "e2e", "ui", "media-library", "fixtures", "media");
const API_PORT = Number(process.env.ARTDADDY_QA_SVG_API_PORT || 8396);
const PROJECT = "sweep_qa-svg";
const EXPORT_PROJECT = "sweep_qa-svg export";
const DROP_HELPER = path.join(root, "e2e", "desktop", "media-library", "osDropFiles.ps1");
const HEAVY_DIR = process.env.ARTDADDY_QA_SVG_HEAVY_DIR || "";
const TOOLS = { ffmpeg: ffmpeg(), ffprobe: ffprobe() };
const FPS = 30;

// The words of a refusal that did not change with SVG (staging's, written out in full).
const TAKES =
  "ArtDaddy takes video as MP4, M4V, MOV, WebM, MKV or AVI files, plus the usual picture, sound and subtitle files.";
const WORDS = {
  txt: `Couldn't import notes.txt: .txt files are not supported yet. It is a text document, not media. ${TAKES}`,
  lottie: `Couldn't import spin.lottie: .lottie files are not supported yet. Lottie animations are not supported. ${TAKES}`,
};
const BUG_144 =
  "art-daddy/backlog#144: a dropped file of a type ArtDaddy does not know is turned away without a word";
/** Found by this lane (2 Dec 2026), outside the SVG change and on staging and main alike, for the scrum master to file:
 *  the person's import (src/lib/upload.ts kindToImport) takes any type it does not know as a video. */
const BUG_UNKNOWN_AS_VIDEO =
  "the + button links a file of a type ArtDaddy does not know (.svgz) as a video: a broken library entry, and no word";

const report = {
  lane: "e2e/desktop/media-library/svg.mjs",
  started: new Date().toISOString(),
  machine: { host: os.hostname(), cpus: os.cpus().length },
  build: {},
  scenarios: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const brief = (v, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// ---------------------------------------------------------------------------------------------------------------
// A web server on this PC that the hostile files link to: every request it gets is counted. It must get none.

const listener = { hits: [], port: 0, server: null };
async function startListener() {
  listener.server = createServer((req, res) => {
    listener.hits.push({ at: Date.now(), line: `${req.method} ${req.url}` });
    res.writeHead(200, { "content-type": "image/png" });
    res.end();
  });
  await new Promise((r) => listener.server.listen(0, "127.0.0.1", r));
  listener.port = listener.server.address().port;
}

// ---------------------------------------------------------------------------------------------------------------
// The files: the kinds, the hostile ones, the doors' copies of the logo, the others.

function makeFiles() {
  const secret = path.join(filesDir, "secret", "secret.png");
  mkdirSync(path.dirname(secret), { recursive: true });
  spawnSync(
    TOOLS.ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0xff00ff:s=64x64",
      "-frames:v",
      "1",
      secret,
    ],
    { windowsHide: true },
  );
  const kinds = writeKinds(path.join(filesDir, "kinds"), TOOLS);
  const hostile = writeHostile(path.join(filesDir, "hostile"), { port: listener.port, secret });
  // One copy of the logo per door, each with its own bytes (so its own library row), named after the door.
  const logo = readFileSync(kinds["logo.svg"].file, "utf8");
  const doors = {};
  for (const door of ["plus", "menu", "drop", "track", "chat", "attach", "start", "mcp"]) {
    const dir = path.join(filesDir, "doors");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `logo-${door}.svg`);
    writeFileSync(file, logo.replace("</svg>", `<!-- ${door} --></svg>`));
    doors[door] = file;
  }
  const others = path.join(filesDir, "others");
  mkdirSync(others, { recursive: true });
  copyFileSync(path.join(FIXTURES, "orange.png"), path.join(others, "orange.png"));
  copyFileSync(path.join(FIXTURES, "rgb_3s.mp4"), path.join(others, "clip.mp4"));
  spawnSync(
    TOOLS.ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=640x360",
      "-frames:v",
      "1",
      "-q:v",
      "3",
      path.join(others, "photo.jpg"),
    ],
    { windowsHide: true },
  );
  writeFileSync(path.join(others, "notes.txt"), "wide, then close\n");
  writeFileSync(path.join(others, "spin.lottie"), readFileSync(path.join(FIXTURES, "notes.pdf")));
  // The export's footage: a moving test picture at 1080p, and a solid orange still for the black icon to sit on.
  const footage = path.join(filesDir, "footage");
  mkdirSync(footage, { recursive: true });
  const video = path.join(footage, "testsrc_1080p_3s.mp4");
  spawnSync(
    TOOLS.ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=1920x1080:r=${FPS}:d=3`,
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=3",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-g",
      String(FPS),
      "-c:a",
      "aac",
      "-shortest",
      video,
    ],
    { windowsHide: true },
  );
  const orange = path.join(footage, "orange_1080p.png");
  spawnSync(
    TOOLS.ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0xff8000:s=1920x1080",
      "-frames:v",
      "1",
      orange,
    ],
    { windowsHide: true },
  );
  // An SVG told by its content, not its name (the review of art-daddy/artdaddy#102): an .svg file imported under the name
  // "Logo"; an SVG with no extension linked under the name "mark.svg"; SVG bytes named "Logo"; and files named .svg that
  // are not SVG (a PNG, plain text, a PNG called just ".svg").
  const named = path.join(filesDir, "named");
  mkdirSync(path.join(named, "dot"), { recursive: true });
  const logoNamed = path.join(named, "logo-named.svg");
  writeFileSync(logoNamed, logo.replace("</svg>", "<!-- named --></svg>"));
  const mark = path.join(named, "mark");
  writeFileSync(
    mark,
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200"><polygon points="20,180 200,20 380,180" fill="#20c040"/></svg>\n`,
  );
  // Another extensionless SVG (its own bytes, so its own row), imported with no name at all: only its content says.
  const mark2 = path.join(named, "mark2");
  writeFileSync(
    mark2,
    `<?xml version="1.0" encoding="UTF-8"?>\n<!-- no name says what this is -->\n<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200"><polygon points="20,180 200,20 380,180" fill="#20c040"/></svg>\n`,
  );
  const purplePng = path.join(named, "_purple.png");
  spawnSync(
    TOOLS.ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x8000c0:s=320x180",
      "-frames:v",
      "1",
      purplePng,
    ],
    { windowsHide: true },
  );
  const pngAsSvg = path.join(named, "notsvg.svg");
  copyFileSync(purplePng, pngAsSvg);
  const textAsSvg = path.join(named, "readme.svg");
  writeFileSync(textAsSvg, "This is not a picture, only a note.\n");
  const dotSvg = path.join(named, "dot", ".svg");
  copyFileSync(purplePng, dotSvg);
  const logoBytes = Buffer.from(logo.replace("</svg>", "<!-- bytes --></svg>")).toString("base64");
  // Relink: a linked SVG (and a second one) whose folder goes away; files whose name and content disagree; then the
  // right file in a new folder, beside a PNG that only calls itself the second SVG.
  const relink = path.join(filesDir, "relink");
  for (const sub of ["orig", "bad", "new"]) mkdirSync(path.join(relink, sub), { recursive: true });
  const relinkLogo = logo.replace("</svg>", "<!-- relink --></svg>");
  const relinkMark = readFileSync(mark, "utf8").replace("</svg>", "<!-- relink --></svg>");
  writeFileSync(path.join(relink, "orig", "relink-logo.svg"), relinkLogo);
  writeFileSync(path.join(relink, "orig", "relink-mark.svg"), relinkMark);
  copyFileSync(purplePng, path.join(relink, "bad", "fake.svg"));
  writeFileSync(path.join(relink, "bad", "picture.png"), relinkLogo);
  writeFileSync(path.join(relink, "new", "relink-logo.svg"), relinkLogo);
  copyFileSync(purplePng, path.join(relink, "new", "relink-mark.svg"));
  // The SVG leftovers (art-daddy/artdaddy#118): #350's corners, #346's pictures with clear parts, #347's slow files.
  const corners = writeCorners(path.join(filesDir, "corners"), {
    port: listener.port,
    secret,
  });
  const seen = writeSeen(path.join(filesDir, "seen"), TOOLS);
  const slow = writeSlow(path.join(filesDir, "slow"));
  // #350 at relink: a linked SVG (and a second) whose folder goes away; an SVG named .png and a page named .svg, each
  // with notes past the first 64 KiB read; then the right file beside a page named as the second SVG.
  const crDir = path.join(filesDir, "corners-relink");
  for (const sub of ["orig", "bad", "new"]) mkdirSync(path.join(crDir, sub), { recursive: true });
  const crLogo = logo.replace("</svg>", "<!-- corners relink --></svg>");
  writeFileSync(path.join(crDir, "orig", "cr-logo.svg"), crLogo);
  writeFileSync(
    path.join(crDir, "orig", "cr-mark.svg"),
    readFileSync(mark, "utf8").replace("</svg>", "<!-- corners relink --></svg>"),
  );
  copyFileSync(corners.notesSvgAsPng.file, path.join(crDir, "bad", "notes-svg.png"));
  copyFileSync(corners.notesHtmlSvg.file, path.join(crDir, "bad", "notes-page.svg"));
  writeFileSync(path.join(crDir, "new", "cr-logo.svg"), crLogo);
  copyFileSync(corners.notesHtmlSvg.file, path.join(crDir, "new", "cr-mark.svg"));
  // #348: one drawing linked from two places (the same bytes).
  const twins = path.join(filesDir, "twins");
  for (const sub of ["a", "b"]) {
    mkdirSync(path.join(twins, sub), { recursive: true });
    writeFileSync(
      path.join(twins, sub, "twin.svg"),
      logo.replace("</svg>", "<!-- one drawing, two places --></svg>"),
    );
  }
  // The review's finding: a red drawing linked by each door that re-imports, turned blue where it lies; and two for
  // relink (the second is the one turned blue, and the first is relinked to it).
  const reimport = { doors: {}, relink: {} };
  for (const door of ["mcp", "plus", "menu", "drop", "track", "chat"]) {
    const dir = path.join(filesDir, "reimport", door);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `swap-${door}.svg`);
    writeFileSync(file, swapSvg("red", door));
    reimport.doors[door] = file;
  }
  for (const sub of ["a", "b"]) {
    const dir = path.join(filesDir, "reimport", "relink", sub);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "swap-relink.svg");
    writeFileSync(file, swapSvg("red", `relink-${sub}`));
    reimport.relink[sub] = file;
  }
  return {
    secret,
    kinds,
    hostile,
    doors,
    others,
    video,
    orange,
    named: { logoNamed, mark, mark2, pngAsSvg, textAsSvg, dotSvg, logoBytes },
    relink,
    corners,
    crDir,
    seen,
    slow,
    twins,
    reimport,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The saved project and the screen.

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
const rows = (id) =>
  readJson(path.join(projectDir(id), "internals", "library.json"), { clips: [] }).clips ?? [];
const savedTimeline = (id) =>
  readJson(path.join(projectDir(id), "internals", "timeline.json"), null);
const allClips = (id) =>
  (savedTimeline(id)?.tracks ?? []).flatMap((tr) =>
    (tr.clips ?? []).map((c) => ({ ...c, track: tr.id })),
  );
/** Every file under the project folder, with its size. */
function projectFiles(id) {
  const base = projectDir(id);
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else {
        let size = -1;
        try {
          size = statSync(full).size;
        } catch {
          /* gone while listed */
        }
        out.push(`${path.relative(base, full)} ${size}`);
      }
    }
  };
  walk(base);
  return out.sort();
}

const NOTICE = `[...document.querySelectorAll('[role=status]')].find((e) => [...e.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Dismiss'))`;
async function dismiss(d) {
  await d.eval(
    `(() => { const n = ${NOTICE}; n?.querySelector('button')?.click(); return true; })()`,
  );
  await d.waitFor(`!${NOTICE}`, 5000).catch(() => {});
}
/** Note in the page every notice text that shows, and when (a MutationObserver, so a notice replaced at once is seen). */
const WATCH_NOTICE = `(() => {
  window.__qaNotices = [];
  window.__qaObserver?.disconnect();
  const look = () => {
    const n = ${NOTICE};
    const t = n ? (n.firstChild?.textContent ?? '').trim() : '';
    const seen = window.__qaNotices;
    if (t && (!seen.length || seen[seen.length - 1].text !== t)) seen.push({ text: t, at: Date.now() });
  };
  window.__qaObserver = new MutationObserver(look);
  window.__qaObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
  look();
  return true;
})()`;
const noticesSeen = (d) => d.eval("window.__qaNotices ?? []");

/** The page's main thread, watched: a beat every 50 ms, and the longest gap between two beats since the last reset. A
 *  picture drawn on the main thread shows here as a gap; the app's window does not answer a click for as long. */
const BEAT = `(() => {
  if (!window.__qaBeat) {
    window.__qaBeat = { last: performance.now(), maxGap: 0 };
    setInterval(() => { const n = performance.now(); const g = n - window.__qaBeat.last; if (g > window.__qaBeat.maxGap) window.__qaBeat.maxGap = g; window.__qaBeat.last = n; }, 50);
  }
  window.__qaBeat.maxGap = 0; window.__qaBeat.last = performance.now();
  return true;
})()`;
const beatGap = (d) => d.eval("Math.round(window.__qaBeat?.maxGap ?? -1)");

/** Where the app keeps what it derives from a source, asked of the app's own module (not re-derived here). */
const appRel = (d, fn, source) =>
  d.eval(
    `import('/src/preview/proxyPaths.ts').then((m) => m.${fn}(${JSON.stringify(String(source))}))`,
  );

// ---------------------------------------------------------------------------------------------------------------
// The app's requests, seen over CDP: Tauri's IPC is a request to http://ipc.localhost/<command>; anything that is not
// IPC, the app's own files, the page's server or the stand-in would be a request leaving the page.

const LOCAL =
  /^(http:\/\/ipc\.localhost\/|http:\/\/asset\.localhost\/|https?:\/\/(127\.0\.0\.1|localhost):\d+\/|data:|blob:|ws:\/\/(127\.0\.0\.1|localhost))/;
const READING =
  /^(probe_media_file|read_file_head|read_file_range|plugin:fs\|read_file|plugin:fs\|read|plugin:fs\|read_text_file)$/;
function watchNetwork(d, state) {
  const byId = new Map();
  d.onEvent = (m) => {
    if (m.method === "Network.requestWillBeSent") {
      const url = m.params?.request?.url ?? "";
      const at = Number.isFinite(m.params.wallTime)
        ? Math.round(m.params.wallTime * 1000)
        : Date.now();
      if (!url.startsWith("http://ipc.localhost/")) {
        state.net.push({ url: url.slice(0, 300), at });
        return;
      }
      const call = {
        cmd: decodeURIComponent(url.slice("http://ipc.localhost/".length).split("?")[0]),
        body: String(m.params.request.postData ?? "").slice(0, 2000),
        headers: JSON.stringify(m.params.request.headers ?? {}).slice(0, 2000),
        at,
        mono: m.params.timestamp,
        answeredAt: null,
      };
      state.ipc.push(call);
      byId.set(m.params.requestId, call);
    } else if (m.method === "Network.loadingFinished" || m.method === "Network.loadingFailed") {
      const call = byId.get(m.params?.requestId);
      if (call && call.answeredAt === null && Number.isFinite(call.mono))
        call.answeredAt = Math.round(call.at + (m.params.timestamp - call.mono) * 1000);
    }
  };
}
const dialogAnsweredAt = (calls, from) =>
  calls
    .slice(from)
    .filter((c) => c.cmd === "plugin:dialog|open" && c.answeredAt !== null)
    .map((c) => c.answeredAt)
    .sort((a, b) => a - b)
    .pop() ?? null;
/** Requests since `from` that left for somewhere that is not this PC's app, page or stand-in. */
const leftThePc = (state, from) => state.net.slice(from).filter((r) => !LOCAL.test(r.url));
/** Requests since `from` to the listener the hostile files link to (by its port, whatever the host is called). */
const toListener = (state, from) =>
  state.net.slice(from).filter((r) => r.url.includes(`:${listener.port}/`));

// ---------------------------------------------------------------------------------------------------------------
// A real drag from the shell; the native Open dialog.

function helper(args) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", DROP_HELPER, ...args],
    // Not hidden: Windows turns a hidden process's first window show into a hide, and the drag source is a window.
    { encoding: "utf8", windowsHide: false, timeout: 60_000 },
  );
  return `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
}

/** Drop `files` from the shell onto the drop zone `zone` (its first element on screen). */
async function shellDrop(app, files, zone) {
  const raised = helper(["-ProcessId", String(app.pid), "-Raise"]);
  const [ox, oy, state] = raised.split(",");
  if (!Number.isFinite(Number(ox)) || state === "noapp" || state === "nowindow")
    throw new Error(`could not raise the app's window: ${raised}`);
  await sleep(1200);
  const at = await app.d
    .eval(`(() => { const el = [...document.querySelectorAll('[data-artdaddy-drop="${zone}"]')]
      .find((e) => { const r = e.getBoundingClientRect(); return r.width > 20 && r.height > 10; });
    if (!el) return null; const r = el.getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 400), y: r.y + Math.min(r.height / 2, 220), dpr: window.devicePixelRatio }; })()`);
  if (!at) throw new NotRun(`no ${zone} drop zone on screen`);
  const x = Math.round(Number(ox) + at.x * at.dpr);
  const y = Math.round(Number(oy) + at.y * at.dpr);
  const out = helper([
    "-ProcessId",
    String(app.pid),
    "-Files",
    files.join("|"),
    "-X",
    String(x),
    "-Y",
    String(y),
  ]);
  const released = Number(/releasedAt=(\d+)/.exec(out)?.[1] ?? NaN);
  const ok = !/ABORT|TIMEOUT/.test(out) && Number.isFinite(released);
  return { ok, out, released };
}

/** Click what opens the Open dialog, type `file` into its name box, press Open. Resolves with when Open was pressed. */
async function pick(t, open, title, file) {
  const from = t.state.ipc.length;
  await open();
  const answered = nativeDialog(t.app.pid, [
    "-Kind",
    "save",
    "-Title",
    title,
    "-Path",
    file,
    "-TimeoutMs",
    "60000",
  ]);
  // The helper blocked this process: let the page's queued events in before judging.
  await sleep(400);
  if (!answered.ok) {
    nativeDialog(t.app.pid, ["-Kind", "sweep", "-TimeoutMs", "5000"]);
    throw new NotRun(
      `the "${title}" dialog did not take the name typed into its box: ${JSON.stringify(answered)}`,
    );
  }
  for (let i = 0; i < 20 && dialogAnsweredAt(t.state.ipc, from) === null; i++) await sleep(100);
  return dialogAnsweredAt(t.state.ipc, from) ?? Date.now();
}
const plusButton = (t) => () =>
  t.app.d.click('[data-artdaddy-drop="library"] button[aria-label="import media"]');

/** A right-click with the real mouse buttons of CDP's input (the library's row menu opens on it). */
async function rightClick(d, selector) {
  const c = await d.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)});
    if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!c) throw new NotRun(`nothing to right-click: ${selector}`);
  await d.cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: c.x,
    y: c.y,
    button: "none",
  });
  for (const type of ["mousePressed", "mouseReleased"])
    await d.cdp.send("Input.dispatchMouseEvent", {
      type,
      x: c.x,
      y: c.y,
      button: "right",
      clickCount: 1,
    });
  await sleep(250);
}

// ---------------------------------------------------------------------------------------------------------------
// Pictures of the screen.

/** The preview's picture as the person sees it: a screenshot of the stage's canvas, decoded. */
async function stageShot(d, name) {
  const rect =
    await d.eval(`(() => { const c = [...document.querySelectorAll('canvas.rounded.bg-black')]
      .map((e) => e.getBoundingClientRect()).filter((r) => r.width > 50 && r.height > 50)
      .sort((a, b) => b.width * b.height - a.width * a.height)[0];
    return c ? { x: c.x, y: c.y, width: c.width, height: c.height } : null; })()`);
  if (!rect) return null;
  return shotOf(d, rect, name);
}
async function shotOf(d, rect, name) {
  const { data } = await d.cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...rect, scale: 1 },
  });
  const file = path.join(runDir, `${name}.png`);
  writeFileSync(file, Buffer.from(data, "base64"));
  return { file, pic: rgbaOf(file, TOOLS) };
}
/** The share of a picture's pixels that `pred(r, g, b)` holds for. */
function share(pic, pred, box = null) {
  const x0 = box?.x0 ?? 0;
  const y0 = box?.y0 ?? 0;
  const x1 = box?.x1 ?? pic.width;
  const y1 = box?.y1 ?? pic.height;
  let n = 0;
  let all = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const i = (y * pic.width + x) * 4;
      all++;
      if (pred(pic.data[i], pic.data[i + 1], pic.data[i + 2])) n++;
    }
  return all ? n / all : 0;
}
const isRed = (r, g, b) => r > 170 && g < 90 && b < 90;
const isBlue = (r, g, b) => b > 160 && r < 90 && g < 160;
const isOrange = (r, g, b) => r > 200 && g > 90 && g < 185 && b < 60;
const isBlack = (r, g, b) => r < 10 && g < 10 && b < 10;
const isGreen = (r, g, b) => g > 150 && r < 90 && b < 120;
const isPurple = (r, g, b) => r > 90 && r < 170 && g < 60 && b > 150;
const COLOUR = { red: isRed, blue: isBlue, green: isGreen, purple: isPurple };
/** Words a person can read: a sentence of their own, not a stack, an object or an internal name. */
const plainWords = (s) =>
  typeof s === "string" &&
  s.length > 20 &&
  s.length < 700 &&
  !/\bat \S+ \(|\bundefined\b|\bnull\b|TypeError|RangeError|\[object |ENOENT|EPERM/.test(s);
/** The red share of the square of half-size `half` around (cx, cy) in 1920 x 1080 canvas pixels, read from a picture of
 *  the canvas at any size (a stage screenshot) or from a decoded 1920 x 1080 rgb24 frame. The logo's circle covers it
 *  whole; the moving test picture under it never paints it all red. */
function coreRed(src, { cx, cy, half }) {
  const rgba = !!src.pic;
  const w = rgba ? src.pic.width : 1920;
  const h = rgba ? src.pic.height : 1080;
  const data = rgba ? src.pic.data : src;
  const f = w / 1920;
  let n = 0;
  let all = 0;
  for (let y = Math.round((cy - half) * f); y < Math.round((cy + half) * f); y++)
    for (let x = Math.round((cx - half) * f); x < Math.round((cx + half) * f); x++) {
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const i = (y * w + x) * (rgba ? 4 : 3);
      all++;
      if (isRed(data[i], data[i + 1], data[i + 2])) n++;
    }
  return all ? n / all : 0;
}

/** A frame before `frame` that no picture covers (the stage must be black there), or null. Read from the editor. */
async function gapBefore(d, frame) {
  const spans = await d.eval(
    "(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).filter((tr) => (tr.kind ?? 'video') !== 'audio').flatMap((tr) => (tr.clips ?? []).map((c) => [Number(c.timeline_in) || 0, Number(c.timeline_out) || 0]))",
  );
  const covered = (f) => (spans ?? []).some(([a, b]) => f >= a && f < b);
  for (let f = frame - 1; f >= 0; f--) if (!covered(f)) return f;
  return null;
}

/** Put the playhead on `frame`, clear the selection, and wait until the stage shows what `want(pic)` asks.
 *
 *  The app's window is raised first: a web view whose window is covered stops drawing, and a screenshot of it then
 *  shows the last picture it drew (seen 2 Dec 2026: every look showed the frame of the look before). And the stage must
 *  first be seen black at an empty frame before the target: a stage that does not redraw cannot pass a check by
 *  showing an older picture that happens to look right. */
async function stageAt(t, frame, want, name, opts = {}) {
  const { ms = 15_000 } = typeof opts === "number" ? { ms: opts } : opts;
  const raised = helper(["-ProcessId", String(t.app.pid), "-Raise"]);
  await sleep(500);
  const seek = (f) =>
    t.app.d.eval(
      `(async () => { const s = window.__artdaddyTest.editor.getState(); s.select?.(null); s.setPlayhead(${f} / (Number(s.timeline?.canvas?.fps) || ${FPS})); return true; })()`,
    );
  const watch = async (pred, limit, label) => {
    const t0 = performance.now();
    let last = null;
    while (performance.now() - t0 < limit) {
      await sleep(400);
      last = await stageShot(t.app.d, label);
      if (last && pred(last.pic)) return { ...last, ms: performance.now() - t0, ok: true };
    }
    return { ...(last ?? {}), ms: performance.now() - t0, ok: false };
  };
  const gap = await gapBefore(t.app.d, frame);
  if (gap !== null) {
    await seek(gap);
    const dark = await watch((pic) => share(pic, isBlack) > 0.97, 8000, `${name}-gap`);
    if (!dark.ok) {
      t.note(
        `${name}: the stage was not black at the empty frame ${gap} (window: ${raised}); it is not redrawing`,
      );
      return { ...dark, ok: false, frozen: true };
    }
  } else t.note(`${name}: no empty frame before ${frame} to prove the stage redraws`);
  await seek(frame);
  return watch(want, ms, name);
}

// ---------------------------------------------------------------------------------------------------------------

class NotRun extends Error {
  notRun = true;
}

function context(s, app, state) {
  const result = { name: s.name, what: s.what, checks: [], times: [], notes: [] };
  const t = {
    result,
    app,
    state,
    check(what, ok, detail = "") {
      result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? "") });
      console.log(
        `  ${ok ? "ok  " : "FAIL"} ${what}${detail !== "" ? ` — ${brief(String(detail), 300)}` : ""}`,
      );
      return !!ok;
    },
    /** A check that fails today because the app is wrong outside this change: the run stays green, and the mark
     *  shows the day it is fixed. */
    knownBug(title, what, ok, detail = "") {
      result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? ""), knownBug: title });
      console.log(
        `  ${ok ? "PASS (known bug fixed? remove the mark)" : "xfail"} ${what}${detail ? ` — ${brief(String(detail), 300)}` : ""} [${title}]`,
      );
      return !!ok;
    },
    note(text) {
      result.notes.push(text);
      console.log(`  note ${text}`);
    },
    time(name, ms) {
      result.times.push({ name, ms: Math.round(ms) });
      record(name, ms);
      console.log(`  time ${name}: ${Math.round(ms)} ms`);
    },
  };
  return t;
}

async function runScenario(s, app, state) {
  const t = context(s, app, state);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    await s.run(t);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    if (e instanceof NotOurPort || e?.notRun) t.result.notRun = e.message;
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await app.d?.screenshot(path.join(runDir, `${s.name}-error.png`)).catch(() => {});
  }
  await dismiss(app.d).catch(() => {});
  t.result.ms = Math.round(performance.now() - began);
  t.result.status = t.result.notRun
    ? "not run"
    : t.result.error || t.result.checks.some((c) => !c.ok && !c.knownBug)
      ? "fail"
      : t.result.checks.some((c) => !c.ok && c.knownBug)
        ? "expected failure"
        : "pass";
  report.scenarios.push(t.result);
  console.log(`  ${t.result.status.toUpperCase()} (${(t.result.ms / 1000).toFixed(1)} s)`);
}

async function eventually(fn, ms = 5000, every = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(every);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What every door must give: one row, a picture, the PNG drawn from it, a PNG poster, a tile that shows it, a clip, and
// the preview showing it.

const LOGO_SPEC = () => report.files.kinds["logo.svg"];

/** The drawn PNG of a library row's source, judged; and its poster. Returns the row, or null. */
async function judgeRow(t, name, file, { startedAt = null, label = "", linked = true } = {}) {
  const row = await eventually(
    () => rows(t.state.id).find((r) => r.filename === name) ?? null,
    60_000,
  );
  if (
    !t.check(
      `${name}: it entered the library`,
      !!row,
      JSON.stringify(
        rows(t.state.id)
          .map((r) => r.filename)
          .slice(-8),
      ),
    )
  )
    return null;
  if (startedAt)
    t.time(
      `import: an SVG's library row after ${label} (dev build)`,
      Number(row.added_at) * 1000 - startedAt,
    );
  t.check(
    `${name}: as a picture (kind image)${linked ? ", linked where it lies" : ""}`,
    row.kind === "image" &&
      (!linked || (row.external === true && path.resolve(String(row.path)) === path.resolve(file))),
    JSON.stringify(row),
  );
  t.check(
    `${name}: one row, not two`,
    rows(t.state.id).filter((r) => r.filename === name).length === 1,
  );
  const pngRel = await appRel(t.app.d, "imageProxyRel", row.path);
  const png = path.join(projectDir(t.state.id), pngRel);
  if (t.check(`${name}: the PNG drawn from it is in the project's cache`, existsSync(png), pngRel))
    for (const c of judgeDrawn(rgbaOf(png, TOOLS), LOGO_SPEC()))
      t.check(`${name}: its PNG ${c.label}`, c.ok, c.detail);
  const posterRel = await appRel(t.app.d, "posterRel", row.path);
  const poster = path.join(projectDir(t.state.id), posterRel);
  const t0 = performance.now();
  const hasPoster = await eventually(() => existsSync(poster), 30_000, 200);
  if (
    t.check(
      `${name}: its thumbnail (poster) is a PNG`,
      hasPoster && /\.png$/.test(posterRel),
      posterRel,
    )
  ) {
    t.time("library: an SVG's poster made after its row (dev build)", performance.now() - t0);
    const p = rgbaOf(poster, TOOLS);
    t.check(
      `${name}: the poster keeps the clear parts clear (360 high, a corner with alpha 0)`,
      p.height === 360 && /a/.test(p.pixFmt) && p.at(2, 2)[3] === 0,
      `${p.width}x${p.height} ${p.pixFmt} corner ${p.at(2, 2).join(",")}`,
    );
  }
  return { row, png, poster };
}

/** The library tile of `name` shows a picture (an image that loaded), and from which file. */
async function tileShows(t, name, { startedAt = null, label = "" } = {}) {
  const sel = `[data-artdaddy-drop="library"] button[title=${JSON.stringify(name)}] img`;
  const t0 = performance.now();
  const img = await t.app.d
    .waitFor(
      `(() => { const i = document.querySelector(${JSON.stringify(sel)}); return i && i.complete && i.naturalWidth > 0 ? { src: i.currentSrc || i.src, w: i.naturalWidth, h: i.naturalHeight } : null; })()`,
      30_000,
      150,
    )
    .catch(() => null);
  if (t.check(`${name}: its library tile shows a picture`, !!img, JSON.stringify(img)))
    t.time(
      startedAt
        ? `library: an SVG's tile shows its picture after ${label} (dev build)`
        : "library: an SVG's tile shows its picture (dev build)",
      startedAt ? Date.now() - startedAt : performance.now() - t0,
    );
  return img;
}

/** Place a library row on the first video track after everything on it, with the editor's own addClip (setup), and
 *  return the saved clip. */
async function placeRow(t, row, { trackIndex = 0 } = {}) {
  const tracks = await t.app.d.eval(
    "(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).filter((tr) => (tr.kind ?? 'video') === 'video').map((tr) => tr.id)",
  );
  const track = tracks[trackIndex];
  const end = Math.max(
    0,
    ...allClips(t.state.id)
      .filter((c) => c.track === track)
      .map((c) => Number(c.timeline_out) || 0),
  );
  const at = end + 15;
  const ref = row.external ? row.id : row.path;
  const r = await t.app.d.eval(
    `window.__artdaddyTest.editor.getState().addClip(${JSON.stringify(ref)}, ${JSON.stringify(track)}, ${at}).then(() => 'ok', (e) => 'threw: ' + String(e))`,
  );
  if (r !== "ok") throw new Error(`addClip ${row.filename}: ${r}`);
  return eventually(
    () => allClips(t.state.id).find((c) => c.timeline_in === at && c.track === track) ?? null,
    20_000,
    150,
  );
}

/** The person's import landed: judge it all, place it and look at the stage. */
async function landed(t, name, file, { startedAt, label }) {
  const got = await judgeRow(t, name, file, { startedAt, label });
  if (!got) return null;
  await tileShows(t, name, { startedAt, label });
  const clip = await placeRow(t, got.row);
  if (
    !t.check(
      `${name}: it places on the timeline as a picture`,
      clip?.kind === "image" || clip?.kind === undefined,
      JSON.stringify(clip),
    )
  )
    return got;
  const seen = await stageAt(
    t,
    clip.timeline_in + 5,
    (pic) => share(pic, isRed) > 0.004 && share(pic, isBlue) > 0.004,
    `stage-${name}`,
  );
  t.check(
    `${name}: the preview shows it (its red and its blue on the stage)`,
    seen.ok,
    seen.pic
      ? `red ${share(seen.pic, isRed).toFixed(3)} blue ${share(seen.pic, isBlue).toFixed(3)}`
      : "no stage",
  );
  if (seen.ok)
    t.time(
      "preview: an SVG clip's picture on the stage after the playhead moves to it (dev build)",
      seen.ms,
    );
  return { ...got, clip };
}

// ---------------------------------------------------------------------------------------------------------------

const scenarios = [
  {
    name: "door-start-screen",
    what: "The start screen: an SVG dragged from the shell onto the prompt box",
    noProject: true,
    async run(t) {
      const file = t.state.files.doors.start;
      await t.app.d.eval(WATCH_NOTICE);
      const drop = await shellDrop(t.app, [file], "picker");
      t.note(`drag helper: ${drop.out}`);
      if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
      const chip = await t.app.d
        .waitFor(
          `[...document.querySelectorAll('ul[aria-label="Footage"] li')].map((l) => l.innerText.trim()).find((x) => x.includes('logo-start.svg'))`,
          10_000,
        )
        .catch(() => null);
      t.check("the prompt box takes it as footage (a chip named logo-start.svg)", !!chip, chip);
      const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
      t.check(
        "no word of refusal",
        !seen.some((s) => /Couldn't import|not supported/.test(s)),
        JSON.stringify(seen),
      );
      t.note(
        "its import runs only with the first message, which sends a turn to the agent: not pressed (never send)",
      );
      await t.app.d.eval(
        `document.querySelector('[aria-label="Remove logo-start.svg"]')?.click(); true`,
      );
    },
  },
  {
    name: "door-plus",
    what: "The library's + button: an SVG picked in the Open dialog",
    async run(t) {
      const file = t.state.files.doors.plus;
      await t.app.d.eval(WATCH_NOTICE);
      const pressed = await pick(t, plusButton(t), "Import media", file);
      await landed(t, "logo-plus.svg", file, {
        startedAt: pressed,
        label: "the + button's Open dialog",
      });
      const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
      t.check(
        "no word of refusal",
        !seen.some((s) => /Couldn't import|not supported/.test(s)),
        JSON.stringify(seen),
      );
    },
  },
  {
    name: "door-menu",
    what: "File > Import Media: an SVG picked in the Link media dialog",
    async run(t) {
      const file = t.state.files.doors.menu;
      // The menu's own words show for 3 s once the import is done, perhaps while the dialog helper still holds this
      // process: noted in the page as they show.
      await t.app.d.eval(`(() => { window.__qaToasts = []; window.__qaToastObs?.disconnect();
        window.__qaToastObs = new MutationObserver((records) => { for (const r of records) for (const n of [r.target, ...r.addedNodes]) {
          const x = (n.textContent ?? '').trim(); if (x.length < 40 && /^(Importing|Linked) \\d+ file\\(s\\)/.test(x) && !window.__qaToasts.includes(x)) window.__qaToasts.push(x); } });
        window.__qaToastObs.observe(document.body, { subtree: true, childList: true, characterData: true }); return true; })()`);
      const pressed = await pick(
        t,
        () => openMenu(t.app.d, "File", "Import Media…"),
        "Link media*",
        file,
      );
      const toasts = await t.app.d
        .waitFor(
          `(window.__qaToasts ?? []).some((x) => /^Linked \\d+ file\\(s\\)$/.test(x)) && window.__qaToasts`,
          30_000,
          100,
        )
        .catch(() => t.app.d.eval("window.__qaToasts ?? []"));
      t.check(
        "the menu says it linked 1 file",
        Array.isArray(toasts) && toasts.includes("Linked 1 file(s)"),
        JSON.stringify(toasts),
      );
      await landed(t, "logo-menu.svg", file, { startedAt: pressed, label: "File > Import Media" });
    },
  },
  {
    name: "door-drop-library",
    what: "An SVG dragged from the shell onto the library",
    async run(t) {
      const file = t.state.files.doors.drop;
      await t.app.d.eval(WATCH_NOTICE);
      const drop = await shellDrop(t.app, [file], "library");
      t.note(`drag helper: ${drop.out}`);
      if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
      await landed(t, "logo-drop.svg", file, {
        startedAt: drop.released,
        label: "a drop on the library",
      });
      const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
      t.check(
        "no word of refusal",
        !seen.some((s) => /Couldn't import|not supported/.test(s)),
        JSON.stringify(seen),
      );
    },
  },
  {
    name: "door-drop-track",
    what: "An SVG dragged from the shell onto a timeline track",
    async run(t) {
      const file = t.state.files.doors.track;
      const before = allClips(t.state.id).length;
      const drop = await shellDrop(t.app, [file], "track");
      t.note(`drag helper: ${drop.out}`);
      if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
      const got = await judgeRow(t, "logo-track.svg", file, {
        startedAt: drop.released,
        label: "a drop on a track",
      });
      if (!got) return;
      const clip = await eventually(
        () =>
          allClips(t.state.id).find(
            (c) => c.media_ref === got.row.id || String(c.media_ref).endsWith("logo-track.svg"),
          ) ?? null,
        30_000,
        150,
      );
      t.check(
        "a clip of it lands on the track it was dropped on",
        !!clip && allClips(t.state.id).length === before + 1,
        JSON.stringify(clip),
      );
      if (clip) {
        t.time(
          "timeline: an SVG dropped on a track to its clip (dev build)",
          Date.now() - drop.released,
        );
        const seen = await stageAt(
          t,
          clip.timeline_in + 5,
          (pic) => share(pic, isRed) > 0.004 && share(pic, isBlue) > 0.004,
          "stage-logo-track",
        );
        t.check(
          "the preview shows it",
          seen.ok,
          seen.pic
            ? `red ${share(seen.pic, isRed).toFixed(3)} blue ${share(seen.pic, isBlue).toFixed(3)}`
            : "no stage",
        );
      }
      await tileShows(t, "logo-track.svg");
    },
  },
  {
    name: "door-drop-chat",
    what: "An SVG dragged from the shell onto the chat box (attached, never sent)",
    async run(t) {
      const file = t.state.files.doors.chat;
      const sentBefore = t.state.standIn.lines().filter((l) => /\/inference/.test(l)).length;
      const drop = await shellDrop(t.app, [file], "chat");
      t.note(`drag helper: ${drop.out}`);
      if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
      const chip = await t.app.d
        .waitFor(
          `[...document.querySelectorAll('[data-artdaddy-drop="chat"] span')].map((s) => s.innerText.trim()).find((x) => x.includes('logo-chat.svg'))`,
          30_000,
          150,
        )
        .catch(() => null);
      t.check(
        "an attachment chip for it shows above the message box, as a picture",
        !!chip && chip.includes("\uD83D\uDDBC"),
        chip,
      );
      if (chip)
        t.time(
          "chat: an SVG dropped on the chat box to its attachment chip (dev build)",
          Date.now() - drop.released,
        );
      await landed(t, "logo-chat.svg", file, {});
      await t.app.d.eval(
        `[...document.querySelectorAll('[aria-label="remove attachment"]')].forEach((b) => b.click()); true`,
      );
      const sent = t.state.standIn.lines().filter((l) => /\/inference/.test(l)).length - sentBefore;
      t.check("nothing was sent to the agent", sent === 0, `${sent} inference requests`);
    },
  },
  {
    name: "door-attach",
    what: "The chat box's attach button: an SVG picked in the Attach media dialog (attached, never sent)",
    async run(t) {
      const file = t.state.files.doors.attach;
      const button = await t.app.d.eval(
        `(() => { const b = document.querySelector('button[title="Attach images, video, or audio"]'); return b ? { disabled: b.disabled } : null; })()`,
      );
      if (!button || button.disabled)
        throw new NotRun(
          `the attach button is ${button ? "disabled (it needs a signed-in, reachable server: the stand-in answers 503)" : "not on screen"}`,
        );
      const pressed = await pick(
        t,
        () => t.app.d.click('button[title="Attach images, video, or audio"]'),
        "Attach media",
        file,
      );
      const chip = await t.app.d
        .waitFor(
          `[...document.querySelectorAll('[data-artdaddy-drop="chat"] span')].map((s) => s.innerText.trim()).find((x) => x.includes('logo-attach.svg'))`,
          30_000,
          150,
        )
        .catch(() => null);
      t.check(
        "an attachment chip for it shows, as a picture",
        !!chip && chip.includes("\uD83D\uDDBC"),
        chip,
      );
      await landed(t, "logo-attach.svg", file, {
        startedAt: pressed,
        label: "the chat's attach dialog",
      });
      await t.app.d.eval(
        `[...document.querySelectorAll('[aria-label="remove attachment"]')].forEach((b) => b.click()); true`,
      );
    },
  },
  {
    name: "door-mcp",
    what: "import_media over MCP from another program, on this run's app",
    async run(t) {
      const file = t.state.files.doors.mcp;
      const out = await t.state.call("import_media", { source: { path: file } });
      t.time("mcp: import_media of an SVG answered (dev build)", out.ms);
      const p = out.payload ?? {};
      t.check(
        "ok, as a picture, with a media_ref",
        p.ok === true && p.kind === "image" && /^media_[0-9a-f]{12}$/.test(String(p.media_ref)),
        brief(out.text, 300),
      );
      t.check("the reply carries no path", !/[A-Za-z]:[\\/]/.test(out.text), brief(out.text, 300));
      const got = await landed(t, "logo-mcp.svg", file, {});
      if (got) t.state.logo = got;
    },
  },
  {
    name: "kinds",
    what: "Kinds of real SVG, imported over MCP as one folder: each drawn at its size, clear where clear, its colours where drawn",
    async run(t) {
      const kinds = t.state.files.kinds;
      const out = await t.state.call("import_media", {
        source: { path: path.dirname(kinds["logo.svg"].file) },
      });
      t.time(
        `mcp: import_media of a folder of ${Object.keys(kinds).filter((n) => n.endsWith(".svg")).length} SVGs answered (dev build)`,
        out.ms,
      );
      const p = out.payload ?? {};
      const names = Object.keys(kinds).filter((n) => n.endsWith(".svg"));
      t.check(
        `every one came in (${names.length})`,
        p.ok === true && p.count === names.length,
        brief(out.text, 400),
      );
      for (const name of names) {
        const row = rows(t.state.id).find((r) => r.filename === name);
        if (
          !t.check(
            `${name} (${kinds[name].what}): a picture row`,
            row?.kind === "image",
            JSON.stringify(row),
          )
        )
          continue;
        const pngRel = await appRel(t.app.d, "imageProxyRel", row.path);
        const png = path.join(projectDir(t.state.id), pngRel);
        if (!t.check(`${name}: drawn PNG present`, existsSync(png), pngRel)) continue;
        for (const c of judgeDrawn(rgbaOf(png, TOOLS), kinds[name]))
          t.check(`${name}: ${c.label}`, c.ok, c.detail);
        const poster = path.join(
          projectDir(t.state.id),
          await appRel(t.app.d, "posterRel", row.path),
        );
        t.check(
          `${name}: a PNG poster`,
          await eventually(() => existsSync(poster) && /\.png$/.test(poster), 30_000, 200),
          poster,
        );
      }
      t.state.kindRows = Object.fromEntries(
        names.map((n) => [n, rows(t.state.id).find((r) => r.filename === n)]),
      );
    },
  },
  {
    name: "kinds-black-icon",
    what: "The black icon on a clear background: its tile and its picture over an orange layer are not a black square",
    async run(t) {
      const icon = t.state.kindRows?.["black-icon.svg"];
      if (!icon) throw new NotRun("the kinds scenario did not bring the black icon in");
      const img = await tileShows(t, "black-icon.svg");
      const posterRel = await appRel(t.app.d, "posterRel", icon.path);
      t.check(
        "its tile shows the PNG poster",
        !!img && decodeURIComponent(String(img.src)).includes(posterRel.split("/").pop()),
        img?.src,
      );
      const posterFile = path.join(projectDir(t.state.id), posterRel);
      if (existsSync(posterFile)) {
        const p = rgbaOf(posterFile, TOOLS);
        const mid = p.at(Math.floor(p.width / 2), Math.floor(p.height / 2));
        const corner = p.at(Math.floor(p.width * 0.1), Math.floor(p.height * 0.1));
        t.check(
          "its poster: black and opaque where the icon is, clear where it is not (not a black square)",
          mid[3] > 240 && mid[0] < 20 && corner[3] === 0,
          `middle rgba(${mid.join(",")}) corner rgba(${corner.join(",")})`,
        );
      }
      if (img) {
        const rect = await t.app.d.eval(
          `(() => { const r = document.querySelector('[data-artdaddy-drop="library"] button[title="black-icon.svg"] img').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
        );
        const tile = await shotOf(t.app.d, rect, "tile-black-icon");
        // The tile draws the square poster cover-fit (its middle band shows), at 80% opacity, darkened on the left. On the
        // right, away from that shade: a clear spot of the icon (19, 7 of its 24 units) shows the tile under it, and a
        // spot of the plus (19, 12) is black. A black square would make both black.
        const luma = (x, y) => {
          const i =
            (Math.floor(y * tile.pic.height) * tile.pic.width + Math.floor(x * tile.pic.width)) * 4;
          const d = tile.pic.data;
          return 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        };
        const clear = luma(19 / 24, (7 - 5.25) / 13.5);
        const plus = luma(19 / 24, (12 - 5.25) / 13.5);
        t.check(
          "on screen its tile shows the tile's own colour where the icon is clear, and black where it is drawn",
          clear - plus >= 6,
          `clear spot luma ${clear.toFixed(1)}, plus spot luma ${plus.toFixed(1)} (screenshot ${tile.file})`,
        );
      }
      const out = await t.state.call("import_media", { source: { path: t.state.files.orange } });
      const orange = rows(t.state.id).find(
        (r) => r.filename === path.basename(t.state.files.orange),
      );
      if (!orange) throw new Error(`the orange still did not come in: ${brief(out.text, 200)}`);
      const base = await placeRow(t, orange, { trackIndex: 0 });
      // The icon on a track drawn above the orange (a higher z).
      const nt = await t.state.call("add_track", { kind: "video", z: 10 });
      const top = nt.payload?.track_id;
      if (!top) throw new Error(`add_track gave no track: ${brief(nt.text, 200)}`);
      const r = await t.app.d.eval(
        `window.__artdaddyTest.editor.getState().addClip(${JSON.stringify(icon.id)}, ${JSON.stringify(top)}, ${base.timeline_in}).then(() => 'ok', (e) => 'threw: ' + String(e))`,
      );
      t.check("the icon is placed over the orange still", r === "ok", r);
      // Fit contain puts the icon's square over 56% of the canvas; the plus is a quarter of it (14%). A black square would
      // leave 44% orange and paint 56% black.
      const seen = await stageAt(
        t,
        base.timeline_in + 5,
        (pic) =>
          share(pic, isOrange) > 0.7 && share(pic, isBlack) > 0.05 && share(pic, isBlack) < 0.25,
        "stage-black-icon-over-orange",
      );
      t.check(
        "on the stage the orange shows through the icon's clear parts, and the icon is black (not a black square)",
        seen.ok,
        seen.pic
          ? `orange ${share(seen.pic, isOrange).toFixed(3)} black ${share(seen.pic, isBlack).toFixed(3)}`
          : "no stage",
      );
    },
  },
  {
    name: "svgz",
    what: ".svgz: through the + button, over MCP and dropped on the library",
    async run(t) {
      const file = t.state.files.kinds["logo.svgz"].file;
      const count = rows(t.state.id).length;
      await dismiss(t.app.d);
      await t.app.d.eval(WATCH_NOTICE);
      await pick(t, plusButton(t), "Import media", file);
      const shown = await t.app.d
        .waitFor(
          `(window.__qaNotices ?? []).find((n) => n.text.includes('logo.svgz'))`,
          10_000,
          100,
        )
        .catch(() => null);
      await sleep(1500);
      const afterPlus = rows(t.state.id).slice(count);
      t.knownBug(
        BUG_UNKNOWN_AS_VIDEO,
        "+ button: refused in plain words naming it",
        !!shown && /not supported yet/.test(shown.text),
        shown?.text ??
          `no words; rows added: ${JSON.stringify(afterPlus.map((r) => [r.filename, r.kind]))}`,
      );
      t.knownBug(
        BUG_UNKNOWN_AS_VIDEO,
        "+ button: no row",
        afterPlus.length === 0,
        JSON.stringify(afterPlus.map((r) => [r.filename, r.kind])),
      );
      const beforeMcp = rows(t.state.id).length;
      const out = await t.state.call("import_media", { source: { path: file } });
      t.check(
        "MCP: refused in plain words naming it",
        out.payload?.ok === false &&
          /'logo\.svgz' can't be imported\. \.svgz files are not supported yet\./.test(
            String(out.payload?.error),
          ),
        brief(out.payload?.error ?? out.text, 300),
      );
      t.check("MCP: no row", rows(t.state.id).length === beforeMcp);
      await dismiss(t.app.d);
      await t.app.d.eval(WATCH_NOTICE);
      const beforeDrop = rows(t.state.id).length;
      const drop = await shellDrop(t.app, [file], "library");
      t.note(`drag helper: ${drop.out}`);
      await sleep(3000);
      const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
      t.knownBug(
        BUG_144,
        "dropped: refused in plain words",
        seen.some((s) => s.includes("logo.svgz")),
        JSON.stringify(seen),
      );
      t.check("dropped: no row", rows(t.state.id).length === beforeDrop);
      t.check("the app is still answering", (await t.app.d.eval("1 + 1")) === 2);
    },
  },
  {
    name: "hostile",
    what: "Hostile SVGs over MCP and through the + button: refused in plain words or drawn safely; no freeze; nothing half-enters; no request leaves the PC",
    async run(t) {
      const hostile = t.state.files.hostile;
      const netFrom = t.state.net.length;
      const hitsFrom = listener.hits.length;
      for (const [name, spec] of Object.entries(hostile)) {
        const countBefore = rows(t.state.id).length;
        const filesBefore = projectFiles(t.state.id);
        await t.app.d.eval(BEAT);
        const out = await t.state.call("import_media", { source: { path: spec.file } });
        const gap = await beatGap(t.app.d);
        t.time(`mcp: import_media of a hostile SVG answered (${name})`, out.ms);
        t.check(
          `${name} (${spec.what}): the app answered in ${Math.round(out.ms)} ms, its page never still for more than 3 s (longest ${gap} ms)`,
          gap >= 0 && gap < 3000 && out.ms < 10_000,
          `${gap} ms`,
        );
        const p = out.payload ?? {};
        if (spec.refused) {
          t.check(
            `${name}: refused over MCP in plain words`,
            p.ok === false && spec.refused.test(String(p.error)),
            brief(p.error ?? out.text, 300),
          );
          t.check(
            `${name}: no row`,
            rows(t.state.id).length === countBefore,
            JSON.stringify(
              rows(t.state.id)
                .slice(countBefore)
                .map((r) => r.filename),
            ),
          );
          const lib = (list) =>
            list.filter((f) => /^library[\\/]|^internals[\\/]cache[\\/]proxies[\\/]/.test(f));
          const added = lib(projectFiles(t.state.id)).filter((f) => !lib(filesBefore).includes(f));
          t.check(
            `${name}: nothing left in the project's library/ or its pictures cache`,
            added.length === 0,
            JSON.stringify(added),
          );
          // The person's door: the + button, its notice.
          await dismiss(t.app.d);
          await t.app.d.eval(WATCH_NOTICE);
          await t.app.d.eval(BEAT);
          const pressed = await pick(t, plusButton(t), "Import media", spec.file);
          const shown = await t.app.d
            .waitFor(
              `(window.__qaNotices ?? []).find((n) => n.text.includes(${JSON.stringify(name)}))`,
              20_000,
              100,
            )
            .catch(() => null);
          const gap2 = await beatGap(t.app.d);
          t.check(
            `${name}: + button: refused in plain words`,
            !!shown &&
              shown.text.startsWith(
                `Couldn't import ${name}: '${name}' can't be used as a picture: `,
              ) &&
              spec.refused.test(shown.text),
            shown?.text,
          );
          if (shown)
            t.time(
              "import: a refused SVG's message after the Open dialog (dev build)",
              shown.at - pressed,
            );
          t.check(
            `${name}: + button: the page never still for more than 3 s`,
            gap2 >= 0 && gap2 < 3000,
            `${gap2} ms`,
          );
          t.check(`${name}: + button: no row`, rows(t.state.id).length === countBefore);
        } else {
          t.check(
            `${name}: drawn (it is safe once what runs or fetches is taken out)`,
            p.ok === true && p.kind === "image",
            brief(out.text, 300),
          );
          const row = rows(t.state.id).find((r) => r.filename === name);
          if (row) {
            const png = path.join(
              projectDir(t.state.id),
              await appRel(t.app.d, "imageProxyRel", row.path),
            );
            if (t.check(`${name}: drawn PNG present`, existsSync(png)))
              for (const c of judgeDrawn(rgbaOf(png, TOOLS), spec.drawn))
                t.check(`${name}: ${c.label}`, c.ok, c.detail);
          }
        }
      }
      await sleep(1500);
      const hits = listener.hits.slice(hitsFrom);
      report.listener = { port: listener.port, hits: hits.map((h) => h.line) };
      t.check(
        `the listener the files link to (port ${listener.port}) got no request`,
        hits.length === 0,
        JSON.stringify(hits.map((h) => h.line)),
      );
      const away = leftThePc(t.state, netFrom);
      t.check(
        "the page asked nothing of anything but this PC's app, page and stand-in",
        away.length === 0,
        JSON.stringify(away.slice(0, 10)),
      );
      t.check(
        "the page asked nothing of the listener's port either",
        toListener(t.state, netFrom).length === 0,
        JSON.stringify(toListener(t.state, netFrom)),
      );
      const g = await t.app.d.eval("typeof window.ranSvgScript");
      t.check("no script of theirs ran in the app's page", g === "undefined", g);
      rmSync(hostile["big-17mb.svg"].file, { force: true });
    },
  },
  {
    name: "heavy",
    what: "Realistic heavy SVGs (scenario 5): draw time, and whether the app stays responsive",
    async run(t) {
      if (!HEAVY_DIR || !existsSync(HEAVY_DIR))
        throw new NotRun("ARTDADDY_QA_SVG_HEAVY_DIR names no folder");
      const results = [];
      for (const name of readdirSync(HEAVY_DIR)
        .filter((n) => n.endsWith(".svg"))
        .sort()) {
        const file = path.join(HEAVY_DIR, name);
        await t.app.d.eval(BEAT);
        const out = await t.state.call("import_media", { source: { path: file } });
        const gap = await beatGap(t.app.d);
        const row = rows(t.state.id).find((r) => r.filename === name);
        let drawn = null;
        if (row) {
          const png = path.join(
            projectDir(t.state.id),
            await appRel(t.app.d, "imageProxyRel", row.path),
          );
          if (existsSync(png)) {
            const m = rgbaOf(png, TOOLS);
            drawn = `${m.width}x${m.height}`;
          }
        }
        results.push({
          name,
          bytes: statSync(file).size,
          replyMs: Math.round(out.ms),
          longestStillMs: gap,
          ok: out.payload?.ok === true,
          drawn,
          error: out.payload?.error,
        });
        t.time(`mcp: import_media of a heavy SVG answered (${name})`, out.ms);
        t.note(
          `${name}: ${statSync(file).size} bytes, answered in ${Math.round(out.ms)} ms, page still for at most ${gap} ms, ${out.payload?.ok ? `drawn ${drawn}` : `refused: ${out.payload?.error}`}`,
        );
        t.check(`${name}: the app still answers afterwards`, (await t.app.d.eval("1 + 1")) === 2);
      }
      report.heavy = results;
    },
  },
  {
    name: "tools",
    what: "Local tools over MCP on the SVG's media_ref: inspect_media, inspect_color, crop_image, run_ffmpeg",
    async run(t) {
      const ref = t.state.logo?.row?.id;
      if (!ref) throw new NotRun("door-mcp did not bring the logo in");
      const im = await t.state.call("inspect_media", { media_ref: ref });
      t.time("mcp: inspect_media of an SVG answered (dev build)", im.ms);
      const imText = String(im.text);
      t.check(
        "inspect_media: answers, with the drawn picture's size (1024 x 512)",
        !im.isError && /1024/.test(imText) && /512/.test(imText),
        brief(imText, 400),
      );
      t.check("inspect_media: the reply carries no path", !/[A-Za-z]:[\\/]/.test(imText), "");
      const ic = await t.state.call("inspect_color", { media_ref: ref });
      t.check(
        "inspect_color: answers with measurements",
        !ic.isError && ic.payload?.ok !== false && /\d/.test(String(ic.text)),
        brief(ic.text, 400),
      );
      const crop = await t.state.call("crop_image", {
        media_ref: ref,
        bbox: { x: 156, y: 156, w: 200, h: 200 },
      });
      const cp = crop.payload ?? {};
      t.check(
        "crop_image: a new picture in the library",
        cp.ok !== false && /^media_[0-9a-f]{12}$/.test(String(cp.media_ref)),
        brief(crop.text, 300),
      );
      const cropRow = rows(t.state.id).find((r) => r.id === cp.media_ref);
      if (cropRow) {
        const f = path.join(projectDir(t.state.id), cropRow.path);
        const pic = rgbaOf(f, TOOLS);
        t.check(
          "crop_image: 200 x 200, cut from the red circle of the drawn picture",
          pic.width === 200 && pic.height === 200 && share(pic, isRed) > 0.9,
          `${pic.width}x${pic.height} red ${share(pic, isRed).toFixed(3)}`,
        );
      }
      const ff = await t.state.call("run_ffmpeg", {
        inputs: [ref],
        output_name: "logo_small.png",
        args: ["-i", "{in0}", "-vf", "scale=256:-1", "{out}"],
      });
      const fp = ff.payload ?? {};
      t.check(
        "run_ffmpeg: ffmpeg read the picture and wrote one",
        fp.ok !== false && /^media_[0-9a-f]{12}$/.test(String(fp.media_ref)),
        brief(ff.text, 400),
      );
      const ffRow = rows(t.state.id).find((r) => r.id === fp.media_ref);
      if (ffRow) {
        const pic = rgbaOf(path.join(projectDir(t.state.id), ffRow.path), TOOLS);
        t.check(
          "run_ffmpeg: 256 x 128 with the logo's colours and its clear parts",
          pic.width === 256 &&
            pic.height === 128 &&
            share(pic, isRed) > 0.05 &&
            share(pic, isBlue) > 0.05 &&
            pic.at(2, 2)[3] === 0,
          `${pic.width}x${pic.height} ${pic.pixFmt} corner ${pic.at(2, 2).join(",")}`,
        );
      }
    },
  },
  {
    name: "others",
    what: "Other imports, unchanged: a PNG, a JPEG and a video over MCP; a .lottie and a .txt through the + button",
    async run(t) {
      const dir = t.state.files.others;
      for (const [name, kind] of [
        ["orange.png", "image"],
        ["photo.jpg", "image"],
        ["clip.mp4", "video"],
      ]) {
        const out = await t.state.call("import_media", { source: { path: path.join(dir, name) } });
        t.check(
          `${name}: comes in as ${kind}`,
          out.payload?.ok === true && out.payload?.kind === kind,
          brief(out.text, 200),
        );
        const row = rows(t.state.id).find((r) => r.filename === name);
        if (!row) continue;
        const posterRel = await appRel(t.app.d, "posterRel", row.path);
        t.check(`${name}: its poster is a JPEG, as before`, /\.jpg$/.test(posterRel), posterRel);
        if (kind === "image") {
          const stand = await appRel(t.app.d, "imageProxyRel", row.path);
          await sleep(1500);
          t.check(
            `${name}: no PNG is drawn for it (only SVG, HEIC and TIFF get one)`,
            !existsSync(path.join(projectDir(t.state.id), stand)),
            stand,
          );
        }
      }
      for (const [name, words] of [
        ["spin.lottie", WORDS.lottie],
        ["notes.txt", WORDS.txt],
      ]) {
        await dismiss(t.app.d);
        await t.app.d.eval(WATCH_NOTICE);
        await pick(t, plusButton(t), "Import media", path.join(dir, name));
        const shown = await t.app.d
          .waitFor(
            `(window.__qaNotices ?? []).find((n) => n.text.includes(${JSON.stringify(name)}))`,
            20_000,
            100,
          )
          .catch(() => null);
        t.check(`${name}: refused in staging's words, exactly`, shown?.text === words, shown?.text);
      }
      t.note(
        "HEIC: no HEIC fixture is tracked in the repository (git ls-files), so it is not run here",
      );
    },
  },
  {
    name: "undo",
    what: "Undo a placement and remove from the library (then undo), an SVG beside a PNG",
    async run(t) {
      const svg = rows(t.state.id).find((r) => r.filename === "logo-mcp.svg");
      const png = rows(t.state.id).find((r) => r.filename === "orange.png");
      if (!svg || !png) throw new NotRun("door-mcp or others did not bring the files in");
      for (const row of [svg, png]) {
        const before = JSON.stringify(savedTimeline(t.state.id)?.tracks);
        const clip = await placeRow(t, row);
        t.check(`${row.filename}: placed`, !!clip);
        await t.app.d.eval("document.activeElement?.blur?.(); true");
        await t.app.d.key("Ctrl+z");
        const back = await eventually(
          () => JSON.stringify(savedTimeline(t.state.id)?.tracks) === before,
          10_000,
          150,
        );
        t.check(
          `${row.filename}: one Ctrl+Z takes the placement back, the saved timeline as it was`,
          back,
        );
      }
      for (const row of [svg, png]) {
        const clip = await placeRow(t, row);
        const out = await t.state.raw("library_op", { action: "delete", id: row.id });
        t.check(
          `${row.filename}: library_op delete answers ok`,
          out.payload?.ok !== false && !out.isError,
          brief(out.text, 300),
        );
        const gone = await eventually(
          () =>
            !rows(t.state.id).some((r) => r.id === row.id) &&
            !allClips(t.state.id).some((c) => c.id === clip?.id),
          10_000,
          150,
        );
        t.check(`${row.filename}: its row and its clips go`, gone);
        await t.app.d.eval("document.activeElement?.blur?.(); true");
        await t.app.d.key("Ctrl+z");
        const back = await eventually(
          () =>
            rows(t.state.id).some((r) => r.id === row.id) &&
            allClips(t.state.id).some((c) => c.id === clip?.id),
          10_000,
          150,
        );
        t.check(`${row.filename}: one Ctrl+Z brings the row and its clip back`, back);
        // The stage after the undo: the SVG's red and blue, the PNG's orange (the same rule for both).
        const shows =
          row === svg
            ? (pic) => share(pic, isRed) > 0.05 && share(pic, isBlue) > 0.05
            : (pic) => share(pic, isOrange) > 0.05;
        const pngFile =
          row === svg
            ? path.join(projectDir(t.state.id), await appRel(t.app.d, "imageProxyRel", row.path))
            : null;
        const seen = await stageAt(
          t,
          clip.timeline_in + 5,
          shows,
          `stage-after-undo-delete-${row === svg ? "svg" : "png"}`,
        );
        t.check(
          `${row.filename}: after the undo the stage shows it again${pngFile ? ` (its PNG ${existsSync(pngFile) ? "is there" : "is missing"})` : ""}`,
          seen.ok,
          seen.frozen ? "the stage was not redrawing" : "",
        );
      }
    },
  },
  // ---- the export project ----
  {
    name: "export",
    what: "Exports at 1080p through the Export dialog: a corner logo over video, and a full-frame SVG zooming, each through Automatic and Standard, against a PNG twin and an ffmpeg composite",
    exportProject: true,
    async run(t) {
      const f = t.state.files;
      const imp = async (file) => {
        const out = await t.state.call("import_media", { source: { path: file } });
        if (out.payload?.ok !== true)
          throw new Error(`import ${path.basename(file)}: ${brief(out.text, 200)}`);
        return out.payload.media_ref;
      };
      const videoRef = await imp(f.video);
      const logoRef = await imp(f.kinds["logo.svg"].file);
      const sceneRef = await imp(f.kinds["scene16x9.svg"].file);
      // The PNG twins: the very pictures the app drew, copied out and imported as PNG files.
      const twinDir = path.join(filesDir, "twins");
      mkdirSync(twinDir, { recursive: true });
      const drawnOf = async (ref) => {
        const row = rows(t.state.id).find((r) => r.id === ref);
        return path.join(projectDir(t.state.id), await appRel(t.app.d, "imageProxyRel", row.path));
      };
      const logoPng = path.join(twinDir, "logo-drawn.png");
      copyFileSync(await drawnOf(logoRef), logoPng);
      const scenePng = path.join(twinDir, "scene-drawn.png");
      copyFileSync(await drawnOf(sceneRef), scenePng);
      const logoTwin = await imp(logoPng);
      const sceneTwin = await imp(scenePng);
      t.state.exportRefs = { videoRef, logoRef, sceneRef, logoTwin, sceneTwin, logoPng, scenePng };

      // Timeline: the video 0-90 on V1, the logo 0-90 on V2 at a quarter size near the top left; then the scene 90-180
      // on V1, zooming 1.0 -> 1.3.
      const add = await t.state.call("add_clips", {
        entries: [
          { media_ref: videoRef, timeline_in: 0, duration: 90, with_audio: false },
          { media_ref: sceneRef, timeline_in: 90, duration: 90 },
        ],
      });
      t.check(
        "the video and the scene are placed",
        add.payload?.ok !== false && !add.isError,
        brief(add.text, 300),
      );
      // The logo on a track drawn above the video (a higher z).
      const nt = await t.state.call("add_track", { kind: "video", z: 10 });
      const logoTrack = { id: nt.payload?.track_id };
      if (!logoTrack.id) throw new Error(`add_track gave no track: ${brief(nt.text, 200)}`);
      const addLogo = await t.state.call("add_clips", {
        entries: [{ media_ref: logoRef, timeline_in: 0, duration: 90, track_id: logoTrack.id }],
      });
      t.check(
        "the logo is placed above the video",
        addLogo.payload?.ok !== false && !addLogo.isError,
        brief(addLogo.text, 300),
      );
      // The saved timeline is written a moment after the edit: wait for it to hold both.
      const clips =
        (await eventually(
          () => {
            const cs = allClips(t.state.id);
            return cs.some((c) => c.media_ref === logoRef) &&
              cs.some((c) => c.media_ref === sceneRef)
              ? cs
              : null;
          },
          20_000,
          200,
        )) ?? allClips(t.state.id);
      const logoClip = clips.find((c) => c.media_ref === logoRef);
      const sceneClip = clips.find((c) => c.media_ref === sceneRef);
      if (!logoClip || !sceneClip)
        throw new Error(
          `clips not found: ${JSON.stringify(clips.map((c) => [c.media_ref, c.timeline_in]))}`,
        );
      const LOGO = { x: 0.2, y: 0.22, scale: 0.25 };
      await t.state.call("set_clip_properties", {
        clip_ids: [logoClip.id],
        transform: { position: { x: LOGO.x, y: LOGO.y }, scale: LOGO.scale },
      });
      await t.state.call("set_keyframes", {
        clip_id: sceneClip.id,
        property: "scale",
        keyframes: [
          { t: 0, v: 1 },
          { t: 89, v: 1.3 },
        ],
      });
      await sleep(800);
      const cv = await t.app.d.eval(
        "window.__artdaddyTest.editor.getState().timeline?.canvas ?? null",
      );
      t.check(
        "the canvas is 1920 x 1080 at 30 fps",
        cv?.width === 1920 && cv?.height === 1080 && Number(cv?.fps) === FPS,
        JSON.stringify(cv),
      );

      const exportOnce = async (label, engine) => {
        await t.app.d.eval(
          `window.__artdaddyTest.exportJob.getState().setEngine(${JSON.stringify(engine)}); true`,
        );
        const file = path.join(exportsDir, `${label}.mp4`);
        await openExportDialog(t.app.d);
        const res = await t.app.d.eval(
          `(() => { const s = document.querySelector('[aria-label="export video"] select[aria-label="resolution"]'); return s ? [...s.options].map((o) => o.value) : null; })()`,
        );
        if (res?.includes("1080p"))
          await t.app.d.select(
            '[aria-label="export video"] select[aria-label="resolution"]',
            "1080p",
          );
        await pressInDialog(t.app.d, "Export");
        const answer = saveAs(t.app.pid, file);
        if (!answer.ok)
          throw new Error(`Save As (${label}): ${answer.reason ?? JSON.stringify(answer)}`);
        const t0 = performance.now();
        const end = await waitForEnd(t.app.d, { ms: 600_000 });
        const ms = performance.now() - t0;
        await t.app.d.key("Escape");
        await sleep(400);
        t.check(
          `${label}: the export finished (${end.status})`,
          end.status === "Done" && existsSync(file),
          end.error ?? end.status,
        );
        t.time(
          `export: 6 s at 1080p with an SVG layer, Save to Done (${engine}${label.includes("png") ? ", PNG twin" : ""})`,
          ms,
        );
        return { file, ms };
      };
      const results = {};
      for (const engine of ["auto", "file-sequence-v1"]) {
        const tag = engine === "auto" ? "automatic" : "standard";
        results[`svg-${tag}`] = await exportOnce(`svg-${tag}`, engine);
      }
      // The twins in the SVGs' place: the same timeline, a PNG of the same pixels.
      await t.state.call("set_clip_properties", { clip_ids: [logoClip.id], media_ref: logoTwin });
      await t.state.call("set_clip_properties", { clip_ids: [sceneClip.id], media_ref: sceneTwin });
      await sleep(800);
      for (const engine of ["auto", "file-sequence-v1"]) {
        const tag = engine === "auto" ? "automatic" : "standard";
        results[`png-${tag}`] = await exportOnce(`png-${tag}`, engine);
      }
      await t.state.call("set_clip_properties", { clip_ids: [logoClip.id], media_ref: logoRef });
      await t.state.call("set_clip_properties", { clip_ids: [sceneClip.id], media_ref: sceneRef });
      await t.app.d.eval(`window.__artdaddyTest.exportJob.getState().setEngine("auto"); true`);
      report.exports = Object.fromEntries(
        Object.entries(results).map(([k, v]) => [
          k,
          { ms: Math.round(v.ms), file: v.file, ...(existsSync(v.file) ? probe(v.file) : {}) },
        ]),
      );

      // Judge the files.
      const frameRgb = (file, n, vf = null) => {
        const r = spawnSync(
          TOOLS.ffmpeg,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            file,
            "-vf",
            `select=eq(n\\,${n})${vf ? `,${vf}` : ""}`,
            "-fps_mode",
            "passthrough",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
          ],
          { maxBuffer: 1920 * 1080 * 3 + 1024, windowsHide: true },
        );
        return r.stdout;
      };
      const mae = (a, b, box = null) => {
        let s = 0;
        let n = 0;
        const x0 = box?.x0 ?? 0,
          y0 = box?.y0 ?? 0,
          x1 = box?.x1 ?? 1920,
          y1 = box?.y1 ?? 1080;
        for (let y = y0; y < y1; y += 2)
          for (let x = x0; x < x1; x += 2) {
            const i = (y * 1920 + x) * 3;
            s +=
              Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
            n += 3;
          }
        return n ? s / n : 0;
      };
      // Where the logo must sit: fit contain into the canvas (1920 x 960 for a 2:1 picture), times the scale, centred on
      // the position. Worked out here from the clip model's rule, not asked of the app.
      const boxW = Math.round(1920 * LOGO.scale);
      const boxH = Math.round(960 * LOGO.scale);
      const bx = Math.round(LOGO.x * 1920 - boxW / 2);
      const by = Math.round(LOGO.y * 1080 - boxH / 2);
      const logoBox = { x0: bx, y0: by, x1: bx + boxW, y1: by + boxH };
      // The ffmpeg composite of the drawn PNG over the same video frame, by hand.
      const composite = path.join(exportsDir, "composite-frame45.png");
      spawnSync(
        TOOLS.ffmpeg,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          f.video,
          "-i",
          logoPng,
          "-filter_complex",
          `[0:v]select=eq(n\\,45)[v];[1:v]scale=${boxW}:${boxH}[l];[v][l]overlay=${bx}:${by}`,
          "-fps_mode",
          "passthrough",
          "-frames:v",
          "1",
          composite,
        ],
        { windowsHide: true },
      );
      const ref45 = frameRgb(composite, 0);
      const plain45 = frameRgb(f.video, 45);
      for (const tag of ["automatic", "standard"]) {
        const svgFile = results[`svg-${tag}`].file;
        const pngFile = results[`png-${tag}`].file;
        if (!existsSync(svgFile) || !existsSync(pngFile)) continue;
        const pr = probe(svgFile);
        t.check(
          `${tag}: 1920 x 1080, at least the 6 s of the timeline`,
          pr.video?.width === 1920 && pr.video?.height === 1080 && pr.duration >= 5.9,
          JSON.stringify(pr.video),
        );
        const s45 = frameRgb(svgFile, 45);
        const p45 = frameRgb(pngFile, 45);
        const inBox = mae(s45, ref45, logoBox);
        t.check(
          `${tag}: frame 45: the logo where and as big as the clip says, as the drawn PNG composited by ffmpeg (mean difference ${inBox.toFixed(2)} in its box)`,
          inBox < 8,
          inBox.toFixed(2),
        );
        // In the logo's box, where the picture is clear the video shows: the box's clear corner equals the plain video.
        const corner = {
          x0: bx + 2,
          y0: by + 2,
          x1: bx + Math.round(boxW * 0.04),
          y1: by + Math.round(boxH * 0.06),
        };
        t.check(
          `${tag}: frame 45: the clear parts of the logo show the video under it`,
          mae(s45, plain45, corner) < 8,
          mae(s45, plain45, corner).toFixed(2),
        );
        const core = { cx: bx + boxW / 4, cy: by + boxH / 2, half: 40 };
        const redShare = coreRed(s45, core);
        t.check(
          `${tag}: frame 45: the logo's red circle where the clip puts it`,
          redShare > 0.8,
          redShare.toFixed(3),
        );
        t.check(
          `${tag}: frame 45: the same as the PNG twin's export`,
          mae(s45, p45) < 1.5,
          mae(s45, p45).toFixed(3),
        );
        // The zoom: the scene's first and last frames differ, each as the twin's.
        const z0 = frameRgb(svgFile, 92);
        const z1 = frameRgb(svgFile, 178);
        const box = { x0: 300, y0: 200, x1: 1500, y1: 880 };
        t.check(
          `${tag}: the scene zooms (frame 92 and frame 178 differ)`,
          mae(z0, z1, box) > 6,
          mae(z0, z1, box).toFixed(2),
        );
        t.check(
          `${tag}: the zooming scene matches the PNG twin's export`,
          mae(z1, frameRgb(pngFile, 178), box) < 1.5 && mae(z0, frameRgb(pngFile, 92), box) < 1.5,
          `${mae(z1, frameRgb(pngFile, 178), box).toFixed(3)} / ${mae(z0, frameRgb(pngFile, 92), box).toFixed(3)}`,
        );
        // The last key (1.3, at clip frame 89 = timeline 179): the drawn PNG scaled 1.3 about the centre, by hand.
        const zref = path.join(exportsDir, "zoom-1.3.png");
        spawnSync(
          TOOLS.ffmpeg,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            scenePng,
            "-vf",
            "scale=2496:1404,crop=1920:1080",
            "-frames:v",
            "1",
            zref,
          ],
          { windowsHide: true },
        );
        const zr = frameRgb(zref, 0);
        const z179 = frameRgb(svgFile, 179);
        t.check(
          `${tag}: the scene's last frame is the drawn PNG at 1.3 about the centre, by ffmpeg's hand (mean difference)`,
          mae(z179, zr, box) < 10,
          mae(z179, zr, box).toFixed(2),
        );
        t.note(
          `${tag}: export ${Math.round(results[`svg-${tag}`].ms)} ms with the SVGs, ${Math.round(results[`png-${tag}`].ms)} ms with the PNG twins`,
        );
      }
      t.state.exportLayout = {
        logoClip,
        logoBox,
        results,
        core: { cx: bx + boxW / 4, cy: by + boxH / 2, half: 40 },
      };
    },
  },
  {
    name: "missing",
    what: "The drawn PNG deleted from the project: on reopen the preview, inspect_media and an export each still work, and the PNG comes back",
    exportProject: true,
    async run(t) {
      const refs = t.state.exportRefs;
      if (!refs) throw new NotRun("the export scenario did not run");
      const row = rows(t.state.id).find((r) => r.id === refs.logoRef);
      const pngFile = path.join(
        projectDir(t.state.id),
        await appRel(t.app.d, "imageProxyRel", row.path),
      );
      const posterFile = path.join(
        projectDir(t.state.id),
        await appRel(t.app.d, "posterRel", row.path),
      );
      const drawnHash = existsSync(pngFile) ? sha(pngFile) : null;
      // 1. Closed, the PNG and the poster deleted, reopened: the preview.
      await openMenu(t.app.d, "File", "Close Project");
      await t.app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
      rmSync(pngFile, { force: true });
      rmSync(posterFile, { force: true });
      t.check(
        "the PNG and the poster are gone from the project",
        !existsSync(pngFile) && !existsSync(posterFile),
      );
      const t0 = performance.now();
      await t.app.d.clickText(EXPORT_PROJECT, { sel: "li > button", exact: false, ms: 15_000 });
      await t.app.d.waitFor(
        `location.pathname === ${JSON.stringify(`/p/${t.state.id}`)} || decodeURIComponent(location.pathname) === ${JSON.stringify(`/p/${t.state.id}`)}`,
        60_000,
      );
      await t.app.d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
      const core = t.state.exportLayout?.core ?? { cx: 264, cy: 238, half: 40 };
      const seen = await stageAt(
        t,
        45,
        (pic) => coreRed({ pic }, core) > 0.6,
        "stage-missing-reopened",
        30_000,
      );
      t.check(
        "reopened: the preview shows the logo (its red circle where the clip puts it)",
        seen.ok,
        seen.pic
          ? `red ${coreRed({ pic: seen.pic }, core).toFixed(3)} of the circle's core`
          : "no stage",
      );
      t.time(
        "preview: an SVG whose PNG was deleted shows after the project reopens (dev build)",
        performance.now() - t0,
      );
      t.check(
        "reopened: the PNG came back",
        await eventually(() => existsSync(pngFile), 20_000, 200),
      );
      t.check(
        "reopened: the poster came back",
        await eventually(() => existsSync(posterFile), 30_000, 200),
      );
      if (drawnHash && existsSync(pngFile))
        t.note(
          `the PNG drawn again is ${sha(pngFile) === drawnHash ? "byte for byte the one drawn at import" : "a different file from the one drawn at import"}`,
        );
      // 2. Deleted while open: inspect_media.
      rmSync(pngFile, { force: true });
      const im = await t.state.call("inspect_media", { media_ref: refs.logoRef });
      t.check(
        "deleted while open: inspect_media still answers with the picture's size",
        !im.isError && /1024/.test(String(im.text)) && /512/.test(String(im.text)),
        brief(im.text, 300),
      );
      t.check("deleted while open: inspect_media brought the PNG back", existsSync(pngFile));
      // 3. Deleted while open: an export keeps the layer.
      rmSync(pngFile, { force: true });
      await t.app.d.eval(`window.__artdaddyTest.exportJob.getState().setEngine("auto"); true`);
      const file = path.join(exportsDir, "missing-automatic.mp4");
      await openExportDialog(t.app.d);
      await pressInDialog(t.app.d, "Export");
      const answer = saveAs(t.app.pid, file);
      if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
      const end = await waitForEnd(t.app.d, { ms: 600_000 });
      await t.app.d.key("Escape");
      t.check(
        "deleted while open: the export finished",
        end.status === "Done" && existsSync(file),
        end.error ?? end.status,
      );
      if (existsSync(file) && t.state.exportLayout) {
        const { logoBox } = t.state.exportLayout;
        const raw = spawnSync(
          TOOLS.ffmpeg,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            file,
            "-vf",
            "select=eq(n\\,45)",
            "-fps_mode",
            "passthrough",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
          ],
          { maxBuffer: 1920 * 1080 * 3 + 1024, windowsHide: true },
        ).stdout;
        const before = spawnSync(
          TOOLS.ffmpeg,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            t.state.exportLayout.results["svg-automatic"].file,
            "-vf",
            "select=eq(n\\,45)",
            "-fps_mode",
            "passthrough",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
          ],
          { maxBuffer: 1920 * 1080 * 3 + 1024, windowsHide: true },
        ).stdout;
        let all = 0,
          diff = 0;
        for (let y = logoBox.y0; y < logoBox.y1; y += 2)
          for (let x = logoBox.x0; x < logoBox.x1; x += 2) {
            const i = (y * 1920 + x) * 3;
            all++;
            diff +=
              Math.abs(raw[i] - before[i]) +
              Math.abs(raw[i + 1] - before[i + 1]) +
              Math.abs(raw[i + 2] - before[i + 2]);
          }
        const red = coreRed(raw, t.state.exportLayout.core);
        t.check(
          "deleted while open: the export still has the logo (its red circle where the clip puts it), not a dropped layer",
          red > 0.8,
          red.toFixed(3),
        );
        t.check(
          "deleted while open: frame 45 is the same as the export made with the PNG in place",
          diff / (all * 3) < 1.5,
          (diff / (all * 3)).toFixed(3),
        );
      }
      t.check("deleted while open: the export brought the PNG back", existsSync(pngFile));
    },
  },
  {
    name: "relink",
    what: "Relink a library SVG gone offline to files whose name and content disagree (refused in words, the entry unchanged), then to the right file: it works again, and the folder sweep passes over a PNG named as the other SVG",
    exportProject: true,
    async run(t) {
      const dir = t.state.files.relink;
      const imp = async (file) => {
        const out = await t.state.call("import_media", { source: { path: file } });
        if (out.payload?.ok !== true)
          throw new Error(`import ${path.basename(file)}: ${brief(out.text, 200)}`);
        return rows(t.state.id).find((r) => r.id === out.payload.media_ref);
      };
      const logoRow = await imp(path.join(dir, "orig", "relink-logo.svg"));
      const markRow = await imp(path.join(dir, "orig", "relink-mark.svg"));
      const v1 = await t.app.d.eval(
        "(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).filter((tr) => (tr.kind ?? 'video') === 'video').sort((a, b) => (a.z ?? 0) - (b.z ?? 0))[0]?.id ?? null",
      );
      const at = Math.max(0, ...allClips(t.state.id).map((c) => Number(c.timeline_out) || 0)) + 15;
      await t.state.call("add_clips", {
        entries: [
          { media_ref: logoRow.id, timeline_in: at, duration: 30, ...(v1 ? { track_id: v1 } : {}) },
        ],
      });
      const logoShows = (pic) => share(pic, isRed) > 0.03 && share(pic, isBlue) > 0.03;
      const first = await stageAt(t, at + 10, logoShows, "stage-relink-linked");
      t.check("linked and placed, the preview shows it", first.ok);
      // Its folder goes away, as a person tidying their drive does.
      renameSync(path.join(dir, "orig"), path.join(dir, "orig-gone"));
      const tile = (name) => `[data-artdaddy-drop="library"] button[title=${JSON.stringify(name)}]`;
      await t.app.d
        .click('[data-artdaddy-drop="library"] button[title="Refresh files"]')
        .catch(() => {});
      const offline = await t.app.d
        .waitFor(
          `["relink-logo.svg", "relink-mark.svg"].every((n) => (document.querySelector(${JSON.stringify('[data-artdaddy-drop="library"] button[title="')} + n + '"]')?.innerText ?? '').includes('Media Offline'))`,
          20_000,
          200,
        )
        .catch(() => false);
      t.check("both show Media Offline in the library", !!offline);
      const catalog = path.join(projectDir(t.state.id), "internals", "library.json");
      const relinkTo = async (file) => {
        await rightClick(t.app.d, tile("relink-logo.svg"));
        await t.app.d.clickText("Relink…", { ms: 5000 });
        const answered = nativeDialog(t.app.pid, [
          "-Kind",
          "save",
          "-Title",
          "Locate*",
          "-Path",
          file,
          "-TimeoutMs",
          "60000",
        ]);
        await sleep(400);
        if (!answered.ok) {
          nativeDialog(t.app.pid, ["-Kind", "sweep", "-TimeoutMs", "5000"]);
          throw new NotRun(
            `the Locate dialog did not take the name typed into its box: ${JSON.stringify(answered)}`,
          );
        }
      };
      const toastSays = (words) =>
        t.app.d
          .waitFor(
            `[...document.querySelectorAll('button,div,span,p')].map((e) => (e.textContent ?? '').trim()).find((x) => x === ${JSON.stringify(words)}) ?? null`,
            20_000,
            100,
          )
          .catch(() => null);
      for (const [file, words] of [
        [
          path.join(dir, "bad", "fake.svg"),
          "'fake.svg' is named as an SVG picture, but what is in it is not one.",
        ],
        [
          path.join(dir, "bad", "picture.png"),
          "'picture.png' is an SVG picture, but its file name does not end in .svg, so it would not be read as one. Rename it to end in .svg, then relink it.",
        ],
      ]) {
        const before = readFileSync(catalog);
        await relinkTo(file);
        const shown = await toastSays(words);
        t.check(
          `relinked to ${path.basename(file)}: refused in words, exactly`,
          shown === words,
          shown,
        );
        await sleep(500);
        t.check(
          `relinked to ${path.basename(file)}: the library's catalog is unchanged, byte for byte`,
          readFileSync(catalog).equals(before),
        );
      }
      // The right file, in a new folder beside a PNG that calls itself the other SVG.
      await relinkTo(path.join(dir, "new", "relink-logo.svg"));
      const done = await toastSays("Relinked 1; 1 still offline.");
      t.check(
        "relinked to the right file: it says one relinked and one still offline",
        !!done,
        done,
      );
      const logoNow = rows(t.state.id).find((r) => r.id === logoRow.id);
      const markNow = rows(t.state.id).find((r) => r.id === markRow.id);
      t.check(
        "the entry points at the right file now",
        path.resolve(String(logoNow?.path)) ===
          path.resolve(path.join(dir, "new", "relink-logo.svg")),
        logoNow?.path,
      );
      t.check(
        "the folder sweep passed over relink-mark.svg in the new folder (a PNG named as an SVG): the other entry still points where it did",
        path.resolve(String(markNow?.path)) === path.resolve(String(markRow.path)),
        markNow?.path,
      );
      const again = await stageAt(t, at + 10, logoShows, "stage-relink-relinked", 30_000);
      t.check("the entry works again: the preview shows its picture", again.ok);
      const png = path.join(
        projectDir(t.state.id),
        await appRel(t.app.d, "imageProxyRel", logoNow?.path ?? ""),
      );
      t.check(
        "its PNG is drawn for the file it points at now",
        await eventually(() => existsSync(png), 20_000, 200),
        png,
      );
      (t.state.extraExport ??= []).push({
        label: "the relinked SVG",
        at,
        colours: ["red", "blue"],
      });
    },
  },
  {
    name: "named",
    what: "SVG told by its content, not its name: import_media with name 'Logo' on an .svg path, an extensionless SVG linked as 'mark.svg', SVG bytes named 'Logo', and files named .svg that are not SVG; each ends as a working picture in the preview and in an export, or a plain refusal",
    exportProject: true,
    async run(t) {
      const n = t.state.files.named;
      const cases = [
        {
          key: "logo-name",
          label: "an .svg file imported with name 'Logo'",
          args: { source: { path: n.logoNamed }, name: "Logo" },
          colours: ["red", "blue"],
        },
        {
          key: "mark-link",
          label: "an SVG with no extension, linked with name 'mark.svg'",
          args: { source: { path: n.mark }, name: "mark.svg" },
          colours: ["green"],
          mayRefuse: true,
          // Imported, it is copied in under .svg (a linked file whose own name lacks .svg would be read raw), and the
          // reply says so; the person's file stays where and as it was.
          copied: true,
          note: /copied into the project's library instead of being linked/,
          untouched: n.mark,
        },
        {
          key: "mark-noname",
          label: "an SVG with no extension and no name (only its content says what it is)",
          args: { source: { path: n.mark2 } },
          colours: ["green"],
          mayRefuse: true,
          copied: true,
          untouched: n.mark2,
        },
        {
          key: "logo-bytes",
          label: "SVG bytes with name 'Logo' (a copy)",
          args: { source: { bytes: n.logoBytes, mimeType: "image/svg+xml" }, name: "Logo" },
          colours: ["red", "blue"],
          copied: true,
        },
        {
          key: "png-as-svg",
          label: "a PNG named notsvg.svg",
          args: { source: { path: n.pngAsSvg } },
          colours: ["purple"],
          mayRefuse: true,
        },
        {
          key: "text-as-svg",
          label: "plain text named readme.svg",
          args: { source: { path: n.textAsSvg } },
          colours: [],
          mustRefuse: true,
        },
        {
          key: "dot-svg",
          label: "a PNG named just .svg",
          args: { source: { path: n.dotSvg } },
          colours: ["purple"],
          mayRefuse: true,
        },
        {
          key: "icon16",
          label: "a 16x16 icon, full height at 1080p",
          args: { source: { path: t.state.files.kinds["icon16.svg"].file } },
          colours: ["green"],
          // Its green square spans x 690-1230 of the 1080p frame (the 1080 x 1080 box centred, the square its middle
          // half): drawn as a vector its edge stays sharp; a 16-pixel bitmap blown up would ramp over some 60 pixels.
          edgeAt: { x: 690, y: 540 },
        },
      ];
      const v1 = await t.app.d.eval(
        "(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).filter((tr) => (tr.kind ?? 'video') === 'video').sort((a, b) => (a.z ?? 0) - (b.z ?? 0))[0]?.id ?? null",
      );
      let at = Math.max(0, ...allClips(t.state.id).map((c) => Number(c.timeline_out) || 0)) + 15;
      const placed = [];
      for (const c of cases) {
        const before = rows(t.state.id).length;
        const hashBefore = c.untouched ? sha(c.untouched) : null;
        const out = await t.state.call("import_media", c.args);
        const p = out.payload ?? {};
        if (c.untouched)
          t.check(
            `${c.label}: the person's file is left where and as it was`,
            existsSync(c.untouched) && sha(c.untouched) === hashBefore,
          );
        if (p.ok !== true) {
          t.note(`${c.label}: the reply's words: ${brief(p.error ?? out.text, 300)}`);
          t.check(
            `${c.label}: ${c.mayRefuse || c.mustRefuse ? "refused in plain words" : "imported (it is an SVG picture)"}`,
            (c.mayRefuse || c.mustRefuse) && plainWords(p.error),
            brief(p.error ?? out.text, 300),
          );
          t.check(
            `${c.label}: refused, so no row`,
            rows(t.state.id).length === before,
            JSON.stringify(rows(t.state.id).slice(before)),
          );
          continue;
        }
        if (c.mustRefuse) {
          t.check(`${c.label}: refused (it is no picture)`, false, brief(out.text, 300));
          continue;
        }
        const row = rows(t.state.id).find((r) => r.id === p.media_ref);
        t.check(`${c.label}: a picture row`, row?.kind === "image", JSON.stringify(row));
        if (!row) continue;
        if (c.copied)
          t.check(
            `${c.label}: kept in the project's library under .svg (a copy, not a link)`,
            /^library\/media_[0-9a-f]{12}\.svg$/i.test(String(row.path)) &&
              !row.external &&
              p.external !== true,
            `${row.path} external ${row.external} reply.external ${p.external}`,
          );
        if (c.note)
          t.check(
            `${c.label}: the reply says it was copied in`,
            c.note.test(String(p.note ?? "")),
            p.note,
          );
        t.check(
          `${c.label}: the reply carries no path`,
          !/[A-Za-z]:[\\/]/.test(String(out.text)),
          brief(out.text, 300),
        );
        const add = await t.state.call("add_clips", {
          entries: [
            { media_ref: row.id, timeline_in: at, duration: 30, ...(v1 ? { track_id: v1 } : {}) },
          ],
        });
        if (
          !t.check(
            `${c.label}: placed on the timeline`,
            add.payload?.ok !== false && !add.isError,
            brief(add.text, 300),
          )
        )
          continue;
        const seen = await stageAt(
          t,
          at + 10,
          (pic) => c.colours.every((k) => share(pic, COLOUR[k]) > 0.03),
          `stage-named-${c.key}`,
        );
        t.check(
          `${c.label}: the preview shows its picture (${c.colours.join(" and ")})`,
          seen.ok,
          seen.pic
            ? c.colours.map((k) => `${k} ${share(seen.pic, COLOUR[k]).toFixed(3)}`).join(" ")
            : "no stage",
        );
        placed.push({ ...c, at });
        at += 45;
      }
      if (!placed.length && !t.state.extraExport?.length) return;
      // One export of the whole timeline: each case's picture at its own time.
      await t.app.d.eval(`window.__artdaddyTest.exportJob.getState().setEngine("auto"); true`);
      const file = path.join(exportsDir, "named-automatic.mp4");
      await openExportDialog(t.app.d);
      await pressInDialog(t.app.d, "Export");
      const answer = saveAs(t.app.pid, file);
      if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
      const end = await waitForEnd(t.app.d, { ms: 600_000 });
      await t.app.d.key("Escape");
      if (
        !t.check(
          "the export finished",
          end.status === "Done" && existsSync(file),
          end.error ?? end.status,
        )
      )
        return;
      for (const c of [...placed, ...(t.state.extraExport ?? [])]) {
        const raw = spawnSync(
          TOOLS.ffmpeg,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            file,
            "-vf",
            `select=eq(n\\,${c.at + 15})`,
            "-fps_mode",
            "passthrough",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-",
          ],
          { maxBuffer: 1920 * 1080 * 4 + 1024, windowsHide: true },
        ).stdout;
        const pic = { width: 1920, height: 1080, data: raw };
        const got = c.colours.map((k) => [k, share(pic, COLOUR[k])]);
        t.check(
          `${c.label}: the export shows its picture at frame ${c.at + 15} (${c.colours.join(" and ")})`,
          raw.length >= 1920 * 1080 * 4 && got.every(([, v]) => v > 0.03),
          got.map(([k, v]) => `${k} ${v.toFixed(3)}`).join(" "),
        );
        if (c.edgeAt && raw.length >= 1920 * 1080 * 4) {
          // Luma along the row, 40 pixels either side of the edge: how many pixels sit between the two levels.
          const lum = (x) => {
            const i = (c.edgeAt.y * 1920 + x) * 4;
            return 0.299 * raw[i] + 0.587 * raw[i + 1] + 0.114 * raw[i + 2];
          };
          const lo = lum(c.edgeAt.x - 40);
          const hi = lum(c.edgeAt.x + 40);
          let ramp = 0;
          for (let x = c.edgeAt.x - 40; x <= c.edgeAt.x + 40; x++) {
            const v = lum(x);
            if (v > lo + 0.2 * (hi - lo) && v < lo + 0.8 * (hi - lo)) ramp++;
          }
          t.check(
            `${c.label}: its edge in the 1080p export is sharp (at most 4 pixels between black and green)`,
            hi - lo > 40 && ramp <= 4,
            `levels ${lo.toFixed(0)} -> ${hi.toFixed(0)}, ${ramp} pixels between`,
          );
        }
      }
      // The person's door, for a file named .svg that is not SVG: the + button and the words it shows.
      await dismiss(t.app.d);
      await t.app.d.eval(WATCH_NOTICE);
      const count = rows(t.state.id).length;
      await pick(t, plusButton(t), "Import media", n.textAsSvg);
      const shown = await t.app.d
        .waitFor(
          `(window.__qaNotices ?? []).find((x) => x.text.includes('readme.svg'))`,
          20_000,
          100,
        )
        .catch(() => null);
      t.check(
        "+ button: readme.svg (plain text) is refused in plain words",
        !!shown && plainWords(shown.text),
        shown?.text,
      );
      t.check("+ button: no row for it", rows(t.state.id).length === count);
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------
// The SVG leftovers (art-daddy/artdaddy#118: art-daddy/backlog#346, #347, #348, #350) and its review's finding.

/** What is under the project's library/ and its pictures cache (proxies, posters), with sizes. */
const libraryAndPictures = (id) =>
  projectFiles(id).filter((f) =>
    /^library[\\/]|^internals[\\/]cache[\\/](proxies|posters)[\\/]/.test(f),
  );
/** The pictures an MCP reply carries (what an outside agent's model is shown), written out as files. */
function imagesOf(out, name) {
  const blocks = (out.json?.result?.content ?? []).filter((c) => c?.type === "image");
  const dir = path.join(runDir, "seen");
  mkdirSync(dir, { recursive: true });
  return blocks.map((b, i) => {
    const bytes = Buffer.from(String(b.data ?? ""), "base64");
    const ext = b.mimeType === "image/png" ? "png" : b.mimeType === "image/jpeg" ? "jpg" : "bin";
    const file = path.join(dir, `${name}-${i}.${ext}`);
    writeFileSync(file, bytes);
    return { file, mime: b.mimeType, bytes: bytes.length };
  });
}
/** The mean colour of the square of half-size `r` about (fx, fy), as fractions of the picture. */
function patch(pic, fx, fy, r = 3) {
  const cx = Math.round(fx * (pic.width - 1));
  const cy = Math.round(fy * (pic.height - 1));
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = cy - r; y <= cy + r; y++)
    for (let x = cx - r; x <= cx + r; x++) {
      if (x < 0 || y < 0 || x >= pic.width || y >= pic.height) continue;
      const p = pic.at(x, y);
      sum[0] += p[0];
      sum[1] += p[1];
      sum[2] += p[2];
      n++;
    }
  return sum.map((s) => Math.round(s / Math.max(1, n)));
}
const grey = (c) => (c[0] + c[1] + c[2]) / 3;
const isJpeg = (file) => {
  const b = readFileSync(file);
  return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
};
/** Judge a picture a model is shown of one of the seen files (svgLeftoverFiles.mjs writeSeen): a JPEG, its clear part
 *  shown on the background the rule gives (white, black for a light logo), its logo visible, no colour a file keeps
 *  under its clear part. The patches sit between the lines of inspect_media's grid. */
function judgeSeen(t, label, img, spec) {
  if (!t.check(`${label}: there is one`, !!img && existsSync(img.file), JSON.stringify(img)))
    return null;
  const pic = rgbaOf(img.file, TOOLS);
  const corner = patch(pic, 0.075, 0.075);
  const logo = patch(pic, 0.425, 0.425);
  const on = spec.on ?? "white";
  t.check(`${label}: a JPEG (nothing clear left in it)`, isJpeg(img.file), img.mime);
  t.check(
    `${label}: where the picture is clear, ${on}${spec.opaque ? " (its own)" : ""}`,
    on === "white" ? corner.every((v) => v >= 225) : corner.every((v) => v <= 30),
    `rgb(${corner.join(", ")}) (${pic.width} x ${pic.height}, ${img.file})`,
  );
  t.check(
    `${label}: the logo shows (grey ${spec.logo})`,
    Math.abs(grey(logo) - spec.logo) <= (spec.tol ?? 35),
    `rgb(${logo.join(", ")})`,
  );
  if (spec.noRed) {
    const red = share(pic, (r, g, b) => r > 120 && g < 90 && b < 90);
    t.check(`${label}: none of the red its clear part stores`, red < 0.001, red.toFixed(4));
  }
  return { pic, corner, logo };
}
/** What staging sent for a still (encodeImageForGemini before art-daddy/backlog#346): the picture fitted into `maxDim`
 *  as a JPEG with nothing laid under it, run by hand with the shipped ffmpeg. */
function oldEncode(from, maxDim, quality, name) {
  const qv = Math.max(2, Math.min(31, Math.round((100 - quality) / 3)));
  const out = path.join(runDir, "seen", `${name}-old-${maxDim}.jpg`);
  mkdirSync(path.dirname(out), { recursive: true });
  spawnSync(
    TOOLS.ffmpeg,
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      from,
      "-vf",
      `scale=${maxDim}:${maxDim}:force_original_aspect_ratio=decrease`,
      "-frames:v",
      "1",
      "-q:v",
      String(qv),
      out,
    ],
    { windowsHide: true },
  );
  return out;
}
/** The generation reference encoder (tools/generation.ts: 2048 px, quality 90), run in the app's own page on this
 *  project's store: it makes the bytes a reference would carry, and sends nothing anywhere. */
const referenceBytes = (t, ref) =>
  t.app.d.eval(`(async () => {
    const { projectDirFor } = await import('/src/tools/dataRoot.ts');
    const { makeTauriContext } = await import('/src/tools/tauri.ts');
    const { encodeImageForGemini } = await import('/src/tools/geminiEncode.ts');
    const { stillPicture } = await import('/src/media/stillPicture.ts');
    const ctx = makeTauriContext(await projectDirFor(${JSON.stringify(t.state.id)}));
    const abs = await ctx.store.resolveMediaRef(${JSON.stringify(ref)});
    if (!abs) return { error: 'no such media' };
    const pic = await stillPicture(ctx.store, ctx.runner, abs);
    const t0 = performance.now();
    const out = await encodeImageForGemini(ctx, abs, { maxDim: 2048, quality: 90, tag: 'genref' });
    return { abs, from: pic.path ?? null, out, ms: performance.now() - t0 };
  })().catch((e) => ({ error: String(e?.message ?? e) }))`);

/** The newest library row named `name` that is not among `known`, once it is there. */
const newRow = (t, name, known, ms = 60_000) =>
  eventually(
    () =>
      rows(t.state.id)
        .filter((r) => r.filename === name && !known.has(r.id))
        .pop() ?? null,
    ms,
    150,
  );
/** Bring `file` in by `door`, as a person (or an outside agent) does; resolves with the row it made. */
async function importBy(t, door, file) {
  const name = path.basename(file);
  const known = new Set(rows(t.state.id).map((r) => r.id));
  if (door === "mcp") {
    const out = await t.state.call("import_media", { source: { path: file } });
    if (out.payload?.ok !== true) throw new Error(`import_media: ${brief(out.text, 300)}`);
    return eventually(
      () => rows(t.state.id).find((r) => r.id === out.payload.media_ref) ?? null,
      20_000,
    );
  }
  if (door === "plus") await pick(t, plusButton(t), "Import media", file);
  else if (door === "menu")
    await pick(t, () => openMenu(t.app.d, "File", "Import Media…"), "Link media*", file);
  else {
    const zone = { drop: "library", track: "track", chat: "chat" }[door];
    const drop = await shellDrop(t.app, [file], zone);
    t.note(`drag helper (${door}): ${drop.out}`);
    if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
  }
  const row = await newRow(t, name, known);
  if (door === "chat")
    await t.app.d.eval(
      `[...document.querySelectorAll('[aria-label="remove attachment"]')].forEach((b) => b.click()); true`,
    );
  return row;
}
/** The share of blue and of red in the picture a file holds. */
const colourShares = (file) => {
  const pic = rgbaOf(file, TOOLS);
  return { blue: share(pic, isBlue), red: share(pic, isRed), size: `${pic.width}x${pic.height}` };
};
const blueNotRed = (s) => s.blue > 0.5 && s.red < 0.02;
/** On screen a tile or a clip draws its picture dimmed and shaded: a colour is told by which channel leads. */
const blueish = (r, g, b) => b > r + 60 && b > g + 20;
const reddish = (r, g, b) => r > b + 60 && r > g + 60;
/** A screenshot of the element `selector` matches (the app's window raised first), and its blue and red shares. */
async function elementShares(t, selector, name) {
  helper(["-ProcessId", String(t.app.pid), "-Raise"]);
  await sleep(500);
  const rect = await t.app.d
    .eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)});
    if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect();
    return r.width > 4 && r.height > 4 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; })()`);
  if (!rect) return null;
  const shot = await shotOf(t.app.d, rect, name);
  return { blue: share(shot.pic, blueish), red: share(shot.pic, reddish), file: shot.file };
}

/** Place `row` on the lowest video track at `at` for 30 frames (over MCP when the door was MCP's, else the editor's
 *  own addClip), and return the saved clip: the one add_clips says it made. The app saves a clip under the library row
 *  its file resolves to, so a second row of the same linked file is placed as the first of them (#102, on staging):
 *  the clip is found by the id add_clips gives, never by the row asked for, and a clip naming another row is said. */
async function placeAt(t, row, at) {
  const v1 = await t.app.d.eval(
    "(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).filter((tr) => (tr.kind ?? 'video') === 'video').sort((a, b) => (a.z ?? 0) - (b.z ?? 0))[0]?.id ?? null",
  );
  const add = await t.state.call("add_clips", {
    entries: [
      { media_ref: row.id, timeline_in: at, duration: 30, ...(v1 ? { track_id: v1 } : {}) },
    ],
  });
  if (add.payload?.ok === false || add.isError)
    throw new Error(`add_clips ${row.filename}: ${brief(add.text, 200)}`);
  const made = add.payload?.created?.[0]?.clip_id ?? null;
  const clip = await eventually(
    () =>
      allClips(t.state.id).find((c) =>
        made ? c.id === made : c.media_ref === row.id && c.timeline_in === at,
      ) ?? null,
    20_000,
    150,
  );
  if (clip && clip.media_ref !== row.id)
    t.note(
      `${row.filename}: add_clips of ${row.id} saved clip ${clip.id} naming ${clip.media_ref} (the first row of that file)`,
    );
  return clip;
}
const nextFree = (t) =>
  Math.max(0, ...allClips(t.state.id).map((c) => Number(c.timeline_out) || 0)) + 15;

/** The picture every consumer of media `ref` reads, as the app's own still-picture owner gives it now
 *  (media/stillPicture.ts), asked in the app's page: no path worked out here, so however a fix keys its pictures, this
 *  is the one the app uses. */
const appPicture = (t, ref) =>
  t.app.d.eval(`(async () => {
    const { projectDirFor } = await import('/src/tools/dataRoot.ts');
    const { makeTauriContext } = await import('/src/tools/tauri.ts');
    const { stillPicture } = await import('/src/media/stillPicture.ts');
    const ctx = makeTauriContext(await projectDirFor(${JSON.stringify(t.state.id)}));
    const abs = await ctx.store.resolveMediaRef(${JSON.stringify(ref)});
    if (!abs) return { error: 'no such media' };
    return await stillPicture(ctx.store, ctx.runner, abs);
  })().catch((e) => ({ error: String(e?.message ?? e) }))`);

/** A known issue of art-daddy/artdaddy#102 (art-daddy/backlog#390), already on staging and kept by #118 as narrowed for
 *  0.30.0 (the scrum master, 3 Dec): what is made from a linked SVG's picture is named by the file's path, so after the file changes where it
 *  lies and is brought in again, the tile, a clip's thumbnail and the pictures a model is shown may keep the old one.
 *  Marked, not failed: the mark shows the day it is fixed. */
const KNOWN_STALE =
  "art-daddy/backlog#390: a linked SVG changed where it lies and brought in again keeps its old tile, clip thumbnail and the pictures a model is shown (#102, pre-existing)";
/** The same, for relink: an SVG relinked to a file that changed after its picture was drawn shows the old picture. */
const KNOWN_STALE_RELINK =
  "art-daddy/backlog#390: an SVG relinked to a file that changed after its picture was drawn shows the old picture (#102, pre-existing)";
/** Found by the QA of #118 on its narrowed head (52e37890, 3 Dec), and on staging by its code: what #118 changes leaves
 *  the import's picture write, placement and the preview as staging has them. A clip of the second row of a linked file
 *  is saved under the first row (timeline/placement.ts stores toMediaRef of the file), and the preview keeps the picture
 *  it loaded for a row while the row's picture keeps its path (preview/previewRuntime.ts), so a picture redrawn in place
 *  is not loaded again. For the scrum master to file, or to fold into art-daddy/backlog#390. */
const KNOWN_STALE_STAGE =
  "pre-existing (#102, to file or fold into art-daddy/backlog#390): the stage keeps showing the old picture of a linked SVG changed where it lies and brought in again, for a clip placed before and one placed after";

/** The review's finding: after a linked SVG turned from red to blue where it lies, what a second import of it by
 *  `door` brings in (`row`, placed as `clip`) must show blue in the picture the app draws from it, in what inspect_media
 *  shows a model (asked once before the change too) and (reimport-export) in an exported frame; the preview, its tile,
 *  its clip's thumbnail and a generation reference's bytes (made once before the change) are judged too, marked where
 *  #118 as narrowed keeps #102's behaviour (KNOWN_STALE, KNOWN_STALE_STAGE). `known` set for everything (relink) marks
 *  every check. Each is judged on what comes out, never on where a cache file is expected to be. */
async function judgeBlue(t, label, row, clip, { known = KNOWN_STALE, all = false } = {}) {
  const must = (what, ok, detail) =>
    all ? t.knownBug(known, what, ok, detail) : t.check(what, ok, detail);
  const mark = (what, ok, detail) => t.knownBug(known, what, ok, detail);
  const pic = await appPicture(t, row.id);
  if (
    t.check(
      `${label}: the app has a picture for it`,
      !!pic?.path && existsSync(pic.path),
      JSON.stringify(pic),
    )
  ) {
    const s = colourShares(pic.path);
    must(
      `${label}: the picture the app draws from it (what the preview and an export read) is blue`,
      blueNotRed(s),
      JSON.stringify(s),
    );
  }
  const im = await t.state.call("inspect_media", { media_ref: row.id });
  const shown = imagesOf(im, `reimport-${label.replace(/\W+/g, "-")}`)[0];
  if (
    t.check(`${label}: inspect_media shows a model a picture of it`, !!shown, brief(im.text, 200))
  ) {
    const s = colourShares(shown.file);
    must(
      `${label}: what inspect_media shows a model is blue`,
      s.blue > 0.4 && s.red < 0.02,
      JSON.stringify(s),
    );
  }
  // The bytes a generation reference would carry, made by the app's own encoder in its page; nothing is sent.
  const enc = await referenceBytes(t, row.id);
  if (
    t.check(
      `${label}: a generation reference's bytes are made (nothing sent)`,
      !enc?.error && !!enc?.out && existsSync(enc.out),
      JSON.stringify(enc),
    )
  ) {
    const s = colourShares(enc.out);
    mark(
      `${label}: a generation reference's bytes are blue`,
      s.blue > 0.5 && s.red < 0.02,
      JSON.stringify(s),
    );
  }
  const tiles = await t.app.d.eval(
    `[...document.querySelectorAll('[data-artdaddy-drop="library"] button[title=${JSON.stringify(row.filename)}] img')].length`,
  );
  helper(["-ProcessId", String(t.app.pid), "-Raise"]);
  await sleep(500);
  const lastTile =
    tiles > 0
      ? await (async () => {
          const rect = await t.app.d
            .eval(`(() => { const all = [...document.querySelectorAll('[data-artdaddy-drop="library"] button[title=${JSON.stringify(row.filename)}] img')];
            const e = all[all.length - 1]; if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect();
            return r.width > 4 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; })()`);
          if (!rect) return null;
          const shot = await shotOf(t.app.d, rect, `tile-${label.replace(/\W+/g, "-")}`);
          return { blue: share(shot.pic, blueish), red: share(shot.pic, reddish), file: shot.file };
        })()
      : null;
  mark(
    `${label}: on screen, its library tile (the newest of ${tiles} named ${row.filename}) shows blue`,
    !!lastTile && lastTile.blue > 0.3 && lastTile.red < 0.05,
    JSON.stringify(lastTile),
  );
  if (t.check(`${label}: a clip of it is on the timeline`, !!clip, JSON.stringify(clip))) {
    const onTimeline = await elementShares(
      t,
      `[data-clip-id="${clip.id}"] img`,
      `clip-${label.replace(/\W+/g, "-")}`,
    );
    mark(
      `${label}: on screen, its clip's thumbnail on the timeline shows blue`,
      !!onTimeline && onTimeline.blue > 0.3 && onTimeline.red < 0.05,
      JSON.stringify(onTimeline),
    );
    const seen = await stageAt(
      t,
      clip.timeline_in + 10,
      (pic) => share(pic, isBlue) > 0.5 && share(pic, isRed) < 0.02,
      `stage-${label.replace(/\W+/g, "-")}`,
      20_000,
    );
    t.knownBug(
      all ? known : KNOWN_STALE_STAGE,
      `${label}: the preview shows it blue`,
      seen.ok,
      seen.pic
        ? `blue ${share(seen.pic, isBlue).toFixed(3)} red ${share(seen.pic, isRed).toFixed(3)}${seen.frozen ? " (the stage was not redrawing)" : ""}`
        : "no stage",
    );
    (t.state.reimportExport ??= []).push({
      label,
      at: clip.timeline_in,
      known: all ? known : null,
    });
  }
}
const leftoverMain = [
  {
    name: "corners",
    what: "#350: what a file is, from what is in it, over MCP and at the + button: processing instructions holding ]> in a DOCTYPE, an example DOCTYPE in a comment, notes past 64 KiB as .svg and as .png, a page after such notes as .svg and as .png, 17 MB of notes as .png, a file named just .svg, an Illustrator file, an outside DTD, DOCTYPE tricks, and a file that is not an SVG named .svg under any name",
    async run(t) {
      const c = t.state.files.corners;
      const hitsFrom = listener.hits.length;
      const netFrom = t.state.net.length;
      let at = nextFree(t);
      for (const spec of Object.values(c)) {
        const name = path.basename(spec.file);
        const before = rows(t.state.id).length;
        const filesBefore = libraryAndPictures(t.state.id);
        const hashBefore = sha(spec.file);
        await t.app.d.eval(BEAT);
        const out = await t.state.call("import_media", { source: { path: spec.file } });
        const gap = await beatGap(t.app.d);
        const p = out.payload ?? {};
        t.check(
          `${name}: answered over MCP in ${Math.round(out.ms)} ms, the page never still for 3 s (longest ${gap} ms)`,
          out.ms < 15_000 && gap >= 0 && gap < 3000,
        );
        if (spec.refused) {
          const words = `'${name}' can't be used as a picture: ${spec.refused}.`;
          t.check(
            `${name} (${spec.what}): refused over MCP in exactly the words "${words}"`,
            p.ok === false && String(p.error).includes(words),
            brief(p.error ?? out.text, 400),
          );
          t.check(`${name}: no row`, rows(t.state.id).length === before);
          const added = libraryAndPictures(t.state.id).filter((f) => !filesBefore.includes(f));
          t.check(
            `${name}: nothing left in the project's library/ or its pictures cache`,
            added.length === 0,
            JSON.stringify(added),
          );
          continue;
        }
        if (
          !t.check(
            `${name} (${spec.what}): taken over MCP as a picture`,
            p.ok === true && p.kind === "image",
            brief(out.text, 400),
          )
        )
          continue;
        t.check(
          `${name}: the person's file is left where and as it was`,
          existsSync(spec.file) && sha(spec.file) === hashBefore,
        );
        const row = rows(t.state.id).find((r) => r.id === p.media_ref);
        if (!t.check(`${name}: its row is in the library`, !!row, p.media_ref)) continue;
        if (spec.copied) {
          t.check(
            `${name}: copied into the project's library under .svg, not linked`,
            /^library\/media_[0-9a-f]{12}\.svg$/.test(String(row.path)) &&
              !row.external &&
              p.external === false,
            `${row.path} external ${row.external} reply.external ${p.external}`,
          );
          t.check(
            `${name}: the reply says it was copied in, and why`,
            /copied into the project's library instead of being linked where it is/.test(
              String(p.note ?? ""),
            ),
            p.note,
          );
          t.note(`${name}: the reply's note: ${p.note}`);
        } else
          t.check(
            `${name}: linked where it lies`,
            row.external === true && path.resolve(String(row.path)) === path.resolve(spec.file),
            JSON.stringify(row),
          );
        const png = path.join(
          projectDir(t.state.id),
          await appRel(t.app.d, "imageProxyRel", row.path),
        );
        if (
          t.check(
            `${name}: its PNG is drawn`,
            await eventually(() => existsSync(png), 20_000, 200),
            png,
          )
        ) {
          const pic = rgbaOf(png, TOOLS);
          t.check(
            `${name}: its PNG shows ${spec.colours.join(" and ")}, at least 1,024 on its long edge`,
            Math.max(pic.width, pic.height) >= 1024 &&
              spec.colours.every((k) => share(pic, COLOUR[k] ?? isOrange) > 0.05),
            `${pic.width}x${pic.height} ${spec.colours.map((k) => `${k} ${share(pic, COLOUR[k] ?? isOrange).toFixed(3)}`).join(" ")}`,
          );
        }
        const clip = await placeAt(t, row, at);
        const seen = await stageAt(
          t,
          at + 10,
          (pic) => spec.colours.every((k) => share(pic, COLOUR[k] ?? isOrange) > 0.03),
          `stage-corners-${spec.key}`,
        );
        t.check(
          `${name}: the preview shows it (${spec.colours.join(" and ")})`,
          seen.ok,
          seen.pic
            ? spec.colours
                .map((k) => `${k} ${share(seen.pic, COLOUR[k] ?? isOrange).toFixed(3)}`)
                .join(" ")
            : "no stage",
        );
        if (clip) (t.state.cornersPlaced ??= []).push({ label: name, at, colours: spec.colours });
        at += 45;
      }
      // A file that is not an SVG, named .svg, under any name a caller gives it.
      const named = t.state.files.named;
      for (const [file, what] of [
        [named.pngAsSvg, "a PNG named notsvg.svg"],
        [c.notesHtmlSvg.file, "a page after 70 KiB of notes, named notes70k-html.svg"],
      ])
        for (const given of ["Logo", "photo.png", null]) {
          const before = rows(t.state.id).length;
          const out = await t.state.call("import_media", {
            source: { path: file },
            ...(given ? { name: given } : {}),
          });
          const shownAs = given ?? path.basename(file);
          const words = `'${shownAs}' can't be used as a picture: ${SAYS.notOne}.`;
          t.check(
            `${what}, ${given ? `given the name "${given}"` : "with no name"}: refused in exactly the words "${words}"`,
            out.payload?.ok === false && String(out.payload?.error).includes(words),
            brief(out.payload?.error ?? out.text, 300),
          );
          t.check(`${what}, ${given ?? "no name"}: no row`, rows(t.state.id).length === before);
        }
      // 17 MB of notes that start like an SVG, under a PNG's name: refused before it is read whole.
      const big = writeBigNotes(path.join(filesDir, "corners-big", "notes17mb.png"));
      try {
        const size = statSync(big).size;
        await t.app.d.eval(BEAT);
        const out = await t.state.call("import_media", { source: { path: big } });
        const gap = await beatGap(t.app.d);
        const words = `'notes17mb.png' can't be used as a picture: it starts like an SVG picture, and at ${(size / 1048576).toFixed(1)} MB it is larger than an SVG picture can be (at most 16.0 MB).`;
        t.check(
          `17 MB of notes named .png: refused in exactly the words "${words}"`,
          out.payload?.ok === false && String(out.payload?.error).includes(words),
          brief(out.payload?.error ?? out.text, 300),
        );
        t.check(
          `17 MB of notes named .png: answered in ${Math.round(out.ms)} ms, the page never still for 3 s (longest ${gap} ms)`,
          out.ms < 15_000 && gap < 3000,
        );
      } finally {
        rmSync(big, { force: true });
      }
      // The person's door, the + button: three taken, two refused, with the words it shows.
      try {
        for (const spec of [c.piDoctype, c.dotSvg, c.notesSvg, c.notesHtmlSvg, c.notesHtmlPng]) {
          const name = path.basename(spec.file);
          await dismiss(t.app.d);
          await t.app.d.eval(WATCH_NOTICE);
          const known = new Set(rows(t.state.id).map((r) => r.id));
          const before = rows(t.state.id).length;
          // The same file again: no second row; a copy of it under its own bytes would be a new row.
          await pick(t, plusButton(t), "Import media", spec.file);
          if (spec.refused) {
            const shown = await t.app.d
              .waitFor(
                `(window.__qaNotices ?? []).find((n) => n.text.includes(${JSON.stringify(name)}))`,
                20_000,
                100,
              )
              .catch(() => null);
            const words = `Couldn't import ${name}: '${name}' can't be used as a picture: ${spec.refused}.`;
            t.check(
              `+ button, ${name}: refused in exactly the words "${words}"`,
              shown?.text === words,
              shown?.text,
            );
            t.check(`+ button, ${name}: no row`, rows(t.state.id).length === before);
          } else {
            await sleep(2500);
            const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
            t.check(
              `+ button, ${name}: no word of refusal`,
              !seen.some((s) => /Couldn't import|not supported|can't be used/.test(s)),
              JSON.stringify(seen),
            );
            const again = rows(t.state.id).filter((r) => !known.has(r.id));
            t.check(
              `+ button, ${name}: the same media as over MCP (no second row for the same bytes)`,
              again.length === 0,
              JSON.stringify(again.map((r) => [r.filename, r.path])),
            );
          }
        }
      } catch (e) {
        if (!e?.notRun) throw e;
        t.note(`+ button part not run: ${e.message}`);
      }
      await sleep(1500);
      t.check(
        `the listener the outside DTD names (port ${listener.port}) got no request`,
        listener.hits.length === hitsFrom,
        JSON.stringify(listener.hits.slice(hitsFrom).map((h) => h.line)),
      );
      t.check(
        "the page asked nothing of anything but this PC's app, page and stand-in",
        leftThePc(t.state, netFrom).length === 0,
        JSON.stringify(leftThePc(t.state, netFrom).slice(0, 10)),
      );
      // One export of what was taken: each at its own time, in its own colours.
      const placed = t.state.cornersPlaced ?? [];
      if (!placed.length) return;
      await exportAndJudge(t, "corners-automatic", placed);
    },
  },
  {
    name: "seen",
    what: "#346: pictures with clear parts as a model is shown them, judged on the bytes: inspect_color's picture (the encoder of every reference and vision tool), inspect_media's gridded still, and the generation reference encoder run in the app's page (nothing sent): dark, light, a clear part storing red, half-clear, a palette, WebP, GIF, SVG; opaque ones exactly as before",
    async run(t) {
      const results = {};
      for (const [name, spec] of Object.entries(t.state.files.seen)) {
        const out = await t.state.call("import_media", { source: { path: spec.file } });
        const ref = out.payload?.media_ref;
        if (
          !t.check(
            `${name} (${spec.what}): imported`,
            out.payload?.ok === true && !!ref,
            brief(out.text, 200),
          )
        )
          continue;
        const ic = await t.state.call("inspect_color", { media_ref: ref });
        t.time("mcp: inspect_color of a picture with clear parts answered (dev build)", ic.ms);
        judgeSeen(
          t,
          `${name}: inspect_color's picture`,
          imagesOf(ic, `${name}-inspect_color`)[0],
          spec,
        );
        const im = await t.state.call("inspect_media", { media_ref: ref });
        judgeSeen(
          t,
          `${name}: inspect_media's picture`,
          imagesOf(im, `${name}-inspect_media`)[0],
          spec,
        );
        const enc = await referenceBytes(t, ref);
        if (
          !t.check(
            `${name}: the reference encoder ran in the page`,
            !enc?.error && !!enc?.out,
            JSON.stringify(enc),
          )
        )
          continue;
        t.time("reference: a picture with clear parts encoded for a model (dev build)", enc.ms);
        const ours = judgeSeen(
          t,
          `${name}: a generation reference's bytes`,
          { file: enc.out, mime: "image/jpeg" },
          spec,
        );
        const old = oldEncode(enc.from, 2048, 90, name.replace(/\W+/g, "-"));
        if (spec.opaque)
          t.check(
            `${name}: opaque, so its reference bytes are the old command's, byte for byte`,
            existsSync(old) && sha(old) === sha(enc.out),
            `${sha(enc.out).slice(0, 12)} vs ${existsSync(old) ? sha(old).slice(0, 12) : "none"}`,
          );
        else if (existsSync(old)) {
          const was = patch(rgbaOf(old, TOOLS), 0.075, 0.075);
          results[name] = { before: was, now: ours?.corner ?? null };
          t.note(
            `${name}: where it is clear, staging's command sent rgb(${was.join(", ")}); now rgb(${(ours?.corner ?? []).join(", ")})`,
          );
        }
      }
      report.seen = results;
    },
  },
  {
    name: "slow",
    what: "#347 in the app's own web view: files made to keep it drawing, and a big map, over MCP; the heaviest also through the + button: each answered within the time, refused in words or drawn at 1,024 or more, the page never held still for long, the app answering afterwards",
    async run(t) {
      const out = [];
      for (const [name, spec] of Object.entries(t.state.files.slow)) {
        await t.app.d.eval(BEAT);
        const r = await t.state.call("import_media", { source: { path: spec.file } });
        const gap = await beatGap(t.app.d);
        const p = r.payload ?? {};
        let drawn = null;
        if (p.ok === true) {
          const row = rows(t.state.id).find((x) => x.id === p.media_ref);
          const png = row
            ? path.join(projectDir(t.state.id), await appRel(t.app.d, "imageProxyRel", row.path))
            : null;
          if (png && (await eventually(() => existsSync(png), 20_000, 200))) {
            const m = rgbaOf(png, TOOLS);
            drawn = [m.width, m.height];
          }
        }
        out.push({
          name,
          replyMs: Math.round(r.ms),
          longestStillMs: gap,
          ok: p.ok === true,
          drawn,
          error: p.error,
        });
        t.time(
          `import: an SVG made to keep the web view drawing, over MCP (${name}) (dev build)`,
          r.ms,
        );
        t.note(
          `${name}: answered in ${Math.round(r.ms)} ms, the page still for at most ${gap} ms, ${p.ok ? `drawn ${drawn?.join("x")}` : `refused: ${p.error}`}`,
        );
        t.check(
          `${name} (${spec.what}): answered within 12 s`,
          r.ms < 12_000,
          `${Math.round(r.ms)} ms`,
        );
        t.check(
          `${name}: the app's page never held still for 8 s or more`,
          gap >= 0 && gap < 8000,
          `${gap} ms`,
        );
        if (spec.legit) {
          t.check(`${name}: drawn, never refused`, p.ok === true, brief(p.error ?? r.text, 300));
          t.check(
            `${name}: drawn at its own size (${spec.size.join("x")}) or, on a busy computer, at least 1,024`,
            !!drawn && (drawn.join("x") === spec.size.join("x") || Math.max(...drawn) >= 1024),
            JSON.stringify(drawn),
          );
          if (drawn)
            t.note(`${name}: drawn at ${drawn.join("x")} (its own size: ${spec.size.join("x")})`);
        } else
          t.check(
            `${name}: refused in plain words, or drawn at 1,024 or more`,
            p.ok === true
              ? !!drawn && Math.max(...drawn) >= 1024
              : plainWords(p.error) &&
                  /would take too long|too many|too large/.test(String(p.error)),
            p.ok ? JSON.stringify(drawn) : p.error,
          );
        t.check(`${name}: the app answers afterwards`, (await t.app.d.eval("1 + 1")) === 2);
      }
      report.slow = out;
      // The person's door with the one that held the page longest in the browser lane: a copy of it with its own bytes,
      // so its own row says when the import is done.
      const source = t.state.files.slow["blurs-40x15.svg"].file;
      const file = path.join(path.dirname(source), "plus", "blurs-40x15-plus.svg");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, readFileSync(source, "utf8").replace("</svg>", "<!-- plus --></svg>"));
      const name = path.basename(file);
      await dismiss(t.app.d);
      await t.app.d.eval(WATCH_NOTICE);
      const known = new Set(rows(t.state.id).map((r) => r.id));
      await t.app.d.eval(BEAT);
      let pressed;
      try {
        pressed = await pick(t, plusButton(t), "Import media", file);
      } catch (e) {
        if (!e?.notRun) throw e;
        t.note(`+ button part not run: ${e.message}`);
        return;
      }
      const landedOrWords = await eventually(
        async () =>
          rows(t.state.id).some((r) => r.filename === name && !known.has(r.id)) ||
          (await noticesSeen(t.app.d)).some((n) => n.text.includes(name)),
        90_000,
        200,
      );
      const gap = await beatGap(t.app.d);
      t.time(
        "import: the heaviest SVG through the + button to its row or its words (dev build)",
        Date.now() - pressed,
      );
      t.check(
        `+ button, ${name}: the app's page never held still for 8 s or more`,
        gap >= 0 && gap < 8000,
        `${gap} ms`,
      );
      t.check(`+ button, ${name}: it ended (a row, or words)`, !!landedOrWords);
    },
  },
  {
    name: "seen-stop",
    what: "#346 with the probe fix: an outside agent's Stop (notifications/cancelled) a little after it asks inspect_media of a picture with clear parts, during its first transparency probe; used again, what a model is shown, and a generation reference's bytes, are still laid on white",
    async run(t) {
      const dir = path.join(filesDir, "seen-stop");
      mkdirSync(dir, { recursive: true });
      const tries = [];
      for (const delay of [0, 120, 300, 700]) {
        // 2,400 px square, a black disc on nothing; one clear pixel keeps a value of its own, so each try is its own
        // file and its first probe is this one.
        const file = path.join(dir, `stop-${delay}.png`);
        writeFileSync(
          file,
          png(2400, 2400, (x, y) =>
            (x - 1199.5) ** 2 + (y - 1199.5) ** 2 <= 700 ** 2
              ? [0, 0, 0, 255]
              : x === 0 && y === 0
                ? [delay & 255, 1, 2, 0]
                : [0, 0, 0, 0],
          ),
        );
        const imp = await t.state.call("import_media", { source: { path: file } });
        const ref = imp.payload?.media_ref;
        if (
          !t.check(
            `stop after ${delay} ms: imported`,
            imp.payload?.ok === true && !!ref,
            brief(imp.text, 200),
          )
        )
          continue;
        if (!verifyPort(t.app).ours)
          throw new NotOurPort(`port ${MCP_PORT} is not held by this run's app`);
        const id = 930000 + delay;
        const headers = {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": t.state.client.session,
        };
        const asked = fetch(MCP_URL, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "inspect_media", arguments: { media_ref: ref } },
          }),
        }).then(
          async (r) => ({ status: r.status, text: await r.text() }),
          (e) => ({ error: String(e) }),
        );
        await sleep(delay);
        const stop = await fetch(MCP_URL, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: id, reason: "QA: the person pressed Stop" },
          }),
        }).then(
          (r) => r.status,
          (e) => String(e),
        );
        const answer = await Promise.race([asked, sleep(60_000).then(() => ({ timedOut: true }))]);
        const said = brief(answer.text ?? JSON.stringify(answer), 240);
        t.note(
          `stop after ${delay} ms: the Stop was answered HTTP ${stop}; the stopped call answered: ${said}`,
        );
        const again = await t.state.call("inspect_media", { media_ref: ref });
        judgeSeen(
          t,
          `stop after ${delay} ms, then inspect_media again`,
          imagesOf(again, `stop-${delay}-again`)[0],
          { on: "white", logo: 0 },
        );
        const enc = await referenceBytes(t, ref);
        if (
          t.check(
            `stop after ${delay} ms, then a reference's bytes are made (nothing sent)`,
            !enc?.error && !!enc?.out,
            JSON.stringify(enc),
          )
        )
          judgeSeen(
            t,
            `stop after ${delay} ms, then a generation reference's bytes`,
            { file: enc.out, mime: "image/jpeg" },
            { on: "white", logo: 0 },
          );
        tries.push({ delay, stopStatus: stop, stoppedAnswer: said });
      }
      report.seenStop = tries;
    },
  },
  {
    name: "gc",
    what: "#102 regression: the media GC at close keeps what the project uses (an SVG copied in, a linked one, their pictures and posters) and collects what nothing uses (a stray picture); reopened, a used SVG shows without being drawn again",
    async run(t) {
      const dir = projectDir(t.state.id);
      const used = rows(t.state.id).filter(
        (r) =>
          /\.svg$/i.test(String(r.path)) && allClips(t.state.id).some((c) => c.media_ref === r.id),
      );
      if (!used.length) throw new NotRun("no SVG placed in this project to keep");
      const keep = [];
      for (const r of used.slice(0, 6)) {
        for (const fn of ["imageProxyRel", "posterRel"]) {
          const f = path.join(dir, await appRel(t.app.d, fn, r.path));
          if (existsSync(f)) keep.push({ file: f, mtime: statSync(f).mtimeMs, of: r.filename });
        }
        if (!r.external)
          keep.push({
            file: path.join(dir, r.path),
            mtime: statSync(path.join(dir, r.path)).mtimeMs,
            of: r.filename,
          });
      }
      const stray = path.join(dir, "internals", "cache", "proxies", "0123456789ab.r2.png");
      copyFileSync(keep.find((k) => /proxies/.test(k.file))?.file ?? t.state.files.orange, stray);
      const clip = allClips(t.state.id).find((c) => c.media_ref === used[0].id);
      await openMenu(t.app.d, "File", "Close Project");
      await t.app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
      const gone = await eventually(() => !existsSync(stray), 15_000, 200);
      t.check("closed: the stray picture nothing uses is collected", gone, stray);
      const lost = keep.filter((k) => !existsSync(k.file));
      t.check(
        `closed: everything the project uses is kept (${keep.length} files: copies, pictures, posters)`,
        lost.length === 0,
        JSON.stringify(lost.map((k) => path.relative(dir, k.file))),
      );
      const t0 = performance.now();
      await t.app.d.clickText(PROJECT, { sel: "li > button", exact: false, ms: 15_000 });
      await t.app.d.waitFor(
        `decodeURIComponent(location.pathname) === ${JSON.stringify(`/p/${t.state.id}`)}`,
        60_000,
      );
      await t.app.d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
      t.time("project: reopened after its close-time GC (dev build)", performance.now() - t0);
      if (clip) {
        const colours = used[0].filename.startsWith("logo") ? ["red", "blue"] : null;
        const seen = await stageAt(
          t,
          clip.timeline_in + 5,
          (pic) =>
            colours
              ? colours.every((k) => share(pic, COLOUR[k]) > 0.004)
              : share(pic, isBlack) < 0.97,
          "stage-gc-reopened",
          30_000,
        );
        t.check(
          `reopened: the preview shows ${used[0].filename}`,
          seen.ok,
          seen.frozen ? "the stage was not redrawing" : "",
        );
      }
      const redrawn = keep.filter(
        (k) => existsSync(k.file) && statSync(k.file).mtimeMs !== k.mtime,
      );
      t.check(
        "reopened: nothing kept had to be made again",
        redrawn.length === 0,
        JSON.stringify(redrawn.map((k) => path.relative(dir, k.file))),
      );
    },
  },
];

/** Export the open project through the Export dialog (Automatic) and judge one frame per entry of `placed`: its
 *  colours at frame `at + 15`. */
async function exportAndJudge(t, label, placed, judge = null) {
  await t.app.d.eval(`window.__artdaddyTest.exportJob.getState().setEngine("auto"); true`);
  const file = path.join(exportsDir, `${label}.mp4`);
  await openExportDialog(t.app.d);
  await pressInDialog(t.app.d, "Export");
  const answer = saveAs(t.app.pid, file);
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const t0 = performance.now();
  const end = await waitForEnd(t.app.d, { ms: 600_000 });
  await t.app.d.key("Escape");
  t.time(`export: ${label}, Save to Done (dev build)`, performance.now() - t0);
  if (
    !t.check(
      `${label}: the export finished`,
      end.status === "Done" && existsSync(file),
      end.error ?? end.status,
    )
  )
    return null;
  for (const c of placed) {
    const raw = spawnSync(
      TOOLS.ffmpeg,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        file,
        "-vf",
        `select=eq(n\\,${c.at + 15})`,
        "-fps_mode",
        "passthrough",
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "-",
      ],
      { maxBuffer: 1920 * 1080 * 4 + 1024, windowsHide: true },
    ).stdout;
    const pic = { width: 1920, height: 1080, data: raw };
    if (judge) judge(c, pic, raw.length >= 1920 * 1080 * 4);
    else {
      const got = c.colours.map((k) => [k, share(pic, COLOUR[k] ?? isOrange)]);
      t.check(
        `${label}: ${c.label} shows in the export at frame ${c.at + 15} (${c.colours.join(" and ")})`,
        raw.length >= 1920 * 1080 * 4 && got.every(([, v]) => v > 0.03),
        got.map(([k, v]) => `${k} ${v.toFixed(3)}`).join(" "),
      );
    }
  }
  return file;
}

/** The review's finding, one scenario per door: red imported, turned blue where it lies, imported again by the same
 *  door; the second import must show blue everywhere. */
const reimportScenario = (door, what) => ({
  name: `reimport-${door}`,
  what: `The review's finding (art-daddy/artdaddy#118): a linked SVG imported red ${what}, turned blue where it lies, imported again the same way: the picture drawn from it and what inspect_media shows a model are blue (an export: reimport-export); the preview, its tile, a clip's thumbnail and a reference's bytes are judged against the known stale pictures (art-daddy/backlog#390); a clip placed before is recorded`,
  exportProject: true,
  async run(t) {
    const file = t.state.files.reimport.doors[door];
    const red = await importBy(t, door, file);
    if (!t.check(`${door}: the red one came in`, !!red, path.basename(file))) return;
    const first = await appPicture(t, red.id);
    t.check(
      `${door}: first, the picture the app reads for it is red`,
      !!first?.path && existsSync(first.path) && colourShares(first.path).red > 0.5,
      JSON.stringify(first),
    );
    // A clip of the first import, placed before the file changes: what it shows after is recorded.
    const oldClip = await placeAt(t, red, nextFree(t));
    // Its tile's picture is made in the background: let it be there before the file changes.
    await t.app.d
      .waitFor(
        `[...document.querySelectorAll('[data-artdaddy-drop="library"] button[title=${JSON.stringify(red.filename)}] img')].some((i) => i.complete && i.naturalWidth > 0)`,
        30_000,
        200,
      )
      .catch(() => null);
    // A model shown it before the file changes (inspect_media, and a generation reference's bytes made in the page, sent
    // nowhere): what a model is shown of the second import is then judged against what was made of the first.
    const shownBefore = imagesOf(
      await t.state.call("inspect_media", { media_ref: red.id }),
      `reimport-${door}-before`,
    )[0];
    const encBefore = await referenceBytes(t, red.id);
    t.note(
      `${door}: before the change, inspect_media showed ${shownBefore ? JSON.stringify(colourShares(shownBefore.file)) : "no picture"}, a reference's bytes ${encBefore?.out && existsSync(encBefore.out) ? JSON.stringify(colourShares(encBefore.out)) : JSON.stringify(encBefore)}`,
    );
    writeFileSync(file, swapSvg("blue", door));
    const clipsBefore = new Set(allClips(t.state.id).map((c) => c.id));
    const blue = await importBy(t, door, file);
    if (
      !t.check(
        `${door}: imported again, a row for the blue drawing`,
        !!blue && blue.id !== red.id,
        JSON.stringify(blue),
      )
    )
      return;
    t.check(
      `${door}: the second row is linked where the file lies, as the first`,
      blue.external === true && path.resolve(String(blue.path)) === path.resolve(file),
      JSON.stringify(blue),
    );
    // Placed where nothing else is, so nothing drawn above it can hide what it shows (a drop on a track lands its clip
    // where the pointer let go, perhaps under another). The drop's clip is the one that was not there before it (it may
    // name the first row of the file: see placeAt).
    if (door === "track")
      t.check(
        `${door}: the drop put a clip of it on a track`,
        !!(await eventually(
          () => allClips(t.state.id).find((c) => !clipsBefore.has(c.id)) ?? null,
          20_000,
          150,
        )),
      );
    const clip = await placeAt(t, blue, nextFree(t));
    await judgeBlue(t, `${door}: imported again`, blue, clip);
    // The first row names the same file, now blue, and has a clip placed before the change: what it shows is recorded,
    // not judged (it was imported red; #102 draws one picture per path).
    const firstNow = await appPicture(t, red.id);
    if (firstNow?.path && existsSync(firstNow.path))
      t.note(
        `${door}: the first row's picture now: ${JSON.stringify(colourShares(firstNow.path))}`,
      );
    if (oldClip) {
      const old = await stageAt(
        t,
        oldClip.timeline_in + 10,
        (pic) => share(pic, isRed) > 0.5 || share(pic, isBlue) > 0.5,
        `stage-reimport-${door}-old-clip`,
        20_000,
      );
      t.note(
        `${door}: the clip placed before the change now shows ${old.pic ? `red ${share(old.pic, isRed).toFixed(3)} blue ${share(old.pic, isBlue).toFixed(3)}` : "no stage"}`,
      );
      (t.state.reimportOld ??= []).push({
        label: `${door}: the clip placed before the change`,
        at: oldClip.timeline_in,
      });
    }
  },
});

const leftoverExport = [
  {
    name: "corners-relink",
    what: "#350 at relink: an offline SVG relinked to an SVG named .png and to a page named .svg, each with notes past the first 64 KiB read: refused in exact words, the catalog unchanged; then the right file, the folder sweep passing over a page named as the other SVG",
    exportProject: true,
    async run(t) {
      const dir = t.state.files.crDir;
      const imp = async (file) => {
        const out = await t.state.call("import_media", { source: { path: file } });
        if (out.payload?.ok !== true)
          throw new Error(`import ${path.basename(file)}: ${brief(out.text, 200)}`);
        return rows(t.state.id).find((r) => r.id === out.payload.media_ref);
      };
      const logoRow = await imp(path.join(dir, "orig", "cr-logo.svg"));
      const markRow = await imp(path.join(dir, "orig", "cr-mark.svg"));
      const at = nextFree(t);
      await placeAt(t, logoRow, at);
      renameSync(path.join(dir, "orig"), path.join(dir, "orig-gone"));
      const tile = (name) => `[data-artdaddy-drop="library"] button[title=${JSON.stringify(name)}]`;
      await t.app.d
        .click('[data-artdaddy-drop="library"] button[title="Refresh files"]')
        .catch(() => {});
      const offline = await t.app.d
        .waitFor(
          `["cr-logo.svg", "cr-mark.svg"].every((n) => (document.querySelector(${JSON.stringify('[data-artdaddy-drop="library"] button[title="')} + n + '"]')?.innerText ?? '').includes('Media Offline'))`,
          20_000,
          200,
        )
        .catch(() => false);
      t.check("both show Media Offline in the library", !!offline);
      const catalog = path.join(projectDir(t.state.id), "internals", "library.json");
      const relinkTo = async (file) => {
        await rightClick(t.app.d, tile("cr-logo.svg"));
        await t.app.d.clickText("Relink…", { ms: 5000 });
        const answered = nativeDialog(t.app.pid, [
          "-Kind",
          "save",
          "-Title",
          "Locate*",
          "-Path",
          file,
          "-TimeoutMs",
          "60000",
        ]);
        await sleep(400);
        if (!answered.ok) {
          nativeDialog(t.app.pid, ["-Kind", "sweep", "-TimeoutMs", "5000"]);
          throw new NotRun(
            `the Locate dialog did not take the name typed into its box: ${JSON.stringify(answered)}`,
          );
        }
      };
      const toastSays = (words) =>
        t.app.d
          .waitFor(
            `[...document.querySelectorAll('button,div,span,p')].map((e) => (e.textContent ?? '').trim()).find((x) => ${words instanceof RegExp ? `${words}.test(x)` : `x === ${JSON.stringify(words)}`}) ?? null`,
            20_000,
            100,
          )
          .catch(() => null);
      // What the library's message says now, for a check that did not find its words.
      const toastNow = () =>
        t.app.d
          .eval(
            `[...document.querySelectorAll('[data-artdaddy-drop="library"] button')].map((e) => (e.textContent ?? '').trim()).filter((x) => /^(Relinked|'|Copied)/.test(x))`,
          )
          .catch(() => null);
      for (const [file, words] of [
        [
          path.join(dir, "bad", "notes-svg.png"),
          "'notes-svg.png' is an SVG picture, but its file name does not end in .svg, so it would not be read as one. Rename it to end in .svg, then relink it.",
        ],
        [
          path.join(dir, "bad", "notes-page.svg"),
          "'notes-page.svg' can't be used: it starts like an SVG picture, but what is in it is not one.",
        ],
      ]) {
        const before = readFileSync(catalog);
        await relinkTo(file);
        const shown = await toastSays(words);
        t.check(
          `relinked to ${path.basename(file)} (notes past 64 KiB): refused in words, exactly`,
          shown === words,
          shown ?? JSON.stringify(await toastNow()),
        );
        await sleep(500);
        t.check(
          `relinked to ${path.basename(file)}: the catalog is unchanged, byte for byte`,
          readFileSync(catalog).equals(before),
        );
      }
      await relinkTo(path.join(dir, "new", "cr-logo.svg"));
      // Other scenarios of this project may have left their own media offline: the count is theirs too.
      const done = await toastSays(/^Relinked 1; \d+ still offline\.$/);
      t.check(
        "relinked to the right file: one relinked, the rest still offline",
        !!done,
        done ?? JSON.stringify(await toastNow()),
      );
      const markNow = rows(t.state.id).find((r) => r.id === markRow.id);
      t.check(
        "the folder sweep passed over cr-mark.svg in the new folder (a page after 70 KiB of notes): the other entry still points where it did",
        path.resolve(String(markNow?.path)) === path.resolve(String(markRow.path)),
        markNow?.path,
      );
      const again = await stageAt(
        t,
        at + 10,
        (pic) => share(pic, isRed) > 0.03 && share(pic, isBlue) > 0.03,
        "stage-corners-relinked",
        30_000,
      );
      t.check("the entry works again: the preview shows it", again.ok);
    },
  },
  reimportScenario("mcp", "over MCP (import_media)"),
  reimportScenario("plus", "with the library's + button"),
  reimportScenario("menu", "with File > Import Media"),
  reimportScenario("drop", "by a drag from the shell onto the library"),
  reimportScenario("track", "by a drag from the shell onto a track"),
  reimportScenario("chat", "by a drag from the shell onto the chat box (never sent)"),
  {
    name: "reimport-relink",
    what: "The review's finding at relink: an offline SVG relinked to a file it shares a picture with that has turned blue since it was imported red: the relinked entry's picture, poster, tile, clip and preview show blue",
    exportProject: true,
    async run(t) {
      const { a, b } = t.state.files.reimport.relink;
      const ra = await importBy(t, "mcp", a);
      const rb = await importBy(t, "mcp", b);
      const at = nextFree(t);
      const clip = await placeAt(t, ra, at);
      const before = await appPicture(t, rb.id);
      t.check(
        "first, the picture the app reads for the second file is red",
        !!before?.path && existsSync(before.path) && colourShares(before.path).red > 0.5,
        JSON.stringify(before),
      );
      writeFileSync(b, swapSvg("blue", "relink-b"));
      renameSync(path.dirname(a), `${path.dirname(a)}-gone`);
      await t.app.d
        .click('[data-artdaddy-drop="library"] button[title="Refresh files"]')
        .catch(() => {});
      await sleep(1500);
      // Both rows are named swap-relink.svg: the offline one is the tile that says so.
      const offlineTile = `[data-artdaddy-drop="library"] button[title="swap-relink.svg"]`;
      const where = await t.app.d
        .eval(`(() => { const all = [...document.querySelectorAll(${JSON.stringify(offlineTile)})];
        const i = all.findIndex((e) => (e.innerText ?? '').includes('Media Offline')); if (i < 0) return null;
        all[i].setAttribute('data-qa-offline', '1'); return i; })()`);
      if (where === null) throw new NotRun("no offline swap-relink.svg tile to relink");
      await rightClick(t.app.d, '[data-qa-offline="1"]');
      await t.app.d.clickText("Relink…", { ms: 5000 });
      const answered = nativeDialog(t.app.pid, [
        "-Kind",
        "save",
        "-Title",
        "Locate*",
        "-Path",
        b,
        "-TimeoutMs",
        "60000",
      ]);
      await sleep(400);
      if (!answered.ok) {
        nativeDialog(t.app.pid, ["-Kind", "sweep", "-TimeoutMs", "5000"]);
        throw new NotRun(
          `the Locate dialog did not take the name typed into its box: ${JSON.stringify(answered)}`,
        );
      }
      const now = await eventually(
        () => {
          const r = rows(t.state.id).find((x) => x.id === ra.id);
          return r && path.resolve(String(r.path)) === path.resolve(b) ? r : null;
        },
        20_000,
        200,
      );
      if (!t.check("relinked: the entry points at the blue file now", !!now, JSON.stringify(now)))
        return;
      // Relink is no import: as on staging (#102), the picture drawn for that file before it changed may stay.
      await judgeBlue(t, "relink: relinked to the file turned blue", now, clip, {
        known: KNOWN_STALE_RELINK,
        all: true,
      });
      const other = await appPicture(t, rb.id);
      if (other?.path && existsSync(other.path))
        t.note(
          `relink: the other row of that file (imported red, edited in place) shows ${JSON.stringify(colourShares(other.path))}`,
        );
    },
  },
  {
    name: "reimport-export",
    what: "The review's finding in an exported file: every re-imported (and relinked) SVG blue at its own time",
    exportProject: true,
    async run(t) {
      const placed = t.state.reimportExport ?? [];
      const old = t.state.reimportOld ?? [];
      if (!placed.length) throw new NotRun("no re-import placed a clip");
      await exportAndJudge(t, "reimport-automatic", [...placed, ...old], (c, pic, whole) => {
        const blue = share(pic, isBlue);
        const red = share(pic, isRed);
        const said = `blue ${blue.toFixed(3)} red ${red.toFixed(3)}`;
        if (old.includes(c)) t.note(`export: ${c.label} shows ${said} at frame ${c.at + 15}`);
        else if (c.known)
          t.knownBug(
            c.known,
            `export: ${c.label} is blue at frame ${c.at + 15}`,
            whole && blue > 0.5 && red < 0.02,
            said,
          );
        else
          t.check(
            `export: ${c.label} is blue at frame ${c.at + 15}`,
            whole && blue > 0.5 && red < 0.02,
            said,
          );
      });
      // What the stage shows of them once the project is opened again (its preview starts afresh): recorded.
      await openMenu(t.app.d, "File", "Close Project");
      await t.app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
      await t.app.d.clickText(EXPORT_PROJECT, { sel: "li > button", exact: false, ms: 15_000 });
      await t.app.d.waitFor(
        `decodeURIComponent(location.pathname) === ${JSON.stringify(`/p/${t.state.id}`)}`,
        60_000,
      );
      await t.app.d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
      for (const c of [...placed, ...old]) {
        const s = await stageAt(
          t,
          c.at + 10,
          (pic) => share(pic, isBlue) > 0.5 || share(pic, isRed) > 0.5,
          `stage-reopened-${c.label.replace(/\W+/g, "-")}`,
          20_000,
        );
        t.note(
          `reopened: the stage shows ${c.label} ${s.pic ? `blue ${share(s.pic, isBlue).toFixed(3)} red ${share(s.pic, isRed).toFixed(3)}` : "nothing"}`,
        );
      }
    },
  },
];

scenarios.splice(
  scenarios.findIndex((s) => s.name === "export"),
  0,
  ...leftoverMain,
);
scenarios.push(...leftoverExport);

// ---------------------------------------------------------------------------------------------------------------

async function startStandIn() {
  const log = path.join(runDir, "stand-in.log");
  const child = spawn(
    process.execPath,
    [
      path.join(root, "scripts", "qa", "standInServer.mjs"),
      "--port",
      String(API_PORT),
      "--log",
      log,
    ],
    { cwd: root, stdio: "ignore", windowsHide: true },
  );
  const url = `http://127.0.0.1:${API_PORT}`;
  for (let i = 0; i < 100; i += 1) {
    if (
      await fetch(`${url}/health`).then(
        () => true,
        () => false,
      )
    )
      break;
    await sleep(100);
  }
  return {
    url,
    lines: () => {
      try {
        return readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);
      } catch {
        return [];
      }
    },
    close: () => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
    },
  };
}

async function newProject(d, name) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(d, "File", "Close Project");
    await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
  }
  await openMenu(d, "File", "New Project…");
  const box = 'input[placeholder="Project name…"]';
  await d.waitFor(`!!document.querySelector(${JSON.stringify(box)})`);
  await d.click(box);
  await d.type(name);
  // A fixed 16:9 canvas: the first thing placed here is a picture, and an Auto canvas would ask its shape (UJ-087).
  await d.select('select[aria-label="Aspect"]', "16:9");
  await d.clickText("Create", { sel: "button" });
  const id = await d.waitFor(
    "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
    120_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  await sleep(800);
  return id;
}

let portVerifiedFor = null;
function verifyPort(app) {
  const holder = portHolder();
  portVerifiedFor = holder !== null && holder === app.pid ? app.pid : null;
  return { ours: portVerifiedFor !== null, holder };
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32")
    throw new Error("this lane drives the Windows app, its dialogs and the shell's drag");
  report.othersAtStart = artdaddyProcesses();
  const holderAtStart = portHolder();
  report.portHolderAtStart = holderAtStart;
  if (holderAtStart !== null)
    throw new Error(
      `port ${MCP_PORT} is held by pid ${holderAtStart} (${processCommandLine(holderAtStart).slice(0, 160)}): nothing run`,
    );

  await startListener();
  const files = makeFiles();
  report.files = {
    kinds: files.kinds,
    hostile: Object.fromEntries(
      Object.entries(files.hostile).map(([k, v]) => [k, { what: v.what }]),
    ),
  };
  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const shell = buildShell(path.join(runDir, "cargo.log"));
  const status = git("status", "--short").split(/\r?\n/).filter(Boolean);
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: status.length === 0,
    status,
    appSourceChanged: status.some((line) => !/(e2e\/|reports\/)/.test(line.replaceAll("\\", "/"))),
    identifier: IDENTIFIER,
    windowTitle: WINDOW_TITLE,
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
  };

  const standIn = await startStandIn();
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  const state = { id: null, ids: [], ipc: [], net: [], call: null, raw: null, files, standIn };
  let client = null;
  const run = async (list) => {
    for (const s of list) {
      if (wanted.length && !wanted.some((f) => s.name.includes(f))) continue;
      if (!verifyPort(app).ours && !s.noProject) {
        report.scenarios.push({
          name: s.name,
          what: s.what,
          status: "not run",
          notRun: `port ${MCP_PORT} not held by this run's app`,
        });
        continue;
      }
      await runScenario(s, app, state);
    }
  };
  try {
    if (portHolder() !== null)
      throw new Error(`port ${MCP_PORT} was taken while the shell was built: nothing run`);
    const boot = await app.launch("first launch");
    report.build.version = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version')",
    );
    report.build.identifierReported = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.commandLine = processCommandLine(app.pid);
    report.build.pid = app.pid;
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : report.build.appSourceChanged ? " (app source changed!)" : " (only test files are new)"} · v${report.build.version} · ${shell.exe} · up in ${boot.ms} ms (pid ${app.pid}); run folder ${runDir}`,
    );

    // An earlier run's leftovers: this lane's own project ids only.
    const listed = await app.d
      .eval(
        `import('/src/store/projects.ts').then(async ({ useProjects }) => { await useProjects.getState().refresh(); return useProjects.getState().projects.map((p) => p.id); }, () => [])`,
      )
      .catch(() => []);
    const leftovers = (Array.isArray(listed) ? listed : []).filter((id) =>
      /^sweep_qa_svg(_export)?_[0-9a-f]{6}$/.test(id),
    );
    if (leftovers.length) report.leftoversRemoved = await removeProjects(app.d, leftovers);

    // The MCP door: only once Windows says this run's app holds the port.
    let door = null;
    const t0 = performance.now();
    while (performance.now() - t0 < 60_000 && door === null) {
      door = await doorAnswers();
      if (door === null) await sleep(200);
    }
    const port = verifyPort(app);
    client = mcpClient({
      name: "artdaddy-qa-svg",
      version: "1.0.0",
      guard: () => portVerifiedFor !== null && portVerifiedFor === app.pid,
    });
    state.client = client;
    const guarded = async (send) => {
      if (!verifyPort(app).ours)
        throw new NotOurPort(`port ${MCP_PORT} is not held by this run's app (pid ${app.pid})`);
      const cur = await client.call("manage_project", { action: "current" });
      if (cur.payload?.active_id !== state.id)
        throw new Error(
          `the open project is not this run's (${cur.payload?.active_id ? "another" : "none"}): nothing sent`,
        );
      const c0 = performance.now();
      const answer = await send();
      return { ...answer, ms: performance.now() - c0 };
    };
    state.call = async (tool, args) => {
      const out = await guarded(() => client.call(tool, args));
      if (out.timedOut || out.status !== 200)
        throw new Error(`${tool}: ${out.error ?? `HTTP ${out.status}`}`);
      return out;
    };
    // library_op delete, which the shared client refuses on principle: only here, in this run's own sweep_ project.
    state.raw = async (tool, args) => {
      if (!/^sweep_/.test(state.id ?? ""))
        throw new Error("raw calls only in this run's sweep_ project");
      const out = await guarded(() => client.rpc("tools/call", { name: tool, arguments: args }));
      const result = out.json?.result;
      const text = result?.content?.find?.((c) => c.type === "text")?.text ?? "";
      let payload = text;
      try {
        payload = JSON.parse(text);
      } catch {
        /* plain text */
      }
      return { ...out, isError: result?.isError === true, text, payload };
    };
    if (port.ours) {
      const init = await client.initialize();
      if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);
      const tools = await client.listTools();
      report.toolsListed = tools.tools.length;
    } else report.mcpNotOurs = port;

    // The start screen first (no project open), with the network watch on.
    await app.d.cdp.send("Network.enable");
    watchNetwork(app.d, state);
    await run(scenarios.filter((s) => s.noProject));
    await app.d.cdp.send("Network.disable").catch(() => {});

    state.id = await newProject(app.d, PROJECT);
    if (!/^sweep_/.test(state.id))
      throw new Error(`the project was made as ${state.id}, not a sweep_ project`);
    state.ids.push(state.id);
    report.project = state.id;
    console.log(`project ${state.id} open`);
    await app.d.cdp.send("Network.enable");
    watchNetwork(app.d, state);
    await run(scenarios.filter((s) => !s.noProject && !s.exportProject));

    if (
      scenarios.some(
        (s) => s.exportProject && (!wanted.length || wanted.some((f) => s.name.includes(f))),
      )
    ) {
      await app.d.cdp.send("Network.disable").catch(() => {});
      state.id = await newProject(app.d, EXPORT_PROJECT);
      if (!/^sweep_/.test(state.id))
        throw new Error(`the project was made as ${state.id}, not a sweep_ project`);
      state.ids.push(state.id);
      report.exportProject = state.id;
      await app.d.cdp.send("Network.enable");
      watchNetwork(app.d, state);
      await run(scenarios.filter((s) => s.exportProject));
    }
    report.requestsLeftThePc = leftThePc(state, 0);
  } finally {
    const closeAndRemove = async () => {
      await app.d.cdp.send("Network.disable").catch(() => {});
      await app.d.key("Escape");
      if (await app.d.eval("location.pathname.startsWith('/p/')")) {
        await openMenu(app.d, "File", "Close Project");
        await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
      }
      report.projectsRemoved = await removeProjects(app.d, state.ids);
    };
    try {
      if (state.ids.length && app.running()) await closeAndRemove();
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    if (state.ids.some((id) => existsSync(projectDir(id)))) {
      try {
        await app.stop();
        await app.launch("clean-up launch");
        await closeAndRemove();
      } catch (e) {
        report.cleanupRetryError = String(e?.message ?? e);
      }
    }
    await app.stop();
    report.appLogWarnings = readdirSync(runDir)
      .filter((f) => /^app-\d+\.log$/.test(f))
      .flatMap((f) =>
        readFileSync(path.join(runDir, f), "utf8")
          .split(/\r?\n/)
          .filter((l) => /\]\[(WARN|ERROR)\]/.test(l))
          .map((l) => `${f}: ${l.slice(0, 400)}`),
      );
    report.launches = app.launches;
    await page.close();
    standIn.close();
    listener.server?.close();
    report.listenerHitsTotal = listener.hits.map((h) => h.line);
    report.standIn = standIn.lines().map((l) => l.replace(/^\S+ /, ""));
    report.paidRoutesCalled = report.standIn.filter((l) => /\s\/ai\//.test(l));
    report.inferenceCalled = report.standIn.filter((l) => /\/inference/.test(l));
    report.signInRoutes = report.standIn.filter((l) => /\s\/auth\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectsLeft = state.ids.filter((id) => existsSync(projectDir(id)));
    report.portHolderAtEnd = portHolder();
    report.ipcCalls = state.ipc.length;
  }
}

let failed = false;
try {
  await main();
} catch (e) {
  report.error = String(e?.stack ?? e);
  console.error(`\nrun failed: ${String(e?.message ?? e)}`);
  failed = true;
}
report.ended = new Date().toISOString();
writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
const counts = {};
for (const s of report.scenarios) counts[s.status] = (counts[s.status] ?? 0) + 1;
console.log(
  `\n${
    Object.entries(counts)
      .map(([k, v]) => `${v} ${k}`)
      .join(", ") || "no scenarios ran"
  }`,
);
console.log(`report: ${path.join(runDir, "report.json")}`);
if (report.paidRoutesCalled?.length || report.inferenceCalled?.length) {
  console.error(
    `a paid or agent route was asked for: ${[...(report.paidRoutesCalled ?? []), ...(report.inferenceCalled ?? [])].join("; ")}`,
  );
  failed = true;
}
if (report.listenerHitsTotal?.length) {
  console.error(`the listener got requests: ${report.listenerHitsTotal.join("; ")}`);
  failed = true;
}
if (report.signInLink && report.signInLink.before !== report.signInLink.after) {
  console.error(
    `the artdaddy:// sign-in link changed: ${report.signInLink.before} -> ${report.signInLink.after}`,
  );
  failed = true;
}
if (report.projectsLeft?.length) {
  console.error(`projects left behind: ${report.projectsLeft.join(", ")}`);
  failed = true;
}
if (report.scenarios.some((s) => s.status === "fail")) failed = true;
process.exit(failed ? 1 : 0);

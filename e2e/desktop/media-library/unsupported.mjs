// A file of a type ArtDaddy does not take, in the REAL app (art-daddy/backlog#269, art-daddy/artdaddy#64 and #80): what the
// browser lane (e2e/ui/media-library/unsupported.spec.ts) cannot reach. Files really on disk; a real drag from the
// shell (an OLE drop, ./osDropFiles.ps1) onto the library, a folder included; the real Windows Open dialog of the + button and of
// File > Import Media, answered by typing into its name box (../export/nativeDialog.ps1); import_media over MCP from
// another program (this script, on the MCP lane's client). Judged on the notice the person reads, the saved project
// (internals/library.json, every file under the project folder), the app's own native calls (its IPC, seen over CDP:
// nothing may read a refused file) and the MCP reply's words. Since art-daddy/artdaddy#80 footage is told to use MP4 or
// another type ArtDaddy takes and never how to make a copy; a document is told what it is, not to use an MP4.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/media-library/unsupported.mjs [filter]
//
// `filter` picks scenarios by name, comma-separated (drop, plus, menu, regressions, mcp).
//
// It MOVES THE PC'S MOUSE and holds its button for about two seconds per drop: run it only inside the real-app slot,
// with nobody at the PC. The drop helper lets go only over this run's own window (by process id).
//
// The app is the MCP lane's (../mcp/app.mjs): built from THIS worktree under the QA identity `com.artdaddy.qa.mcp`
// with its own link scheme, a window titled as a test, its web view's storage in the run folder, the page served by
// Vite, the API on the shared stand-in server (scripts/qa/standInServer.mjs: 503 for everything but the build check,
// never 401 on a sign-in route), so no request can reach a model or a vendor. It holds port 19787 while it runs; it
// starts nothing while another program holds that port, and sends an MCP request only after Windows says this run's
// app holds it. It creates one project, `sweep_qa-unsupported`, and removes it through the app at the end; the
// footage is made in the run folder and left there as evidence (the 1 GB file is removed).
//
// Output: reports/qa/unsupported/run-<stamp>/report.json. Exit code 1 when a check failed that is not a known bug.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { nativeDialog, openMenu, projectDir, removeProjects } from "../export/journey.mjs";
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
import { doorAnswers, mcpClient, NotOurPort } from "../mcp/client.mjs";

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const wanted = (process.argv[2] ?? "")
  .split(",")
  .map((f) => f.trim())
  .filter(Boolean);
const runDir = path.join(root, "reports", "qa", "unsupported", `run-${stamp}`);
const footage = path.join(runDir, "footage");
mkdirSync(footage, { recursive: true });
const FIXTURES = path.join(root, "e2e", "ui", "media-library", "fixtures", "media");
const API_PORT = Number(process.env.ARTDADDY_QA_UNSUPPORTED_API_PORT || 8394);
const PROJECT = "sweep_qa-unsupported";
const DROP_HELPER = path.join(root, "e2e", "desktop", "media-library", "osDropFiles.ps1");

// The words a person (and an agent) reads, written out in full: what ArtDaddy takes, and, for footage, that list as
// what to use instead.
const TAKES =
  "ArtDaddy takes video as MP4, M4V, MOV, WebM, MKV or AVI files, plus the usual picture, sound and subtitle files.";
const USE =
  "Use MP4 or another type ArtDaddy takes: video as MP4, M4V, MOV, WebM, MKV or AVI files, plus the usual picture, sound and subtitle files.";
const ACCEPTED =
  "video: mp4, m4v, mov, webm, mkv, avi; images: png, jpg, jpeg, gif, webp, bmp, avif, tif, tiff, heic, heif, svg; " +
  "audio: mp3, wav, m4a, aac, flac, ogg, oga, opus, aiff, aif, aifc, caf; subtitles: srt, vtt";
const WORDS = {
  braw: `Couldn't import A001_C002.braw: Blackmagic RAW (.braw) files are not supported yet. ${USE}`,
  pdf: `Couldn't import shot list.pdf: .pdf files are not supported yet. It is a document, not media; export the pages you need as images. ${TAKES}`,
  cube: `Couldn't import look.cube: .cube files are not supported yet. It is a colour lookup table (LUT), not footage, and LUTs cannot be imported yet. ${TAKES}`,
  mixed: `Couldn't import 2 files (A001_C002.braw, notes.txt): Blackmagic RAW (.braw) and .txt files are not supported yet. ${USE}`,
  r3d: `Couldn't import C001_C003.r3d: REDCODE RAW (.r3d) files are not supported yet. ${USE}`,
  bigR3d: `Couldn't import B002_C007.r3d: REDCODE RAW (.r3d) files are not supported yet. ${USE}`,
  // A document is told what it is and what ArtDaddy takes, never to use an MP4 (art-daddy/artdaddy#80).
  txt: `Couldn't import notes.txt: .txt files are not supported yet. It is a text document, not media. ${TAKES}`,
  lottie: `Couldn't import spin.lottie: .lottie files are not supported yet. Lottie animations are not supported. ${TAKES}`,
  beside: `Couldn't import 2 files (C001_C004.r3d, readme.txt): REDCODE RAW (.r3d) and .txt files are not supported yet. ${USE}`,
  besideOtherOrder: `Couldn't import 2 files (readme.txt, C001_C004.r3d): .txt and REDCODE RAW (.r3d) files are not supported yet. ${USE}`,
};
/** The ways to a copy the refusal gave before the owner's words of 1 Dec 2026 ("use mp4 (or one of the other supported
 *  formats, the conversion hassle is on the user's end)"): none may come back for footage (art-daddy/artdaddy#80). */
const OLD_WAY = /Save an? \w+ copy|camera maker|app or device that made it|then import that copy/;
/** Found by the browser lane (1 Dec 2026), for the scrum master to file; art-daddy/backlog#143 has its card. */
const BUG_143 =
  "art-daddy/backlog#143: File > Import Media drops a file it cannot import without saying why (it reports 'Linked 0 file(s)')";

const report = {
  lane: "e2e/desktop/media-library/unsupported.mjs",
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
// Footage, made in the run folder from the lane's fixtures.

const LUT = [
  'TITLE "qa identity"',
  "LUT_3D_SIZE 2",
  ...["0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1"],
  "",
].join("\n");
const clipBytes = () => readFileSync(path.join(FIXTURES, "rgb_3s.mp4"));
const pdfBytes = () => readFileSync(path.join(FIXTURES, "notes.pdf"));
/** The clip behind a 24-byte `uuid` box (`tag` makes its 16-byte id, so each copy has its own library id). */
const uuidLed = (tag) =>
  Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("uuid", "ascii"),
    Buffer.from(tag.padEnd(16, "-").slice(0, 16), "ascii"),
    clipBytes(),
  ]);
/** The clip with a `free` box of `n` bytes after it: the same picture with other bytes, so its own library id. */
const mp4With = (n) =>
  Buffer.concat([
    clipBytes(),
    Buffer.from([0, 0, 0, 8 + n]),
    Buffer.from("free", "ascii"),
    Buffer.alloc(n, n),
  ]);

function put(folder, files) {
  const dir = path.join(footage, folder);
  mkdirSync(dir, { recursive: true });
  const out = {};
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), bytes);
    out[name] = path.join(dir, name);
  }
  return out;
}

/** A `total`-byte file whose bytes nothing has to read to refuse it by name. Written in chunks. */
function bigFile(file, total) {
  const fd = openSync(file, "w");
  try {
    const chunk = Buffer.alloc(64 * 1024 * 1024, 7);
    for (let left = total; left > 0; left -= chunk.length)
      writeSync(fd, chunk, 0, Math.min(chunk.length, left));
  } finally {
    closeSync(fd);
  }
  return statSync(file).size;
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
/** Every file under the project folder, with its size, the library/ folder's dot files included. */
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
const libraryFolder = (id) => {
  try {
    return readdirSync(path.join(projectDir(id), "library")).sort();
  } catch {
    return [];
  }
};

/** The notice the person reads (bottom centre, with Dismiss), without the button's word; null when none. */
const noticeWords = (d) =>
  d.eval(`(() => { const n = [...document.querySelectorAll('[role=status]')].find((e) =>
    [...e.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Dismiss'));
    return n ? (n.firstChild?.textContent ?? '').trim() : null; })()`);
async function dismiss(d) {
  await d.eval(`(() => { const n = [...document.querySelectorAll('[role=status]')].find((e) =>
    [...e.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Dismiss'));
    n?.querySelector('button')?.click(); return true; })()`);
  await d.waitFor(`!${NOTICE_SHOWN}`, 5000).catch(() => {});
}
const NOTICE_SHOWN = `[...document.querySelectorAll('[role=status]')].some((e) => [...e.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Dismiss'))`;
/** Note in the page the wall-clock time a notice holding `text` first shows (a MutationObserver, so a notice that is
 *  replaced at once is seen too, with every text it showed). */
const WATCH_NOTICE = `(() => {
  window.__qaNotices = [];
  window.__qaObserver?.disconnect();
  const look = () => {
    const n = [...document.querySelectorAll('[role=status]')].find((e) =>
      [...e.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Dismiss'));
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

// ---------------------------------------------------------------------------------------------------------------
// The app's native calls, seen over CDP: Tauri's IPC is a request to http://ipc.localhost/<command>, its arguments in
// the body. A refusal "before a byte is read" sends no reading command that names the file.

const READING =
  /^(probe_media_file|read_file_head|read_file_range|plugin:fs\|read_file|plugin:fs\|read|plugin:fs\|read_text_file)$/;
/** Every IPC request the page makes, with when it was sent and when its answer came, on the wall clock (CDP's own
 *  times: this process may read the events late, after a blocking helper returns). */
function watchIpc(d) {
  const calls = [];
  const byId = new Map();
  d.onEvent = (m) => {
    if (m.method === "Network.requestWillBeSent") {
      const url = m.params?.request?.url ?? "";
      if (!url.startsWith("http://ipc.localhost/")) return;
      const call = {
        cmd: decodeURIComponent(url.slice("http://ipc.localhost/".length).split("?")[0]),
        body: String(m.params.request.postData ?? "").slice(0, 2000),
        headers: JSON.stringify(m.params.request.headers ?? {}).slice(0, 2000),
        at: Number.isFinite(m.params.wallTime) ? Math.round(m.params.wallTime * 1000) : Date.now(),
        mono: m.params.timestamp,
        answeredAt: null,
      };
      calls.push(call);
      byId.set(m.params.requestId, call);
    } else if (m.method === "Network.loadingFinished" || m.method === "Network.loadingFailed") {
      const call = byId.get(m.params?.requestId);
      if (call && call.answeredAt === null && Number.isFinite(call.mono))
        call.answeredAt = Math.round(call.at + (m.params.timestamp - call.mono) * 1000);
    }
  };
  return calls;
}
/** When the Open dialog opened since `from` gave its answer (the person pressed Open), on the wall clock. */
const dialogAnsweredAt = (calls, from) =>
  calls
    .slice(from)
    .filter((c) => c.cmd === "plugin:dialog|open" && c.answeredAt !== null)
    .map((c) => c.answeredAt)
    .sort((a, b) => a - b)
    .pop() ?? null;
/** The reading calls since `from` that name `fileName`. */
const readsOf = (calls, from, fileName) =>
  calls
    .slice(from)
    .filter(
      (c) => READING.test(c.cmd) && (c.body.includes(fileName) || c.headers.includes(fileName)),
    )
    .map((c) => c.cmd);

// ---------------------------------------------------------------------------------------------------------------
// A real drag from the shell onto the library.

function helper(args) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", DROP_HELPER, ...args],
    {
      encoding: "utf8",
      // Not hidden: Windows turns a hidden process's first window show into a hide, and the drag source is a window.
      windowsHide: false,
      timeout: 60_000,
    },
  );
  return `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
}

/** Drop `files` from the shell onto the centre of the drop zone `zone`. Resolves with the helper's account and the
 *  wall-clock time the button was released. */
async function shellDrop(app, files, zone = "library") {
  const raised = helper(["-ProcessId", String(app.pid), "-Raise"]);
  const [ox, oy, state] = raised.split(",");
  if (!Number.isFinite(Number(ox)) || state === "noapp" || state === "nowindow")
    throw new Error(`could not raise the app's window: ${raised}`);
  await sleep(1200);
  const at = await app.d
    .eval(`(() => { const el = document.querySelector('[data-artdaddy-drop="${zone}"]');
    if (!el) return null; const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 220), dpr: window.devicePixelRatio }; })()`);
  if (!at) throw new Error(`no ${zone} drop zone on screen`);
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
  return { ok, out, released, window: { raised, x, y } };
}

// ---------------------------------------------------------------------------------------------------------------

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
    /** A check that fails today because the app is wrong: the run stays green, and the mark shows the day it is fixed. */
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
    /** Refused, and nothing of it stays: no row, nothing new in library/ (dot files included), no file anywhere in the
     *  project that names it, the person's file untouched. Other new files (posters of earlier media) are noted. */
    nothingStays(before, files) {
      t.check(
        "no library row",
        rows(state.id).length === state.rowsBefore,
        JSON.stringify(rows(state.id).map((r) => r.filename)),
      );
      const lib = (list) => list.filter((f) => /^library[\\/]/.test(f));
      const now = projectFiles(state.id);
      t.check(
        "nothing new in the project's library/ folder (staged imports' dot files included)",
        JSON.stringify(lib(now)) === JSON.stringify(lib(before)),
        JSON.stringify(lib(now).filter((f) => !lib(before).includes(f))),
      );
      const names = files.map(([file]) => path.basename(file).replace(/\.[^.]+$/, ""));
      const naming = now.filter((f) => !before.includes(f) && names.some((n) => f.includes(n)));
      t.check(
        "no file in the project names the refused file",
        naming.length === 0,
        JSON.stringify(naming),
      );
      const other = now.filter(
        (f) => !before.includes(f) && !/^internals[\\/](timeline|project|library)\.json /.test(f),
      );
      if (other.length)
        t.note(`other files new in the project meanwhile: ${JSON.stringify(other.slice(0, 12))}`);
      for (const [file, hash] of files)
        t.check(`${path.basename(file)} is untouched on disk`, sha(file) === hash);
    },
  };
  return t;
}

async function runScenario(s, app, state) {
  const t = context(s, app, state);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    state.rowsBefore = rows(state.id).length;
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

class NotRun extends Error {
  notRun = true;
}

/** True once `fn()` is, or false after `ms`: the IPC watch reads CDP's events as they come, and they can trail the
 *  saved project the lane reads from disk (seen 1 Dec 2026: a probe recorded after the row it made was judged). */
async function eventually(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await sleep(100);
  return fn();
}

/** Drop `files` and wait for the notice; returns what the person read and how long after the release it showed. */
async function dropAndRead(t, files, { waitFor = "not supported yet" } = {}) {
  await t.app.d.eval(WATCH_NOTICE);
  const drop = await shellDrop(t.app, files);
  t.note(`drag helper: ${drop.out}`);
  if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
  const shown = await t.app.d
    .waitFor(
      `(window.__qaNotices ?? []).find((n) => n.text.includes(${JSON.stringify(waitFor)}))`,
      20_000,
      50,
    )
    .catch(() => null);
  return { shown, drop };
}

const scenarios = [
  {
    name: "drop-braw",
    what: "A camera's raw file (.braw) dragged from the shell onto the library",
    async run(t) {
      const f = put("drop", { "A001_C002.braw": pdfBytes() });
      const file = f["A001_C002.braw"];
      const hash = sha(file);
      const before = projectFiles(t.state.id);
      const from = t.state.ipc.length;
      const { shown, drop } = await dropAndRead(t, [file]);
      t.check("a notice shows", !!shown, JSON.stringify(await noticesSeen(t.app.d)));
      if (shown)
        t.time(
          "import: a refused file's message after a drop from the shell (dev build)",
          shown.at - drop.released,
        );
      t.check(
        "its words are the camera-raw sentence, exactly",
        shown?.text === WORDS.braw,
        shown?.text,
      );
      await sleep(1500);
      t.check(
        "no native call read the file",
        readsOf(t.state.ipc, from, "A001_C002.braw").length === 0,
        readsOf(t.state.ipc, from, "A001_C002.braw").join(", "),
      );
      t.nothingStays(before, [[file, hash]]);
    },
  },
  {
    name: "drop-pdf-cube",
    what: "A PDF, then a LUT, dragged from the shell onto the library",
    async run(t) {
      const f = put("drop", { "shot list.pdf": pdfBytes(), "look.cube": LUT });
      const before = projectFiles(t.state.id);
      const pdf = await dropAndRead(t, [f["shot list.pdf"]]);
      t.check(
        "the PDF is named in the general words, exactly",
        pdf.shown?.text === WORDS.pdf,
        pdf.shown?.text,
      );
      if (pdf.shown)
        t.time(
          "import: a refused file's message after a drop from the shell (dev build)",
          pdf.shown.at - pdf.drop.released,
        );
      await dismiss(t.app.d);
      const cube = await dropAndRead(t, [f["look.cube"]]);
      t.check(
        "the LUT is named in the general words, exactly",
        cube.shown?.text === WORDS.cube,
        cube.shown?.text,
      );
      await sleep(1500);
      t.nothingStays(before, [
        [f["shot list.pdf"], sha(f["shot list.pdf"])],
        [f["look.cube"], sha(f["look.cube"])],
      ]);
    },
  },
  {
    name: "drop-mixed",
    what: "A video, a .braw, a .txt and an AVCHD .mts dragged together onto the library",
    async run(t) {
      const f = put("mixed", {
        "take 1.mp4": mp4With(11),
        "A001_C002.braw": pdfBytes(),
        "notes.txt": "wide, then close\n",
        "00001.mts": mp4With(12),
      });
      const { shown, drop } = await dropAndRead(t, Object.values(f));
      // The shell hands the paths over in the order it likes; either order of the two names is the same message.
      const otherOrder = `Couldn't import 2 files (notes.txt, A001_C002.braw): .txt and Blackmagic RAW (.braw) files are not supported yet. ${USE}`;
      t.check(
        "the raw file and the text file are named, exactly",
        shown?.text === WORDS.mixed || shown?.text === otherOrder,
        shown?.text,
      );
      if (shown)
        t.time(
          "import: a refused file's message after a drop from the shell (dev build)",
          shown.at - drop.released,
        );
      const row = await t.app.d
        .waitFor(
          `[...document.querySelectorAll('[data-artdaddy-drop="library"] button[title]')].some((b) => b.title === 'take 1.mp4')`,
          60_000,
        )
        .then(() => rows(t.state.id).find((r) => r.filename === "take 1.mp4"))
        .catch(() => null);
      t.check(
        "the video comes in, linked where it lies",
        row?.external === true &&
          path.resolve(row.path) === path.resolve(f["take 1.mp4"]) &&
          row.kind === "video",
        JSON.stringify(row),
      );
      await sleep(1500);
      const names = rows(t.state.id).map((r) => r.filename);
      t.check(
        "only the video entered the library",
        names.filter((n) => /take 1|braw|txt|mts/.test(n)).join() === "take 1.mp4",
        JSON.stringify(names),
      );
      const last = await noticeWords(t.app.d);
      t.check(
        "the AVCHD file is not named (turned away as before: the stated residual)",
        !(last ?? "").includes("00001.mts"),
        last,
      );
      t.state.rowsBefore = rows(t.state.id).length;
    },
  },
  {
    // An SVG was the third file here until art-daddy/backlog#338: it comes in as a picture now. A Lottie animation is
    // the refused file that is not footage in its place.
    name: "drop-r3d-txt-lottie",
    what: "A RED .r3d, then a text file, then a Lottie animation, each dragged alone from the shell onto the library",
    async run(t) {
      const f = put("drop-each", {
        "C001_C003.r3d": pdfBytes(),
        "notes.txt": "wide, then close\n",
        "spin.lottie": pdfBytes(),
      });
      const hashes = Object.values(f).map((file) => [file, sha(file)]);
      const before = projectFiles(t.state.id);
      for (const [name, words, isFootage] of [
        ["C001_C003.r3d", WORDS.r3d, true],
        ["notes.txt", WORDS.txt, false],
        ["spin.lottie", WORDS.lottie, false],
      ]) {
        await dismiss(t.app.d);
        const from = t.state.ipc.length;
        const { shown, drop } = await dropAndRead(t, [f[name]]);
        t.check(`${name}: the words, exactly`, shown?.text === words, shown?.text);
        if (shown)
          t.time(
            "import: a refused file's message after a drop from the shell (dev build)",
            shown.at - drop.released,
          );
        t.check(
          `${name}: no way to a copy (no "Save an MP4 copy", no camera maker, no app or device)`,
          !!shown && !OLD_WAY.test(shown.text),
          shown?.text,
        );
        t.check(
          isFootage
            ? `${name}: told to use MP4 or another type ArtDaddy takes`
            : `${name}: not told to use an MP4 (it is not footage)`,
          !!shown && shown.text.includes("Use MP4 or another type ArtDaddy takes:") === isFootage,
          shown?.text,
        );
        await sleep(800);
        const read = readsOf(t.state.ipc, from, name);
        t.check(`${name}: no native call read the file`, read.length === 0, read.join(", "));
      }
      t.nothingStays(before, hashes);
    },
  },
  {
    name: "drop-unknown",
    what: "Two types ArtDaddy does not know (an AVCHD .mts and a .wmv) dragged together with a video onto the library",
    async run(t) {
      const f = put("unknown", {
        "take 2.mp4": mp4With(13),
        "00001.mts": mp4With(14),
        "clip.wmv": mp4With(15),
      });
      const count = rows(t.state.id).length;
      const from = t.state.ipc.length;
      await t.app.d.eval(WATCH_NOTICE);
      const drop = await shellDrop(t.app, Object.values(f));
      t.note(`drag helper: ${drop.out}`);
      if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
      const end = Date.now() + 60_000;
      let row = null;
      while (!row && Date.now() < end) {
        row = rows(t.state.id).find((r) => r.filename === "take 2.mp4") ?? null;
        if (!row) await sleep(100);
      }
      // Timed by the row's own stamp (the app's clock, as is the helper's release): this process reads the disk and
      // the page late while a helper or a slow debugging connection holds it.
      if (row)
        t.time(
          "import: a dropped video's library row beside refused files (dev build)",
          Number(row.added_at) * 1000 - drop.released,
        );
      t.check(
        "the video comes in, linked where it lies",
        row?.external === true &&
          path.resolve(String(row.path)) === path.resolve(f["take 2.mp4"]) &&
          row.kind === "video",
        JSON.stringify(row),
      );
      await sleep(2500);
      const added = rows(t.state.id)
        .slice(count)
        .map((r) => r.filename);
      t.check(
        "only the video entered the library",
        JSON.stringify(added) === JSON.stringify(["take 2.mp4"]),
        JSON.stringify(added),
      );
      const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
      t.check(
        "the .mts and the .wmv are turned away without a word, as before (a drop names only the types ArtDaddy knows it cannot use; art-daddy/artdaddy#64)",
        !seen.some((s) => /\.mts|\.wmv|not supported yet/.test(s)),
        JSON.stringify(seen),
      );
      const read = [
        ...readsOf(t.state.ipc, from, "00001.mts"),
        ...readsOf(t.state.ipc, from, "clip.wmv"),
      ];
      t.check("no native call read the .mts or the .wmv", read.length === 0, read.join(", "));
      t.state.rowsBefore = rows(t.state.id).length;
    },
  },
  {
    name: "drop-folder",
    what: "A folder (holding a video) and a file with no extension dragged together onto the library",
    async run(t) {
      put(path.join("folder", "Shoot day 1"), { "take 3.mp4": mp4With(16) });
      const f = put("folder", { A001_C004: mp4With(17) });
      const dir = path.join(footage, "folder", "Shoot day 1");
      const before = projectFiles(t.state.id);
      const count = rows(t.state.id).length;
      await t.app.d.eval(WATCH_NOTICE);
      const drop = await shellDrop(t.app, [dir, f.A001_C004]);
      t.note(`drag helper: ${drop.out}`);
      if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
      await sleep(5000);
      t.check(
        "nothing comes in, the folder's video included (a drop takes files, not folders)",
        rows(t.state.id).length === count,
        JSON.stringify(
          rows(t.state.id)
            .slice(count)
            .map((r) => r.filename),
        ),
      );
      const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
      t.check(
        "turned away without a word, as before (the no-extension sentence is not shown on a drop)",
        seen.length === 0,
        JSON.stringify(seen),
      );
      const lib = (list) => list.filter((x) => /^library[\\/]/.test(x));
      t.check(
        "nothing new in the project's library/ folder",
        JSON.stringify(lib(projectFiles(t.state.id))) === JSON.stringify(lib(before)),
        JSON.stringify(lib(projectFiles(t.state.id)).filter((x) => !lib(before).includes(x))),
      );
    },
  },
  {
    name: "drop-beside",
    what: "A video, a sound and a picture dragged together with a RED .r3d and a text file onto the library",
    async run(t) {
      const f = put("beside", {
        "take 4.mp4": mp4With(18),
        "tone.wav": readFileSync(path.join(FIXTURES, "tone_2s.wav")),
        "orange.png": readFileSync(path.join(FIXTURES, "orange.png")),
        "C001_C004.r3d": pdfBytes(),
        "readme.txt": "call sheet\n",
      });
      const count = rows(t.state.id).length;
      const { shown, drop } = await dropAndRead(t, Object.values(f));
      t.check(
        "the .r3d and the text file are named, with what to use instead, exactly",
        shown?.text === WORDS.beside || shown?.text === WORDS.besideOtherOrder,
        shown?.text,
      );
      t.check("no way to a copy", !!shown && !OLD_WAY.test(shown.text), shown?.text);
      const want = { "take 4.mp4": "video", "tone.wav": "audio", "orange.png": "image" };
      const end = Date.now() + 60_000;
      let got = [];
      while (Date.now() < end) {
        got = rows(t.state.id).filter((r) => r.filename in want);
        if (got.length === 3) break;
        await sleep(100);
      }
      if (got.length === 3)
        t.time(
          "import: three supported files linked after a mixed drop from the shell (dev build)",
          Math.max(...got.map((r) => Number(r.added_at) * 1000)) - drop.released,
        );
      t.check(
        "the video, the sound and the picture come in, each linked where it lies as its kind",
        got.length === 3 &&
          got.every(
            (r) =>
              r.kind === want[r.filename] &&
              r.external === true &&
              path.resolve(String(r.path)) === path.resolve(f[r.filename]),
          ),
        JSON.stringify(got.map((r) => [r.filename, r.kind, r.external])),
      );
      await sleep(2000);
      const added = rows(t.state.id)
        .slice(count)
        .map((r) => r.filename)
        .sort();
      t.check(
        "only those three entered the library",
        JSON.stringify(added) === JSON.stringify(["orange.png", "take 4.mp4", "tone.wav"]),
        JSON.stringify(added),
      );
      t.state.rowsBefore = rows(t.state.id).length;
    },
  },
  {
    name: "plus-r3d",
    what: "The library's + button: a .r3d typed into the Open dialog's name box (1 GB, so a read would show as a wait)",
    async run(t) {
      const f = put("picker", { "C001_C003.r3d": pdfBytes() });
      const big = path.join(footage, "picker-big");
      mkdirSync(big, { recursive: true });
      const bigR3d = path.join(big, "B002_C007.r3d");
      const bytes = bigFile(bigR3d, 1_000_000_000);
      t.note(`B002_C007.r3d is ${(bytes / 1e9).toFixed(2)} GB`);
      const before = projectFiles(t.state.id);
      for (const [file, words, label] of [
        [f["C001_C003.r3d"], WORDS.r3d, "C001_C003.r3d"],
        [bigR3d, WORDS.bigR3d, "B002_C007.r3d"],
      ]) {
        await dismiss(t.app.d);
        await t.app.d.eval(WATCH_NOTICE);
        const from = t.state.ipc.length;
        await t.app.d.click('[data-artdaddy-drop="library"] button[aria-label="import media"]');
        const answered = nativeDialog(t.app.pid, [
          "-Kind",
          "save",
          "-Title",
          "Import media",
          "-Path",
          file,
          "-TimeoutMs",
          "60000",
        ]);
        // The helper blocked this process: let the page's queued events in before judging.
        await sleep(300);
        t.check(
          `the Open dialog took ${label} typed into its name box`,
          answered.ok,
          JSON.stringify(answered),
        );
        const shown = await t.app.d
          .waitFor(
            `(window.__qaNotices ?? []).find((n) => n.text.includes('not supported yet'))`,
            20_000,
            50,
          )
          .catch(() => null);
        t.check(`${label}: refused in the same words, exactly`, shown?.text === words, shown?.text);
        await sleep(1500);
        // From the moment the dialog gave the app its answer (Open pressed) to the words on screen.
        const pressed = dialogAnsweredAt(t.state.ipc, from);
        if (shown && pressed !== null && shown.at >= pressed)
          t.time(
            "import: a refused file's message after the Open dialog (dev build)",
            shown.at - pressed,
          );
        else t.note(`${label}: not timed (notice at ${shown?.at}, dialog answered at ${pressed})`);
        const read = readsOf(t.state.ipc, from, label);
        t.check(`${label}: no native call read the file`, read.length === 0, read.join(", "));
        t.check(
          `${label}: the dialog's own call was seen (the IPC watch works)`,
          t.state.ipc.slice(from).some((c) => c.cmd === "plugin:dialog|open"),
        );
      }
      t.nothingStays(before, [[f["C001_C003.r3d"], sha(f["C001_C003.r3d"])]]);
      rmSync(big, { recursive: true, force: true });
    },
  },
  {
    name: "menu-r3d",
    what: "File > Import Media: a .r3d typed into the Open dialog's name box",
    async run(t) {
      const f = put("picker", { "C001_C003.r3d": pdfBytes() });
      const before = projectFiles(t.state.id);
      const from = t.state.ipc.length;
      await t.app.d.eval(WATCH_NOTICE);
      await openMenu(t.app.d, "File", "Import Media…");
      const answered = nativeDialog(t.app.pid, [
        "-Kind",
        "save",
        "-Title",
        "Link media*",
        "-Path",
        f["C001_C003.r3d"],
        "-TimeoutMs",
        "60000",
      ]);
      t.check(
        "the Open dialog took the .r3d typed into its name box",
        answered.ok,
        JSON.stringify(answered),
      );
      const toast = await t.app.d
        .waitFor(
          `[...document.querySelectorAll('div')].map((e) => e.textContent).find((x) => /^Linked \\d+ file\\(s\\)$/.test(x ?? ''))`,
          20_000,
          100,
        )
        .catch(() => null);
      t.note(`the menu said: ${toast}`);
      await sleep(1500);
      const read = readsOf(t.state.ipc, from, "C001_C003.r3d");
      t.check("no native call read the file", read.length === 0, read.join(", "));
      t.nothingStays(before, [[f["C001_C003.r3d"], sha(f["C001_C003.r3d"])]]);
      const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
      t.knownBug(
        BUG_143,
        "the person is told in the same words",
        seen.includes(WORDS.r3d),
        JSON.stringify({ toast, notices: seen }),
      );
    },
  },
  {
    name: "plus-regressions",
    what: "Through the + button's name box, files that came in before: footage (an MP4 led by a uuid box), clip.mp4.backup, .mp4",
    async run(t) {
      const f = put("regress-picked", {
        footage: uuidLed("picked-footage"),
        "clip.mp4.backup": mp4With(21),
        ".mp4": mp4With(22),
      });
      for (const [name, file] of Object.entries(f)) {
        await dismiss(t.app.d);
        await t.app.d.eval(WATCH_NOTICE);
        const from = t.state.ipc.length;
        const count = rows(t.state.id).length;
        await t.app.d.click('[data-artdaddy-drop="library"] button[aria-label="import media"]');
        const answered = nativeDialog(t.app.pid, [
          "-Kind",
          "save",
          "-Title",
          "Import media",
          "-Path",
          file,
          "-TimeoutMs",
          "30000",
        ]);
        if (!answered.ok) {
          nativeDialog(t.app.pid, ["-Kind", "sweep", "-TimeoutMs", "5000"]);
          t.note(
            `${name}: the Open dialog did not take the name typed into its box: ${JSON.stringify(answered)}`,
          );
          continue;
        }
        // The helper blocked this process: let the page's queued events in before judging.
        await sleep(500);
        const end = Date.now() + 60_000;
        while (rows(t.state.id).length === count && Date.now() < end) await sleep(200);
        const row = rows(t.state.id).find(
          (r) => path.resolve(String(r.path)) === path.resolve(file),
        );
        t.check(
          `${name} comes in as a video, linked`,
          row?.kind === "video" && row?.external === true,
          JSON.stringify(row),
        );
        t.check(
          `${name}: the app hashed it (the IPC watch sees a probe that names it)`,
          await eventually(() =>
            t.state.ipc
              .slice(from)
              .some(
                (c) =>
                  c.cmd === "probe_media_file" &&
                  c.body.includes(name === ".mp4" ? "\\\\.mp4" : name),
              ),
          ),
          "",
        );
        const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
        t.check(
          `${name}: no word of refusal`,
          !seen.some((s) => /not supported yet|Couldn't import/.test(s)),
          JSON.stringify(seen),
        );
      }
      t.state.rowsBefore = rows(t.state.id).length;
    },
  },
  {
    name: "drop-regressions",
    what: "Dragged from the shell, files that came in before: a .mp4 led by a uuid box and a file called .mp4 come in; footage and clip.mp4.backup are turned away without a word, as before",
    async run(t) {
      const f = put("regress-dropped", {
        "uuid first.mp4": uuidLed("dropped-uuid"),
        ".mp4": mp4With(31),
        footage: mp4With(32),
        "clip.mp4.backup": mp4With(33),
      });
      const count = rows(t.state.id).length;
      await t.app.d.eval(WATCH_NOTICE);
      const drop = await shellDrop(t.app, Object.values(f));
      t.note(`drag helper: ${drop.out}`);
      if (!drop.ok) throw new NotRun(`the shell drag did not complete: ${drop.out}`);
      const end = Date.now() + 60_000;
      while (rows(t.state.id).length < count + 2 && Date.now() < end) await sleep(200);
      await sleep(2000);
      const added = rows(t.state.id)
        .slice(count)
        .map((r) => [r.filename, r.kind, r.external]);
      t.check(
        "uuid first.mp4 and .mp4 came in as linked videos, and nothing else",
        JSON.stringify(added.sort()) ===
          JSON.stringify([
            [".mp4", "video", true],
            ["uuid first.mp4", "video", true],
          ]),
        JSON.stringify(added),
      );
      const seen = (await noticesSeen(t.app.d)).map((n) => n.text);
      t.check(
        "no word of refusal (footage and clip.mp4.backup go without a word, as before)",
        seen.length === 0,
        JSON.stringify(seen),
      );
      t.state.rowsBefore = rows(t.state.id).length;
    },
  },
  {
    name: "mcp-import",
    what: "import_media over MCP from another program: an AVCHD .mts file, a folder with nothing ArtDaddy takes, a folder with a video and a .braw",
    async run(t) {
      const mts = put("mcp", { "00001.mts": mp4With(41) })["00001.mts"];
      put(path.join("mcp", "raw_only"), {
        "A001_C002.braw": pdfBytes(),
        "look.cube": LUT,
        "notes.txt": "wide, then close\n",
      });
      put(path.join("mcp", "card"), { "clip.mp4": mp4With(42), "A001_C002.braw": pdfBytes() });
      const call = async (args) => {
        const out = await t.state.call("import_media", args);
        return { out, ms: out.ms };
      };
      const before = rows(t.state.id).length;
      const a = await call({ source: { path: mts } });
      t.time("mcp: import_media's refusal answered over MCP (dev build)", a.ms);
      t.note(
        `the manage_project current asked just before it took ${Math.round(t.state.currentMs)} ms`,
      );
      t.check(
        "the .mts file: an error",
        a.out.isError || a.out.payload?.ok === false,
        brief(a.out.text, 200),
      );
      t.check(
        "the .mts file: the words, exactly",
        a.out.payload?.error ===
          `'00001.mts' can't be imported. .mts files are not supported yet. ${USE} Everything ArtDaddy imports: ${ACCEPTED}.`,
        a.out.payload?.error ?? a.out.text,
      );
      const b = await call({ source: { path: path.join(footage, "mcp", "raw_only") } });
      t.check(
        "the folder with nothing ArtDaddy takes: an error that names its types and what to use instead, exactly",
        b.out.payload?.error ===
          `no supported media files in directory 'raw_only' (only the files directly inside it are looked at, not its subfolders). Blackmagic RAW (.braw), .cube and .txt files are not supported yet. ${USE} ArtDaddy imports ${ACCEPTED}.`,
        b.out.payload?.error ?? b.out.text,
      );
      const c = await call({ source: { path: path.join(footage, "mcp", "card") } });
      const p = c.out.payload ?? {};
      t.check(
        "the folder with a video and a .braw: the video comes in",
        p.ok === true &&
          p.count === 1 &&
          p.imported?.[0]?.filename === "clip.mp4" &&
          p.imported?.[0]?.kind === "video",
        brief(c.out.text, 300),
      );
      t.check(
        "its note names the .braw in the same words, exactly",
        p.note ===
          `Not imported from this folder: A001_C002.braw. Blackmagic RAW (.braw) files are not supported yet. ${USE}`,
        p.note,
      );
      t.check(
        "no reply carries a path",
        ![a, b, c].some((r) => /[A-Za-z]:[\\/]/.test(r.out.text)),
        "",
      );
      const added = rows(t.state.id)
        .slice(before)
        .map((r) => r.filename);
      t.check(
        "the library gained the one video only",
        JSON.stringify(added) === JSON.stringify(["clip.mp4"]),
        JSON.stringify(added),
      );
      t.state.rowsBefore = rows(t.state.id).length;
    },
  },
  {
    name: "mcp-files",
    what: "import_media over MCP from another program, one file at a time: a .braw, a .r3d and a text file; then a folder holding two types ArtDaddy does not know (.mts, .wmv), and a folder holding only a file with no extension",
    async run(t) {
      const f = put(path.join("mcp", "files"), {
        "A001_C002.braw": pdfBytes(),
        "C001_C003.r3d": pdfBytes(),
        "notes.txt": "wide, then close\n",
      });
      put(path.join("mcp", "two_unknown"), { "00001.mts": mp4With(43), "clip.wmv": mp4With(44) });
      put(path.join("mcp", "no_ext_only"), { A001_C005: mp4With(45) });
      const before = rows(t.state.id).length;
      const replies = [];
      for (const [name, words] of [
        [
          "A001_C002.braw",
          `'A001_C002.braw' can't be imported. Blackmagic RAW (.braw) files are not supported yet. ${USE} Everything ArtDaddy imports: ${ACCEPTED}.`,
        ],
        [
          "C001_C003.r3d",
          `'C001_C003.r3d' can't be imported. REDCODE RAW (.r3d) files are not supported yet. ${USE} Everything ArtDaddy imports: ${ACCEPTED}.`,
        ],
        [
          "notes.txt",
          `'notes.txt' can't be imported. .txt files are not supported yet. It is a text document, not media. ${TAKES} Everything ArtDaddy imports: ${ACCEPTED}.`,
        ],
      ]) {
        const out = await t.state.call("import_media", { source: { path: f[name] } });
        replies.push(out);
        if (name === "A001_C002.braw")
          t.time("mcp: import_media's refusal of a camera's raw file over MCP (dev build)", out.ms);
        t.check(
          `${name}: an error`,
          out.isError || out.payload?.ok === false,
          brief(out.text, 200),
        );
        t.check(
          `${name}: the words, exactly`,
          out.payload?.error === words,
          out.payload?.error ?? out.text,
        );
        t.check(
          `${name}: no way to a copy`,
          !OLD_WAY.test(String(out.text ?? "")),
          brief(out.text, 300),
        );
      }
      t.check(
        "the text file is not told to use an MP4",
        !String(replies[2].payload?.error ?? "").includes("Use MP4"),
        replies[2].payload?.error,
      );
      const u = await t.state.call("import_media", {
        source: { path: path.join(footage, "mcp", "two_unknown") },
      });
      replies.push(u);
      // The folder lists its files in the file system's order: either order of the two types is the same message.
      const unknownWords = (a, b) =>
        `no supported media files in directory 'two_unknown' (only the files directly inside it are looked at, not its subfolders). ${a} and ${b} files are not supported yet. ${USE} ArtDaddy imports ${ACCEPTED}.`;
      t.check(
        "the folder with an .mts and a .wmv: both types named, with what to use instead, exactly",
        [unknownWords(".mts", ".wmv"), unknownWords(".wmv", ".mts")].includes(u.payload?.error),
        u.payload?.error ?? u.text,
      );
      const n = await t.state.call("import_media", {
        source: { path: path.join(footage, "mcp", "no_ext_only") },
      });
      replies.push(n);
      t.check(
        "the folder holding only a file with no extension: nothing it takes, in the words it had before",
        n.payload?.error ===
          `no supported media files in directory 'no_ext_only' (only the files directly inside it are looked at, not its subfolders). ArtDaddy imports ${ACCEPTED}.`,
        n.payload?.error ?? n.text,
      );
      t.note(
        `the no-extension sentence ("Folders and files with no extension can't be brought in this way") was ${replies.some((r) => /no extension can't be brought in/.test(String(r.text ?? ""))) ? "" : "NOT "}in any reply`,
      );
      t.check(
        "no reply gives a way to a copy",
        !replies.some((r) => OLD_WAY.test(String(r.text ?? ""))),
        "",
      );
      t.check(
        "no reply carries a path",
        !replies.some((r) => /[A-Za-z]:[\\/]/.test(String(r.text ?? ""))),
        "",
      );
      t.check(
        "nothing entered the library",
        rows(t.state.id).length === before,
        JSON.stringify(
          rows(t.state.id)
            .slice(before)
            .map((r) => r.filename),
        ),
      );
      t.state.rowsBefore = rows(t.state.id).length;
    },
  },
  {
    name: "mcp-regressions",
    what: "import_media over MCP on the files that came in before: uuid_first.mp4 and .mp4 come in; footage and clip.mp4.backup are refused, as at b1281cb",
    async run(t) {
      const f = put(path.join("mcp", "regress"), {
        "uuid_first.mp4": uuidLed("mcp-uuid"),
        ".mp4": mp4With(51),
        footage: mp4With(52),
        "clip.mp4.backup": mp4With(53),
      });
      const results = {};
      for (const [name, file] of Object.entries(f))
        results[name] = await t.state.call("import_media", { source: { path: file } });
      for (const name of ["uuid_first.mp4", ".mp4"]) {
        const p = results[name].payload ?? {};
        t.check(
          `${name} comes in as a video`,
          p.ok === true && p.kind === "video" && p.filename === name,
          brief(results[name].text, 200),
        );
      }
      t.check(
        "footage is refused for having no extension, in the words it had before",
        results.footage.payload?.error ===
          `'footage' has no file extension, so its type can't be told. Give it one (for example clip.mp4) or set source.mimeType. ArtDaddy imports ${ACCEPTED}.`,
        results.footage.payload?.error ?? results.footage.text,
      );
      t.check(
        "clip.mp4.backup is refused, in the new words",
        results["clip.mp4.backup"].payload?.error ===
          `'clip.mp4.backup' can't be imported. .backup files are not supported yet. ${USE} Everything ArtDaddy imports: ${ACCEPTED}.`,
        results["clip.mp4.backup"].payload?.error ?? results["clip.mp4.backup"].text,
      );
      t.state.rowsBefore = rows(t.state.id).length;
    },
  },
];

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
    {
      cwd: root,
      stdio: "ignore",
      windowsHide: true,
    },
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

async function newProject(d) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(d, "File", "Close Project");
    await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
  }
  await openMenu(d, "File", "New Project…");
  const box = 'input[placeholder="Project name…"]';
  await d.waitFor(`!!document.querySelector(${JSON.stringify(box)})`);
  await d.click(box);
  await d.type(PROJECT);
  await d.clickText("Create", { sel: "button" });
  const id = await d.waitFor(
    "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
    120_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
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
  const state = { id: null, ipc: [], rowsBefore: 0, call: null };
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
    // The IPC watch starts once the project is open: listing and making projects asks the shell about every project
    // on the PC (hundreds of calls), and on 1 Dec 2026 the debugging connection stalled, then the page died, once a
    // run had sent some 2,500 of them through it.

    // An earlier run of this lane whose page died before its clean-up leaves its project and its entry in the shared
    // project list: remove them through the app, as that clean-up would have. Only this lane's own project ids.
    const listed = await app.d
      .eval(
        `import('/src/store/projects.ts').then(async ({ useProjects }) => {
          await useProjects.getState().refresh();
          return useProjects.getState().projects.map((p) => p.id);
        }, () => [])`,
      )
      .catch(() => []);
    const leftovers = (Array.isArray(listed) ? listed : []).filter((id) =>
      /^sweep_qa_unsupported_[0-9a-f]{6}$/.test(id),
    );
    if (leftovers.length) {
      report.leftoversRemoved = await removeProjects(app.d, leftovers);
      console.log(`removed this lane's leftovers: ${JSON.stringify(report.leftoversRemoved)}`);
    }

    state.id = await newProject(app.d);
    if (!/^sweep_/.test(state.id))
      throw new Error(`the project was made as ${state.id}, not a sweep_ project`);
    report.project = state.id;
    console.log(`project ${state.id} open`);
    await app.d.cdp.send("Network.enable");
    state.ipc = watchIpc(app.d);

    // MCP: only once Windows says this run's app holds the port.
    let door = null;
    const t0 = performance.now();
    while (performance.now() - t0 < 60_000 && door === null) {
      door = await doorAnswers();
      if (door === null) await sleep(200);
    }
    const port = verifyPort(app);
    const client = mcpClient({
      name: "artdaddy-qa-unsupported",
      version: "1.0.0",
      guard: () => portVerifiedFor !== null && portVerifiedFor === app.pid,
    });
    state.call = async (tool, args) => {
      if (!verifyPort(app).ours)
        throw new NotOurPort(`port ${MCP_PORT} is not held by this run's app (pid ${app.pid})`);
      const c0 = performance.now();
      const cur = await client.call("manage_project", { action: "current" });
      state.currentMs = performance.now() - c0;
      if (cur.payload?.active_id !== state.id)
        throw new Error(
          `the open project is not this run's (${cur.payload?.active_id ? "another" : "none"}): nothing sent`,
        );
      // Timed on the tool call alone, not the lane's own check of which project is open before it.
      const out = await (async () => {
        const t0 = performance.now();
        const answer = await client.call(tool, args);
        return { ...answer, ms: performance.now() - t0 };
      })();
      if (out.timedOut || out.status !== 200)
        throw new Error(`${tool}: ${out.error ?? `HTTP ${out.status}`}`);
      return out;
    };
    if (port.ours) {
      const init = await client.initialize();
      if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);
      const listed = await client.listTools();
      report.toolsListed = listed.tools.length;
      if (!listed.tools.some((tool) => tool.name === "import_media"))
        throw new Error("tools/list does not offer import_media");
    } else report.mcpNotOurs = port;

    for (const s of scenarios) {
      if (wanted.length && !wanted.some((f) => s.name.includes(f))) continue;
      if (s.name.startsWith("mcp") && !port.ours) {
        report.scenarios.push({
          name: s.name,
          what: s.what,
          status: "not run",
          notRun: `port ${MCP_PORT} held by ${port.holder}`,
        });
        continue;
      }
      await runScenario(s, app, state);
    }
  } finally {
    const closeAndRemove = async () => {
      // Removing a project lists every project on the PC again: no IPC watch through the debugging connection then.
      await app.d.cdp.send("Network.disable").catch(() => {});
      await app.d.key("Escape");
      if (await app.d.eval("location.pathname.startsWith('/p/')")) {
        await openMenu(app.d, "File", "Close Project");
        await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
      }
      report.projectsRemoved = await removeProjects(app.d, [state.id]);
    };
    try {
      if (state.id && app.running()) await closeAndRemove();
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    // The page can die before its clean-up (1 Dec 2026: "the page's renderer failed", then "CDP connection closed"):
    // start the app once more and remove the project through it, so neither the folder nor its entry in the shared
    // project list is left behind.
    if (state.id && existsSync(projectDir(state.id))) {
      try {
        await app.stop();
        await app.launch("clean-up launch");
        await closeAndRemove();
      } catch (e) {
        report.cleanupRetryError = String(e?.message ?? e);
      }
    }
    await app.stop();
    // What the app itself warned about (a page whose renderer failed, a file it could not find), for the receipt.
    report.appLogWarnings = readdirSync(runDir)
      .filter((f) => /^app-\d+\.log$/.test(f))
      .flatMap((f) =>
        readFileSync(path.join(runDir, f), "utf8")
          .split(/\r?\n/)
          .filter((l) => /\]\[(WARN|ERROR)\]/.test(l))
          .map((l) => `${f}: ${l}`),
      );
    for (const l of report.appLogWarnings.filter((x) => /renderer failed/.test(x)))
      console.log(`the app's page died: ${l}`);
    report.launches = app.launches;
    await page.close();
    standIn.close();
    report.standIn = standIn.lines().map((l) => l.replace(/^\S+ /, ""));
    report.paidRoutesCalled = report.standIn.filter((l) => /\s\/ai\//.test(l));
    report.signInRoutes = report.standIn.filter((l) => /\s\/auth\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectLeft = state.id && existsSync(projectDir(state.id)) ? state.id : null;
    report.portHolderAtEnd = portHolder();
    report.ipcCalls = state.ipc.length;
    writeFileSync(
      path.join(runDir, "ipc.json"),
      JSON.stringify(
        state.ipc.map((c) => ({ cmd: c.cmd, at: c.at, body: c.body.slice(0, 300) })),
        null,
        1,
      ),
    );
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
if (report.paidRoutesCalled?.length) {
  console.error(`a paid route was asked for: ${report.paidRoutesCalled.join("; ")}`);
  failed = true;
}
if (report.signInLink && report.signInLink.before !== report.signInLink.after) {
  console.error(
    `the artdaddy:// sign-in link changed: ${report.signInLink.before} -> ${report.signInLink.after}`,
  );
  failed = true;
}
if (report.projectLeft) {
  console.error(`project left behind: ${report.projectLeft}`);
  failed = true;
}
if (report.scenarios.some((s) => s.status === "fail")) failed = true;
process.exit(failed ? 1 : 0);

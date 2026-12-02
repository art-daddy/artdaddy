// The time readout and the frame on the stage in the REAL app: WebView2 drawing with this PC's graphics chip, an outside
// agent over MCP asking where the playhead is and cutting there, and a real export (art-daddy/artdaddy#96,
// art-daddy/backlog#341). The browser lane (e2e/ui/preview/readout.spec.ts) holds the same rules in Chromium and WebKit;
// this one runs them where people use the app, and the two things only the real app has.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/preview/readout.mjs [--label L] [filter]
//
// It reuses the MCP lane's app (../mcp/app.mjs: the shell built from THIS worktree under its own identity
// com.artdaddy.qa.mcp, its window titled as a test, its web view's storage in the run folder, the page served by Vite),
// the MCP lane's client (../mcp/client.mjs: free tools only, and no request before Windows says this run's app holds
// port 19787), the export lane's journey helpers and Save As hands (../export/journey.mjs, nativeDialog.ps1) and the
// shared stand-in server (scripts/qa/standInServer.mjs: 503 for everything but the build check, so nothing reaches a
// model or a vendor). It runs nothing if another program holds port 19787. Its project is named `sweep_qa-readout …`
// and removed through the app at the end; the footage is copied into the run folder.
//
// Scenarios (`filter` picks them by name, comma-separated):
//   webview-holds    The playhead left between two frames, as a Pause leaves it (the dev seam): the readout names the
//                    frame the stage shows, read from the stage's pixels (every frame of frames_30.mp4 carries its own
//                    number), and going to the time it names shows that frame again.
//   webview-pauses   Play, then a click on Pause, again and again: the same.
//   mcp-split        An outside agent asks get_timeline where the playhead is and splits there with split_clips: it is
//                    told the frame on the stage, and the saved timeline is cut there.
//   export-rendered  A real export (File > Export Video, Save As). Then Rendered with the exported file: the readout is the
//                    video's own time. The stage offers Rendered only when the saved chat names a finished video
//                    (`session.final_mp4`, which no build writes any more), so the run records whether the export
//                    offered it, then writes that line into the saved chat as a project made before the chat moved to
//                    the client has it.
//
// Output: reports/qa/preview/readout-<label>-<stamp>/report.json and the stage pictures. Exit code 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import {
  openExportDialog,
  openMenu,
  removeProjects,
  startExport,
  waitForEnd,
} from "../export/journey.mjs";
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
} from "../mcp/app.mjs";
import { doorAnswers, mcpClient, NotOurPort } from "../mcp/client.mjs";
import { projectsRoot } from "../webdriver.mjs";

const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : undefined;
};
const label = (option("label") ?? "run").replace(/[^a-z0-9-]/gi, "-");
const filter = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--")) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "preview", `readout-${label}-${stamp}`);
const footage = path.join(runDir, "footage");
mkdirSync(footage, { recursive: true });
const API_PORT = Number(process.env.ARTDADDY_QA_READOUT_API_PORT || 8396);
const FIXTURES = path.join(root, "e2e", "ui", "preview", "fixtures", "media");
const FPS = 30;
const OURS = /^sweep_qa_readout/;

const report = {
  lane: "e2e/desktop/preview/readout.mjs",
  label,
  started: new Date().toISOString(),
  filter,
  machine: { host: os.hostname(), cpus: os.cpus().length },
  build: {},
  scenarios: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const ffmpegExe = path.join(root, "src-tauri", "binaries", "ffmpeg-x86_64-pc-windows-msvc.exe");
const projectDir = (id) => path.join(projectsRoot(), id);
const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};
const savedTimeline = (id) => readJson(path.join(projectDir(id), "internals", "timeline.json"));
const spansOf = (doc, track = "v1") =>
  (doc?.tracks ?? [])
    .filter((t) => t.id === track)
    .flatMap((t) => t.clips ?? [])
    .map((c) => [c.timeline_in, c.timeline_out])
    .sort((a, b) => a[0] - b[0]);
/** A moment just past (+1) or just before (-1) the middle of frames f and f + 1, where a Pause leaves the playhead. */
const between = (f, side) => (f + 0.5 + side * 0.0015) / FPS;

// ---------------------------------------------------------------------------------------------------------------
// What the person sees, read over CDP.

let shotSeq = 0;
/** The number of the frame the stage shows (null: nothing drawn), from a picture of the stage's canvas: each of its
 *  5 x 2 cells averaged by the shipped ffmpeg. */
async function stageFrame(d) {
  const rect = await d.eval(`(() => {
    const tabs = document.querySelector('[role=tablist][aria-label="preview tabs"]');
    const c = tabs?.parentElement?.querySelector('canvas');
    if (!c) return null;
    const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  if (!rect || rect.width < 10) return undefined;
  const { data } = await d.cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...rect, scale: 1 },
  });
  const file = path.join(runDir, "shots", `stage-${String(++shotSeq).padStart(4, "0")}.png`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.from(data, "base64"));
  const r = spawnSync(
    ffmpegExe,
    [
      "-v",
      "error",
      "-i",
      file,
      "-vf",
      "scale=5:2:flags=area",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ],
    { maxBuffer: 1 << 16 },
  );
  const px = r.stdout;
  if (!px || px.length < 30) return undefined;
  let n = 0;
  for (let c = 0; c < 10; c++) {
    const level = (px[c * 3] + px[c * 3 + 1] + px[c * 3 + 2]) / 3;
    if (level < 40) return null;
    if (level > 175) n |= 1 << c;
  }
  return n;
}

/** The frame the stage settles on: the same reading for 400 ms and, when `allowed` is given, one of those. */
async function settled(d, what, allowed, ms = 20_000) {
  const t0 = Date.now();
  let last;
  let since = t0;
  while (Date.now() - t0 < ms) {
    const now = await stageFrame(d);
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= 400 && (!allowed || allowed.includes(now))) {
      return { frame: now, ms: since - t0 };
    }
    await sleep(60);
  }
  throw new Error(
    `${what}: the stage never settled on ${allowed ? JSON.stringify(allowed) : "one picture"} (last ${last})`,
  );
}

const holdAt = (d, s) =>
  d.eval(`(async () => { window.__artdaddyTest.editor.getState().setPlayhead(${Number(s)});
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return true; })()`);

/** Go a moment away first, then to `s`, so the picture the stage settles on was drawn for `s`. */
async function showAt(d, s, allowed, what) {
  await holdAt(d, s >= 1 ? s - 0.75 : s + 0.75);
  await settled(d, `${what} (away first)`);
  await holdAt(d, s);
  return settled(d, what, allowed);
}

const readout = (d) =>
  d.eval(`(() => { const t = [...document.querySelectorAll('span')].map((e) => (e.textContent ?? '').trim())
      .find((x) => /^\\d+\\.\\d\\ds \\/ \\d+\\.\\d\\ds$/.test(x)); return t ? Number(t.split('s')[0]) : null; })()`);
const heldAt = (d) => d.eval("window.__artdaddyTest.editor.getState().playhead");

/** Click a button of the stage's transport by its accessible name, with the page's own pointer events. */
async function transport(d, name) {
  const c =
    await d.waitFor(`(() => { const tabs = document.querySelector('[role=tablist][aria-label="preview tabs"]');
      const b = tabs?.parentElement?.querySelector('button[aria-label="${name}"]');
      if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await d.clickAtPoint(c.x, c.y);
}

// ---------------------------------------------------------------------------------------------------------------
// The project.

async function newProject(d, name) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(d, "File", "Close Project");
    await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
    await sleep(400);
  }
  await openMenu(d, "File", "New Project…");
  const box = 'input[placeholder="Project name…"]';
  await d.waitFor(`!!document.querySelector(${JSON.stringify(box)})`);
  await d.click(box);
  await d.type(name);
  await d.clickText("Create", { sel: "button" });
  const id = await d.waitFor(
    "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
    120_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  await sleep(800);
  return id;
}

async function openProject(d, name) {
  await d.key("Escape");
  await openMenu(d, "File", "Open Project…");
  await d.clickText(name, { sel: "button" });
  await d.waitFor("location.pathname.startsWith('/p/')", 60_000);
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  await sleep(800);
}

/** Import `files` through the library's input (copied into the project) and place each on v1, one after another,
 *  with the editor's own addClip. */
async function placeFiles(d, id, files) {
  const lib = () =>
    readJson(path.join(projectDir(id), "internals", "library.json"), { clips: [] }).clips ?? [];
  await d.setFiles('input[type=file][accept*="video"]', files);
  const end = Date.now() + 180_000;
  while (lib().length < files.length) {
    if (Date.now() > end) throw new Error(`import timed out: ${lib().length}/${files.length}`);
    await sleep(300);
  }
  let at = 0;
  for (const f of files) {
    const entry = lib().find((c) => c.filename === path.basename(f));
    if (!entry) throw new Error(`${path.basename(f)} is not in the library`);
    const r =
      await d.eval(`window.__artdaddyTest.editor.getState().addClip(${JSON.stringify(entry.path)}, "v1", ${at})
      .then(() => 'ok', (e) => 'threw: ' + String(e))`);
    if (r !== "ok") throw new Error(`addClip ${entry.filename}: ${r}`);
    const until = Date.now() + 30_000;
    let placed;
    while (!(placed = spansOf(savedTimeline(id)).find((s) => s[0] === at))) {
      if (Date.now() > until) throw new Error(`${entry.filename} never reached the saved timeline`);
      await sleep(200);
    }
    at = placed[1];
  }
  await d.key("Escape");
  await sleep(500);
  return savedTimeline(id);
}

// ---------------------------------------------------------------------------------------------------------------
// Checks and scenarios.

function context(s) {
  const result = { name: s.name, what: s.what, checks: [], notes: [], status: "pass" };
  return {
    result,
    check(label, ok, detail = "") {
      result.checks.push({ label, ok: !!ok, detail: String(detail ?? "") });
      console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail !== "" ? ` — ${detail}` : ""}`);
      return !!ok;
    },
    note(line) {
      result.notes.push(line);
      console.log(`  note ${typeof line === "string" ? line : JSON.stringify(line)}`);
    },
  };
}

const scenarios = [
  {
    name: "webview-holds",
    what: "Paused between two frames: the readout names the frame on the stage, and going to its time shows it again",
    async run(t, { d }) {
      for (const f of [0, 14, 29, 44, 59, 88])
        for (const side of [-1, 1]) {
          const at = between(f, side);
          const what = `paused at ${at.toFixed(5)} s`;
          const { frame: shown, ms } = await showAt(d, at, [f, f + 1], what);
          record(
            "preview: a seek between two frames to its picture, read by screenshots (dev build)",
            ms,
          );
          const reads = await readout(d);
          t.check(
            `${what}: the readout (${reads}s) names the frame on the stage (${shown})`,
            Math.round(reads * FPS) === shown,
          );
          const near = Math.round(reads * FPS);
          const { frame: again } = await showAt(
            d,
            reads,
            [near - 1, near, near + 1],
            `${what}, then at ${reads} s`,
          );
          t.check(
            `${what}: going to the ${reads} s it read shows frame ${shown} again`,
            again === shown,
            `showed ${again}`,
          );
          t.note({ at, reads, shown, again });
        }
    },
  },
  {
    name: "webview-pauses",
    what: "Play, then a click on Pause, again and again: the readout names the frame on the stage",
    async run(t, { d }) {
      for (const wait of [150, 1730, 420, 980, 1840, 300, 1270, 2050]) {
        await holdAt(d, 0);
        await sleep(300);
        await transport(d, "play");
        await d.waitFor(`!!document.querySelector('button[aria-label="pause"]')`, 10_000);
        await sleep(wait);
        await transport(d, "pause");
        await d.waitFor(`!!document.querySelector('button[aria-label="play"]')`, 10_000);
        const held = await heldAt(d);
        const what = `paused at ${held.toFixed(5)} s after ${wait} ms`;
        const { frame: shown } = await settled(d, what, [
          Math.floor(held * FPS),
          Math.ceil(held * FPS),
        ]);
        const reads = await readout(d);
        t.check(
          `${what}: the readout (${reads}s) names the frame on the stage (${shown})`,
          Math.round(reads * FPS) === shown,
        );
        t.note({ wait, held, reads, shown });
      }
    },
  },
  {
    name: "mcp-split",
    what: "An outside agent asks where the playhead is (get_timeline) and splits there (split_clips)",
    async run(t, { d, app, client, state }) {
      const holder = portHolder();
      if (holder !== app.pid)
        throw new NotOurPort(
          `port ${MCP_PORT} is held by ${holder ?? "nobody"}, not this run's app (pid ${app.pid})`,
        );
      const cur = await client.call("manage_project", { action: "current" });
      if (cur.payload?.active_id !== state.id)
        throw new Error(`the open project is not this run's: ${cur.text.slice(0, 200)}`);
      const before = savedTimeline(state.id);
      const a = (before.tracks ?? [])
        .find((tr) => tr.id === "v1")
        .clips.find((c) => c.timeline_in === 0);
      const at = between(44, 1);
      const { frame: shown } = await showAt(d, at, [44, 45], `paused at ${at.toFixed(5)} s`);
      const reads = await readout(d);
      t.check(
        `paused at ${at.toFixed(5)} s: the readout (${reads}s) names the frame on the stage (${shown})`,
        Math.round(reads * FPS) === shown,
      );
      const t0 = performance.now();
      const tl = await client.call("get_timeline", {});
      record(
        "mcp: get_timeline answered, with the lane's check of the port (dev build)",
        performance.now() - t0,
      );
      const told = tl.payload?.current_frame;
      t.check(
        `get_timeline tells the agent current_frame ${told}, the frame on the stage (${shown})`,
        told === shown,
        tl.payload?.current_timecode ?? tl.text.slice(0, 160),
      );
      const t1 = performance.now();
      const split = await client.call("split_clips", { splits: [{ clip_id: a.id, at: told }] });
      record(
        "mcp: split_clips answered, with the lane's check of the port (dev build)",
        performance.now() - t1,
      );
      t.check(
        "split_clips answered ok",
        !split.isError && split.payload?.ok !== false,
        split.text.slice(0, 200),
      );
      const end = Date.now() + 15_000;
      let after = savedTimeline(state.id);
      while (
        JSON.stringify(spansOf(after)) === JSON.stringify(spansOf(before)) &&
        Date.now() < end
      ) {
        await sleep(200);
        after = savedTimeline(state.id);
      }
      t.check(
        `the saved timeline is cut at frame ${shown}`,
        JSON.stringify(spansOf(after)) ===
          JSON.stringify([
            [0, shown],
            [shown, 90],
            [90, 180],
          ]),
        JSON.stringify(spansOf(after)),
      );
      t.note({ at, reads, shown, told, v1: spansOf(after) });
      // Put it back the way a person does.
      await d.key("Escape");
      await d.key("Control+z");
      const back = Date.now() + 15_000;
      while (
        JSON.stringify(spansOf(savedTimeline(state.id))) !== JSON.stringify(spansOf(before)) &&
        Date.now() < back
      )
        await sleep(200);
      t.check(
        "one Undo puts the clip back whole",
        JSON.stringify(spansOf(savedTimeline(state.id))) === JSON.stringify(spansOf(before)),
      );
    },
  },
  {
    name: "export-rendered",
    what: "A real export; is Rendered offered? Then Rendered with the exported file: the readout is the video's own time",
    async run(t, { d, app, state }) {
      const out = path.join(runDir, "export", "readout-qa.mp4");
      mkdirSync(path.dirname(out), { recursive: true });
      await openExportDialog(d);
      const t0 = performance.now();
      await startExport(d, app.pid, out);
      const end = await waitForEnd(d, { ms: 300_000 });
      record("export: a 6 s timeline to a finished mp4 (dev build)", performance.now() - t0);
      t.check(
        "the export ended Done",
        end.status === "Done",
        end.status ?? JSON.stringify(end).slice(0, 200),
      );
      t.check("the exported file is on disk", existsSync(out));
      await d.key("Escape");
      await sleep(800);
      const offered = await d.hasText("Rendered", "button");
      t.note(`after the export the stage ${offered ? "offers" : "does not offer"} Rendered`);
      report.renderedOfferedAfterExport = offered;
      // Rendered as a project made before the chat moved to the client has it: its saved chat names the finished video.
      await openMenu(d, "File", "Close Project");
      await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
      await sleep(600);
      mkdirSync(path.join(projectDir(state.id), "renderer"), { recursive: true });
      copyFileSync(out, path.join(projectDir(state.id), "renderer", "final.mp4"));
      writeFileSync(
        path.join(projectDir(state.id), "internals", "transcript.json"),
        JSON.stringify({
          version: 1,
          id: "qa-rendered",
          requests: [],
          provider_snapshot: null,
          session: {
            cost_usd: 0,
            input_tokens: 0,
            output_tokens: 0,
            reasoning_tokens: 0,
            approval_mode: "default",
            finished: true,
            pending: false,
            final_mp4: "renderer/final.mp4",
          },
        }),
      );
      await openProject(d, state.name);
      await d.clickText("Rendered", { sel: "button" });
      await d.waitFor(
        `(() => { const v = document.querySelector('[data-testid=preview-video]'); return !!v && v.readyState >= 2; })()`,
        30_000,
      );
      const clock = () =>
        d.eval(
          `(() => { const v = document.querySelector('[data-testid=preview-video]'); return { t: v.currentTime, seeking: v.seeking }; })()`,
        );
      for (const at of [1.9834, 0.9834, 2.4999, 4.4166]) {
        await holdAt(d, at);
        await d.waitFor(
          `(() => { const v = document.querySelector('[data-testid=preview-video]'); return !v.seeking && Math.abs(v.currentTime - ${at}) < 0.001; })()`,
          15_000,
        );
        await sleep(300);
        const { t: ct } = await clock();
        const reads = await readout(d);
        t.check(
          `Rendered, at ${at} s: the readout (${reads}s) is the video's own time (${ct.toFixed(4)})`,
          reads === Number(ct.toFixed(2)),
        );
        t.note({ at, ct, reads });
      }
      await holdAt(d, 0.2);
      await sleep(300);
      await transport(d, "play");
      await sleep(1100);
      await transport(d, "pause");
      await sleep(500);
      const { t: stopped } = await clock();
      const readsStopped = await readout(d);
      t.check(
        `Rendered, paused at ${stopped.toFixed(4)} s: the readout (${readsStopped}s) is the video's own time`,
        readsStopped === Number(stopped.toFixed(2)),
      );
      // Back to Live: the readout names the frame on the stage again.
      await d.clickText("Live", { sel: "button" });
      const at = between(59, 1);
      const { frame: shown } = await showAt(d, at, [59, 60], `Live again, at ${at.toFixed(5)} s`);
      const reads = await readout(d);
      t.check(
        `Live again, at ${at.toFixed(5)} s: the readout (${reads}s) names the frame on the stage (${shown})`,
        Math.round(reads * FPS) === shown,
      );
    },
  },
];

async function runScenario(s, ctx) {
  const t = context(s);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    await s.run(t, ctx);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    if (e instanceof NotOurPort) t.result.notRun = e.message;
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await ctx.d?.screenshot(path.join(runDir, `${s.name}-error.png`)).catch(() => {});
  }
  t.result.ms = Math.round(performance.now() - began);
  t.result.status = t.result.notRun
    ? "not run"
    : t.result.error || t.result.checks.some((c) => !c.ok)
      ? "fail"
      : "pass";
  report.scenarios.push(t.result);
  console.log(`  ${t.result.status.toUpperCase()} (${(t.result.ms / 1000).toFixed(1)} s)`);
}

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

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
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
    identifier: IDENTIFIER,
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
  };
  const standIn = await startStandIn();
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  const state = { id: null, name: `sweep_qa-readout ${label}` };
  let client = null;
  try {
    const boot = await app.launch("first launch");
    record("preview readout: launch to the menu bar (dev build)", boot.ms);
    const d = app.d;
    report.build.version = await d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')");
    report.build.identifierReported = await d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.pid = app.pid;
    report.build.commandLine = processCommandLine(app.pid);
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : " (+ uncommitted)"} · v${report.build.version} · pid ${app.pid} · ${runDir}`,
    );
    const t0 = performance.now();
    while (
      performance.now() - t0 < 60_000 &&
      !((await doorAnswers()) !== null && portHolder() === app.pid)
    )
      await sleep(250);
    report.mcpDoorOurs = portHolder() === app.pid;
    client = mcpClient({
      name: "artdaddy-qa-readout",
      version: "1.0.0",
      guard: () => report.mcpDoorOurs && portHolder() === app.pid,
    });
    if (report.mcpDoorOurs) report.mcpInitialize = (await client.initialize()).status;

    for (const f of ["frames_30.mp4", "frames_25.mp4"])
      copyFileSync(path.join(FIXTURES, f), path.join(footage, f));
    // What an interrupted earlier run of this lane left: its own projects only, removed through the app.
    const leftovers =
      (await d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id));
          }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) report.leftoversRemoved = await removeProjects(d, leftovers);
    state.id = await newProject(d, state.name);
    report.projectId = state.id;
    if (!OURS.test(state.id)) throw new Error(`unexpected project id ${state.id}`);
    const doc = await placeFiles(d, state.id, [
      path.join(footage, "frames_30.mp4"),
      path.join(footage, "frames_25.mp4"),
    ]);
    report.project = { id: state.id, canvas: doc.canvas, v1: spansOf(doc) };
    if (Number(doc.canvas?.fps) !== FPS)
      throw new Error(`the project is at ${doc.canvas?.fps} fps, not ${FPS}`);
    await holdAt(d, 0);
    await settled(d, "the first true picture", [0], 60_000);

    const wanted = filter
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    for (const s of scenarios)
      if (!wanted.length || wanted.some((w) => s.name.includes(w)))
        await runScenario(s, { d, app, client, state });
  } finally {
    try {
      if (state.id && app.running()) {
        await app.d.key("Escape");
        if (await app.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(app.d, "File", "Close Project");
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        report.projectsRemoved = await removeProjects(app.d, [state.id]);
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    report.launches = app.launches;
    await page.close();
    standIn.close();
    report.standIn = standIn.lines().map((l) => l.replace(/^\S+ /, ""));
    report.paidRoutesCalled = report.standIn.filter((l) => /\s\/ai\/|\/inference/.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectLeft = state.id ? existsSync(projectDir(state.id)) : false;
    report.portHolderAtEnd = portHolder();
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
  console.error(`project left behind: ${report.projectId}`);
  failed = true;
}
if (report.scenarios.some((s) => s.status === "fail")) failed = true;
process.exit(failed ? 1 : 0);

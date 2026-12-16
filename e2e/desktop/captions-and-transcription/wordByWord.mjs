// Word-by-word captions in the REAL app (art-daddy/backlog#467), driven the way an outside agent drives it: MCP from
// another program, replaying the calls a real model made in the 0.30.1 release batch (caption_word_by_word, gpt-6-luna
// r1: one caption, one run, the word-reveal preset) and the same words written one per item.
//
// For each caption it judges what a person gets, never a reply on its own: the saved project
// (internals/timeline.json), the app's own preview (the stage's pixels in the app's web view, the playhead stepped onto
// the middle of each word with the keys, as a person does), the file the app's export makes (frames decoded by the
// shipped ffmpeg) and what inspect_timeline shows the agent. Each word must add ink where there was none, and nothing
// drawn before may go. The browser half is e2e/ui/captions-and-transcription/wordByWord.spec.ts and the export half of
// the export suite is src/tools/captionsWordByWord.e2e.ts; this lane checks the same through the real door, the Rust
// shell and the app's own export.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/captions-and-transcription/wordByWord.mjs [--label L]
//
// What a run needs and does, as the MCP lane does (../mcp/README.md): the real-app slot of the lab PC; port 19787 free
// when it starts, and every request sent only after Windows said this run's app holds it; the shell built under the MCP
// lane's identity (../mcp/app.mjs, window "ArtDaddy QA (test): MCP lane"); the shared stand-in server (503 for
// everything but the build check, never 401 on a sign-in route). Only free, local tools are called (client.mjs refuses
// the rest). It creates projects named `sweep_qa-b467 …` only, checks before every edit that one of them is open, and
// removes them through the app at the end (and what an interrupted earlier run left). The projects folder is the
// owner's: the run fails if the project list's active project is not the one it found.
//
// Output: reports/qa/captions/wordbyword-<label>-<stamp>/ (report.json, the stage pictures, the exported files and
// inspect_timeline's frames). Exit code 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { openMenu, projectDir, removeProjects } from "../export/journey.mjs";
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
const at = argv.indexOf("--label");
const label = (at >= 0 ? argv[at + 1] : "run").replace(/[^a-z0-9-]/gi, "-");
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "captions", `wordbyword-${label}-${stamp}`);
mkdirSync(runDir, { recursive: true });
const API_PORT = Number(process.env.ARTDADDY_QA_WORDS_API_PORT || 8393);
const OURS = /^sweep_qa_b467_/;
const FPS = 30;
const LIKE = "Like and subscribe!";
/** The middle of each word's third of a 150-frame caption. */
const WORD_FRAMES = [25, 75, 125];
const FFMPEG = path.join(root, "src-tauri", "binaries", "ffmpeg-x86_64-pc-windows-msvc.exe");

const CASES = [
  {
    name: "one-run",
    what: "one caption, one run, the word-reveal preset (gpt-6-luna r1 of the 0.30.1 release batch)",
    content: [{ text: LIKE }],
  },
  {
    name: "per-word",
    what: "the same words written one per item (unchanged by the fix)",
    content: [{ text: "Like" }, { text: "and" }, { text: "subscribe!" }],
  },
];

const report = {
  lane: "e2e/desktop/captions-and-transcription/wordByWord.mjs",
  label,
  started: new Date().toISOString(),
  machine: { host: os.hostname(), cpus: os.cpus().length },
  build: {},
  cases: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const brief = (v, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};

// ---------------------------------------------------------------------------------------------------------------
// Pictures: any image, read by the shipped ffmpeg as gray at a fixed size, and what one picture gains on another.

const LOOK = { w: 270, h: 480 };

/** `file` (png, jpg or a frame of an mp4) as gray pixels at LOOK's size; `vf` picks a frame first. */
function grayOf(file, { frame } = {}) {
  const out = path.join(runDir, `gray-${process.pid}-${Math.random().toString(36).slice(2)}.raw`);
  const pick =
    frame === undefined ? [] : ["-vf", `select=eq(n\\,${frame}),scale=${LOOK.w}:${LOOK.h}`];
  const scale = frame === undefined ? ["-vf", `scale=${LOOK.w}:${LOOK.h}`] : [];
  const r = spawnSync(
    FFMPEG,
    [
      "-v",
      "error",
      "-y",
      "-i",
      file,
      ...pick,
      ...scale,
      "-frames:v",
      "1",
      "-fps_mode",
      "passthrough",
    ].concat(["-f", "rawvideo", "-pix_fmt", "gray", out]),
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`ffmpeg could not read ${file}: ${brief(r.stderr, 300)}`);
  const px = new Uint8Array(readFileSync(out));
  rmSync(out, { force: true });
  if (px.length !== LOOK.w * LOOK.h)
    throw new Error(`${file}: ${px.length} bytes, not ${LOOK.w * LOOK.h}`);
  return px;
}

const inkOf = (px) => px.reduce((n, v) => n + (v > 128 ? 1 : 0), 0);

function compare(a, b) {
  let [gained, lost] = [0, 0];
  for (let p = 0; p < a.length; p++) {
    if (a[p] < 60 && b[p] > 160) gained++;
    if (a[p] > 160 && b[p] < 60) lost++;
  }
  return { gained, lost };
}

/** The words arrive one by one: the first shows, each next adds ink where there was none, nothing drawn goes. */
function wordByWord(pictures) {
  const steps = pictures.slice(1).map((p, k) => compare(pictures[k], p));
  const ok = inkOf(pictures[0]) > 20 && steps.every((s) => s.gained > 15 && s.lost <= 8);
  return { ok, ink: pictures.map(inkOf), steps };
}

// ---------------------------------------------------------------------------------------------------------------
// The stand-in server and the project list.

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

/** The `activeProjectId` of the project list, so a run can say whether it left it as it found it. */
function registryActive() {
  try {
    return (
      JSON.parse(readFileSync(path.join(path.dirname(projectsRoot()), "projects.json"), "utf8"))
        .activeProjectId ?? null
    );
  } catch {
    return undefined;
  }
}

let portVerifiedFor = null;
function verifyPort(app) {
  const holder = portHolder();
  portVerifiedFor = holder !== null && holder === app.pid ? app.pid : null;
  return { ours: portVerifiedFor !== null, holder };
}

// ---------------------------------------------------------------------------------------------------------------
// The person at the app: the stage, the ruler and the step keys.

const STAGE_CANVAS = `document.querySelector('[role=tablist][aria-label="preview tabs"]')?.parentElement?.querySelector('canvas')`;
const READOUT = `(() => { const s = [...document.querySelectorAll('span')].map((e) => (e.textContent ?? '').trim()).find((t) => /^\\d+\\.\\d\\ds \\/ \\d+\\.\\d\\ds$/.test(t)); return s ? Number(s.split('s')[0]) : null; })()`;

/** The stage as the screen shows it, saved as `file`. */
async function stageShot(app, file) {
  const r = await app.d
    .eval(`(() => { const c = ${STAGE_CANVAS}; if (!c) return null; const b = c.getBoundingClientRect();
    return { x: b.x, y: b.y, width: b.width, height: b.height }; })()`);
  if (!r || r.width < 10) throw new Error("the stage's canvas is not on screen");
  const { data } = await app.d.cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...r, scale: 1 },
  });
  writeFileSync(file, Buffer.from(data, "base64"));
  return grayOf(file);
}

/** Put the playhead on `frame` as a person does (a click on the ruler, Home, Shift+Right for five frames), wait for
 *  the stage to settle, and keep its picture. Returns the picture and the wait from the last key. */
async function stageAt(app, frame, file) {
  const ruler = await app.d
    .eval(`(() => { const e = document.querySelector('[role=slider][aria-label="timeline scrubber"]');
    if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + 4, y: b.y + b.height / 2 }; })()`);
  if (!ruler) throw new Error("the timeline's ruler is not on screen");
  await app.d.clickAtPoint(ruler.x, ruler.y);
  await app.d.key("Home");
  await app.d.waitFor(`${READOUT} === 0`, 10_000);
  for (let i = 0; i < Math.floor(frame / 5); i++) await app.d.key("Shift+ArrowRight");
  for (let i = 0; i < frame % 5; i++) await app.d.key("ArrowRight");
  const t0 = performance.now();
  await app.d.waitFor(`Math.abs(${READOUT} - ${frame / FPS}) < 0.02`, 10_000);
  let last = await stageShot(app, file);
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const now = await stageShot(app, file);
    const d = compare(last, now);
    last = now;
    if (d.gained + d.lost <= 2) break;
  }
  return { picture: last, ms: Math.round(performance.now() - t0) };
}

// ---------------------------------------------------------------------------------------------------------------
// One caption, judged four ways.

async function runCase(c, app, client, state) {
  const result = { name: c.name, what: c.what, checks: [], notes: [] };
  const check = (what, ok, detail = "") => {
    result.checks.push({ what, ok: !!ok, detail });
    console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
  };
  const call = async (tool, args) => {
    if (!verifyPort(app).ours)
      throw new NotOurPort("the MCP port is not this run's app's: nothing sent");
    if (tool !== "manage_project") {
      const cur = await client.call("manage_project", { action: "current" });
      if (!OURS.test(String(cur.payload?.active_id ?? "")))
        throw new Error(
          `the open project is not one of this run's (${cur.payload?.active_id ? "another" : "none"}): nothing sent`,
        );
    }
    return client.call(tool, args);
  };
  console.log(`\n▶ ${c.name}: ${c.what}`);
  try {
    const made = await call("manage_project", {
      action: "create",
      name: `sweep_qa-b467 ${c.name}`,
    });
    const id = made.payload?.created;
    if (id) state.created.push(id);
    if (!id || !OURS.test(id) || made.isError)
      throw new Error(`manage_project create answered: ${brief(made.text)}`);
    const cur = await call("manage_project", { action: "current" });
    if (cur.payload?.active_id !== id)
      throw new Error("the project just created is not the one open");

    // The assistant's call, replayed.
    const added = await call("add_text_clips", {
      entries: [
        {
          timeline_in: 0,
          timeline_out: 150,
          content: c.content,
          animation: { preset: "word-reveal" },
        },
      ],
    });
    const clipId = added.payload?.created?.[0]?.clip_id;
    check("add_text_clips answered ok", !added.isError && clipId, brief(added.text, 200));

    // The saved project: the words as written.
    await app.d
      .eval(
        `import('/src/project/openDocuments.ts').then(async (m) => { const d = m.openDocumentById(${JSON.stringify(id)});
      if (d) await d.autosave.flush(); return true; }, () => false)`,
      )
      .catch(() => false);
    const saved = JSON.parse(
      readFileSync(path.join(projectDir(id), "internals", "timeline.json"), "utf8"),
    );
    const clip = (saved.tracks ?? []).flatMap((t) => t.clips ?? []).find((x) => x.id === clipId);
    check(
      "the saved caption holds the words as written",
      JSON.stringify(clip?.content) === JSON.stringify(c.content),
      brief(clip?.content, 200),
    );

    // The preview, as a person sees it.
    await app.d.waitFor(`!!${STAGE_CANVAS}`, 20_000);
    const stage = [];
    for (const frame of WORD_FRAMES) {
      const shot = await stageAt(app, frame, path.join(runDir, `${c.name}-stage@f${frame}.png`));
      record(
        `captions: a step onto a word-by-word caption to its picture on the stage (dev build)`,
        shot.ms,
      );
      stage.push(shot.picture);
    }
    const preview = wordByWord(stage);
    result.preview = preview;
    check("the preview shows the words one by one", preview.ok, JSON.stringify(preview));

    // The export, through the app's own export tool.
    const file = path.join(runDir, `${c.name}.mp4`);
    const t0 = performance.now();
    const ex = await call("export", { output_path: file });
    const jobId = ex.payload?.job_id;
    check("export answered with a job", !ex.isError && jobId, brief(ex.text, 300));
    let state2 = null;
    const end = performance.now() + 300_000;
    while (jobId && performance.now() < end) {
      const l = await call("manage_exports", { action: "list", job_id: jobId, wait_seconds: 30 });
      const row = (l.payload?.exports ?? []).find((x) => x.job_id === jobId);
      state2 = row?.state ?? null;
      if (["done", "failed", "cancelled", "declined"].includes(state2)) break;
    }
    const exportMs = Math.round(performance.now() - t0);
    record(
      "captions: export of a 5 s word-by-word caption over MCP to a finished mp4 (dev build)",
      exportMs,
    );
    check(
      "the export finished",
      state2 === "done" && existsSync(file),
      `${state2} in ${exportMs} ms`,
    );
    if (existsSync(file)) {
      const frames = WORD_FRAMES.map((f) => grayOf(file, { frame: f }));
      const exported = wordByWord(frames);
      result.export = exported;
      check("the exported file shows the words one by one", exported.ok, JSON.stringify(exported));
    }

    // What inspect_timeline shows the agent at each word.
    const looks = [];
    for (const frame of WORD_FRAMES) {
      const r = await call("inspect_timeline", { start_frame: frame });
      const image = (r.json?.result?.content ?? []).find((x) => x.type === "image");
      if (!image) {
        check(`inspect_timeline at ${frame} attached a frame`, false, brief(r.text, 200));
        continue;
      }
      const jpg = path.join(
        runDir,
        `${c.name}-inspect@f${frame}.${image.mimeType === "image/png" ? "png" : "jpg"}`,
      );
      writeFileSync(jpg, Buffer.from(image.data, "base64"));
      looks.push(grayOf(jpg));
    }
    if (looks.length === WORD_FRAMES.length) {
      const seen = wordByWord(looks);
      result.inspect = seen;
      check("inspect_timeline's frames show the words one by one", seen.ok, JSON.stringify(seen));
    }
  } catch (e) {
    result.error = String(e?.stack ?? e);
    if (e instanceof NotOurPort) result.notRun = e.message;
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await app.d?.screenshot(path.join(runDir, `${c.name}-error.png`)).catch(() => {});
  }
  result.status = result.notRun
    ? "not run"
    : result.error || result.checks.some((x) => !x.ok)
      ? "fail"
      : "pass";
  report.cases.push(result);
  console.log(`  ${result.status.toUpperCase()}`);
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
  report.othersAtStart = artdaddyProcesses();
  const holderAtStart = portHolder();
  if (holderAtStart !== null)
    throw new Error(
      `port ${MCP_PORT} is held by pid ${holderAtStart} (${processCommandLine(holderAtStart).slice(0, 160)}): nothing run`,
    );

  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registryActive();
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
  const state = { created: [] };
  try {
    if (portHolder() !== null)
      throw new Error(`port ${MCP_PORT} was taken while the shell was built: nothing run`);
    const boot = await app.launch("first launch");
    record("captions word-by-word lane: launch to the menu bar (dev build)", boot.ms);
    const t0 = performance.now();
    while (performance.now() - t0 < 60_000 && (await doorAnswers()) === null) await sleep(100);
    report.build.version = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version')",
    );
    report.build.identifierReported = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.commandLine = processCommandLine(app.pid);
    report.build.pid = app.pid;
    report.build.appStartMs = boot.ms;
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    if (!verifyPort(app).ours) throw new NotOurPort(`port ${MCP_PORT} is not this run's app's`);
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : " (uncommitted changes)"} · v${report.build.version} · ${shell.exe}; app up in ${boot.ms} ms (pid ${app.pid}); run folder ${runDir}`,
    );

    const client = mcpClient({
      name: "artdaddy-qa-wordbyword",
      version: "1.0.0",
      guard: () => portVerifiedFor !== null && portVerifiedFor === app.pid,
    });
    const init = await client.initialize();
    if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);

    // What an interrupted earlier run of this lane left: its own projects only, removed through the app.
    const leftovers =
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id));
          }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) report.leftoversRemoved = await removeProjects(app.d, leftovers);

    for (const c of CASES) await runCase(c, app, client, state);
  } finally {
    try {
      if (state.created.length) {
        if (app.running() && !(await app.pageAlive())) app.kill();
        if (!app.running()) await app.launch("clean-up");
        await app.d.key("Escape");
        if (await app.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(app.d, "File", "Close Project");
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        report.projectsRemoved = await removeProjects(app.d, state.created);
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    report.launches = app.launches;
    await page.close();
    standIn.close();
    report.standIn = standIn.lines().map((l) => l.replace(/^\S+ /, ""));
    report.paidRoutesCalled = report.standIn.filter((l) => /\s\/ai\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { unchanged: signInLinkTarget() === linkBefore };
    report.projectListActiveUnchanged = registryActive() === activeBefore;
    report.projectsLeft = state.created.filter((id) => existsSync(projectDir(id)));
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
const bad =
  failed ||
  report.cases.some((c) => c.status !== "pass") ||
  report.paidRoutesCalled?.length ||
  report.projectListActiveUnchanged === false ||
  report.projectsLeft?.length;
console.log(
  `\n${report.cases.map((c) => `${c.name}: ${c.status}`).join(", ") || "no case ran"}; the project list's active project ${report.projectListActiveUnchanged ? "unchanged" : "CHANGED"}; projects left ${JSON.stringify(report.projectsLeft ?? [])}; paid routes ${report.paidRoutesCalled?.length ?? 0}`,
);
console.log(`report: ${path.join(runDir, "report.json")}`);
process.exit(bad ? 1 : 0);

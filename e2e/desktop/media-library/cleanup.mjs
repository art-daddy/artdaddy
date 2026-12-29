// The close-time cleanup in the REAL app, when a project file is damaged (art-daddy/backlog#26 and #95): a person opens
// a project whose `library.json` was cut short, sees the notice, closes it, and every media file is still on disk; a
// healthy twin cleans up as before; once the damaged copy is gone and the catalog reads again, the cleanup removes
// exactly what the twin's did. Also a damaged put-away chat kept aside, and the library deletes an outside agent makes
// over MCP (an unused item, a folder with its contents, a rescan's duplicate) in a healthy and in a damaged project.
// Judged on the screen (the notice) and on disk (the project's `library/` and `internals/` folders), with the opens
// and closes timed against the healthy twin's.
//
//   python <wiki>/scripts/dispatch.py slot heavy --item <item> -- node e2e/desktop/media-library/cleanup.mjs --build-only
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/media-library/cleanup.mjs [catalog] [chat] [ops]
//
// The first builds the shell (a heavy step); the second runs the scenarios, all three groups unless some are named.
//
// The app is built from THIS worktree under its own identity (`com.artdaddy.qa.cleanup`, its own link scheme, the
// window titled "ArtDaddy QA (test): cleanup lane"), its web view keeps its storage in the run folder, and its page
// is served by Vite from this worktree. The server is the shared stand-in (scripts/qa/standInServer.mjs: the build
// check, 503 for everything else, never 401 on a sign-in route), so nothing reaches a model or a vendor. Projects are
// named `sweep_qa-cleanup …` (the app shares the PC's projects folder) and removed through the app at the end; the
// footage is copied from the browser lanes' fixtures into the run folder.
//
// While it runs the app holds the MCP port 19787: the lane refuses to start if anything else holds it, and every MCP
// request waits until Windows says the port belongs to this run's app (qa rule 7). Only `library_op` and
// `manage_project` are called, and only on this run's own open `sweep_qa-cleanup` project.
//
// The Sentry reports: the dev build never sends one (src/observability/sentry.ts turns itself off under Vite), so the
// lane serves the page its own `sentry.ts` with one change, over CDP's Fetch domain: `captureError` first writes what
// it was given (the error's name, message and stack, and the context after the module's own scrub) into
// `window.__qaSentry`, then does what it always does. That is everything a report would carry about the error.
//
// Output: reports/qa/cleanup/run-<stamp>/ (report.json with every check, time, report and request; the projects'
// file lists before and after each close). Exit code 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { connectPage } from "../export/cdp.mjs";
import { openMenu, removeProjects } from "../export/journey.mjs";
import { mcpClient } from "../mcp/client.mjs";
import {
  artdaddyProcesses,
  portHolder,
  processCommandLine,
  signInLinkTarget,
} from "../mcp/app.mjs";
import { projectsRoot, root } from "../webdriver.mjs";
import { noFileWatcher } from "../../../scripts/qa/exporterVite.mjs";

const IDENTIFIER = "com.artdaddy.qa.cleanup";
const LINK_SCHEME = "artdaddy-qa-cleanup";
const WINDOW_TITLE = "ArtDaddy QA (test): cleanup lane";
const PAGE_PORT = Number(process.env.ARTDADDY_QA_CLEANUP_PAGE_PORT || 5393);
const CDP_PORT = Number(process.env.ARTDADDY_QA_CLEANUP_CDP_PORT || 9393);
const API_PORT = Number(process.env.ARTDADDY_QA_CLEANUP_API_PORT || 8793);
const PREFIX = "sweep_qa-cleanup";
const ID_PREFIX = "sweep_qa_cleanup_";

const GROUPS = ["catalog", "chat", "ops"];
const asked = process.argv.slice(2).filter((a) => GROUPS.includes(a));
const runs = (group) => !asked.length || asked.includes(group);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "cleanup", `run-${stamp}`);
const footage = path.join(runDir, "footage");
mkdirSync(footage, { recursive: true });

const FIX = (...p) => path.join(root, "e2e", "ui", ...p);
const MEDIA = {
  A: FIX("media-library", "fixtures", "media", "rgb_3s.mp4"),
  B: FIX("timeline-editing", "fixtures", "media", "bars_2s.mp4"),
  O: FIX("timeline-editing", "fixtures", "media", "talk_2s.mp4"),
  X: FIX("generation", "fixtures", "media", "four_seconds.mp4"),
  E: FIX("agent-and-models", "fixtures", "media", "two_seconds.mp4"),
  F: FIX("fixtures", "parity", "clip_a.mp4"),
  G: FIX("fixtures", "parity", "clip_b.mp4"),
  K: FIX("fixtures", "parity", "detail.mp4"),
  M: FIX("fixtures", "stream", "ten_frames.mp4"),
};

const report = {
  lane: "e2e/desktop/media-library/cleanup.mjs",
  groups: asked.length ? asked : GROUPS,
  started: new Date().toISOString(),
  build: {},
  checks: [],
  times: [],
  projects: {},
  sentry: [],
  notes: [],
};
let failed = 0;

function check(label, ok, detail = "") {
  report.checks.push({ label, ok: !!ok, detail: String(detail ?? "") });
  if (!ok) failed += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail !== "" ? ` — ${detail}` : ""}`);
  return !!ok;
}

function note(text) {
  report.notes.push(text);
  console.log(`  note ${text}`);
}

function time(scenario, ms) {
  report.times.push({ scenario, ms: Math.round(ms) });
  record(scenario, ms);
}

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const projectDir = (id) => path.join(projectsRoot(), id);
const rows = (id) =>
  readJson(path.join(projectDir(id), "internals", "library.json"), { clips: [] }).clips ?? [];

/** `media_` and the first 12 hex digits of the file's SHA-256: the id the app gives these bytes. */
const contentId = (file) =>
  `media_${createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12)}`;

/** Every file under a project folder, by its path relative to the folder (forward slashes), with its size. */
function listFiles(dir) {
  const out = new Map();
  const walk = (abs, rel) => {
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const a = path.join(abs, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(a, r);
      else {
        try {
          out.set(r, statSync(a).size);
        } catch {
          /* gone while listing */
        }
      }
    }
  };
  walk(dir, "");
  return out;
}

/** A file the app writes as scratch or a lock: its coming and going is not the cleanup's. */
const scratch = (rel) =>
  /(^|\/)\.lock$/.test(rel) || /\.tmp(?:-[a-z0-9]+)?(?:\.[a-z0-9]+)?$/i.test(rel);
/** The project's media and derived files: what the cleanup may delete. */
const mediaOrCache = (rel) => rel.startsWith("library/") || rel.startsWith("internals/cache/");

function removedSince(before, after, keep = mediaOrCache) {
  return [...before.keys()].filter((k) => keep(k) && !scratch(k) && !after.has(k)).sort();
}

function snapshot(label, id) {
  const files = listFiles(projectDir(id));
  const entry = (report.projects[id] ??= { snapshots: {} });
  entry.snapshots[label] = Object.fromEntries([...files.entries()].sort());
  return files;
}

/** Cut a file to half its length, as a crash or a full disk mid-write leaves it. */
function cutShort(file) {
  const size = statSync(file).size;
  truncateSync(file, Math.floor(size / 2));
  return { from: size, to: Math.floor(size / 2) };
}

// ---------------------------------------------------------------------------------------------------------------
// The app under its own identity

function shippedWindow() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  return conf.app.windows[0];
}

function tauriConfig() {
  return {
    identifier: IDENTIFIER,
    build: {
      devUrl: `http://127.0.0.1:${PAGE_PORT}`,
      beforeDevCommand: "",
      beforeBuildCommand: "",
    },
    // A merge patch replaces a list whole, so the shipped window is copied and only its title changes.
    app: { windows: [{ ...shippedWindow(), title: WINDOW_TITLE }] },
    plugins: { "deep-link": { desktop: { schemes: [LINK_SCHEME] } } },
  };
}

function exePath() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const name = conf.mainBinaryName || conf.productName;
  const target = process.env.CARGO_TARGET_DIR || path.join(root, "src-tauri", "target");
  return path.join(target, "debug", process.platform === "win32" ? `${name}.exe` : name);
}

/** No model key may reach the app or anything it starts: an AI request must fail, never bill. */
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(key)) delete env[key];
  return { ...env, ...extra };
}

/** Compile the shell with this lane's identity (what `tauri dev` runs). Seconds when nothing changed. */
function buildShell(log) {
  const t0 = performance.now();
  const r = spawnSync(
    "cargo",
    ["build", "--manifest-path", path.join(root, "src-tauri", "Cargo.toml")],
    {
      cwd: root,
      env: cleanEnv({ TAURI_CONFIG: JSON.stringify(tauriConfig()) }),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  writeFileSync(log, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  if (r.status !== 0) throw new Error(`cargo build failed (${r.status}); see ${log}`);
  return {
    ms: Math.round(performance.now() - t0),
    exe: exePath(),
    builtAt: statSync(exePath()).mtime.toISOString(),
  };
}

/** The shared stand-in server, as a child process logging each request (method, path, status; no bodies). */
async function startStandIn() {
  const log = path.join(runDir, "standin.log");
  const child = spawn(
    process.execPath,
    [
      path.join(root, "scripts", "qa", "standInServer.mjs"),
      "--port",
      String(API_PORT),
      "--log",
      log,
    ],
    { cwd: root, env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let said = "";
  child.stdout.on("data", (d) => (said += d));
  child.stderr.on("data", (d) => (said += d));
  const end = Date.now() + 15_000;
  while (!said.includes("QA stand-in service on")) {
    if (child.exitCode !== null || Date.now() > end)
      throw new Error(`the stand-in server did not start: ${said.slice(0, 300)}`);
    await sleep(100);
  }
  return {
    url: `http://127.0.0.1:${API_PORT}`,
    log,
    pid: child.pid,
    stop: () => {
      if (child.exitCode === null) child.kill();
    },
  };
}

/** The page's server: this worktree's source, no hot reload, the API on the stand-in, the sign-in bypass. */
async function startPage(apiBase) {
  Object.assign(process.env, {
    VITE_API_BASE_URL: apiBase,
    VITE_E2E_AUTH_BYPASS: "1",
    VITE_SENTRY_DSN: "",
  });
  const { createServer } = await import("vite");
  const server = await createServer({
    root,
    configFile: path.join(root, "vite.config.ts"),
    mode: "development",
    logLevel: "warn",
    plugins: [noFileWatcher()],
    server: { host: "127.0.0.1", port: PAGE_PORT, strictPort: true, hmr: false, ws: false },
  });
  await server.listen();
  return server;
}

/** The web view's arguments: the app's own (tauri.conf.json; the variable below replaces them, so they are passed
 *  again), the debugging port, and no background throttling, so a window behind another one times as the window a
 *  person is looking at does (the timed desktop lanes run with the same three switches: webdriver.mjs). */
function browserArgs() {
  return [
    ...(shippedWindow().additionalBrowserArgs ?? "").split(/\s+/).filter(Boolean),
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    `--remote-debugging-port=${CDP_PORT}`,
  ].join(" ");
}

class App {
  constructor() {
    this.webviewDir = path.join(runDir, "webview");
    this.child = null;
    this.d = null;
    this.launches = [];
    this.console = [];
    mkdirSync(this.webviewDir, { recursive: true });
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  running() {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  async launch(label) {
    if (this.running()) throw new Error("the app is already running");
    const t0 = performance.now();
    const log = path.join(runDir, `app-${this.launches.length + 1}.log`);
    const child = spawn(exePath(), [], {
      cwd: root,
      env: cleanEnv({
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: browserArgs(),
        WEBVIEW2_USER_DATA_FOLDER: this.webviewDir,
        RUST_LOG: process.env.RUST_LOG || "info",
      }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
    });
    const chunks = [];
    child.stdout.on("data", (b) => chunks.push(b));
    child.stderr.on("data", (b) => chunks.push(b));
    child.on("exit", () => writeFileSync(log, Buffer.concat(chunks)));
    this.child = child;
    this.d = await connectPage(CDP_PORT, 120_000, () => !this.running());
    await this.d.waitFor(
      `[...document.querySelectorAll('button')].some(b => (b.innerText ?? '').trim() === 'File')`,
      this.launches.length ? 120_000 : 300_000,
    );
    const ms = Math.round(performance.now() - t0);
    this.launches.push({ label, pid: child.pid, ms, at: new Date().toISOString() });
    return ms;
  }

  /** File > Exit, the way a person quits. Resolves with whether the process ended. */
  async quit(ms = 60_000) {
    if (!this.running()) return true;
    await this.d.key("Escape");
    await this.d.clickText("File", { sel: "button" });
    await this.d.clickText("Exit", { sel: "button,[role=menuitem]" });
    const end = Date.now() + ms;
    while (this.running() && Date.now() < end) await sleep(100);
    try {
      this.d.close();
    } catch {
      /* gone with the app */
    }
    return !this.running();
  }

  kill() {
    if (!this.child?.pid) return;
    try {
      this.d?.close();
    } catch {
      /* gone */
    }
    spawnSync("taskkill.exe", ["/PID", String(this.child.pid), "/T", "/F"], { encoding: "utf8" });
  }

  async stop() {
    if (!this.running()) return;
    if (!(await this.quit().catch(() => false))) this.kill();
    const end = Date.now() + 15_000;
    while (this.running() && Date.now() < end) await sleep(100);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What the page reports, and what the person sees

/** Serve the page its own sentry.ts with `captureError` writing what it is given to `window.__qaSentry` first, then
 *  reload the page so the app runs with it. Also keeps the page's console. Resolves with whether it took. */
async function watchPage(app) {
  const d = app.d;
  const { cdp } = d;
  d.onEvent = async (m) => {
    if (m.method === "Runtime.consoleAPICalled" || m.method === "Runtime.exceptionThrown") {
      const line =
        m.method === "Runtime.exceptionThrown"
          ? `exception: ${m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? ""}`
          : `${m.params?.type}: ${(m.params?.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ")}`;
      app.console.push(`${new Date().toISOString()} ${line.slice(0, 600)}`);
      return;
    }
    if (m.method !== "Fetch.requestPaused") return;
    const { requestId, responseStatusCode, responseHeaders } = m.params;
    try {
      if (responseStatusCode !== 200) {
        await cdp.send("Fetch.continueRequest", { requestId });
        return;
      }
      const body = await cdp.send("Fetch.getResponseBody", { requestId });
      const src = body.base64Encoded
        ? Buffer.from(body.body, "base64").toString("utf8")
        : body.body;
      if (!/export function captureError\(/.test(src)) {
        await cdp.send("Fetch.continueRequest", { requestId });
        return;
      }
      const wrapped = `${src.replace(/export function captureError\(/, "function __qaCaptureError(")}
export function captureError(err, context, ownerId) {
  try {
    (window.__qaSentry ??= []).push({
      at: new Date().toISOString(),
      name: err && err.name ? String(err.name) : typeof err,
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? String(err.stack ?? "") : "",
      extra: context ? scrub(context) : null,
      ownerId: ownerId ?? null,
    });
  } catch {}
  return __qaCaptureError(err, context, ownerId);
}
window.__qaSentryWrapped = true;
`;
      await cdp.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responseHeaders: (responseHeaders ?? []).filter(
          (h) => !/^(content-length|etag|content-encoding)$/i.test(h.name),
        ),
        body: Buffer.from(wrapped).toString("base64"),
      });
    } catch {
      await cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
    }
  };
  await cdp.send("Network.enable").catch(() => {});
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true }).catch(() => {});
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "*/src/observability/sentry.ts*", requestStage: "Response" }],
  });
  await cdp.send("Page.reload", { ignoreCache: true });
  await sleep(1500);
  await d.waitFor(
    `[...document.querySelectorAll('button')].some(b => (b.innerText ?? '').trim() === 'File')`,
    180_000,
  );
  const wrapped = (await d.eval("window.__qaSentryWrapped === true").catch(() => false)) === true;
  // The module is in the page now: nothing else is held up or uncached for the rest of the run.
  await cdp.send("Fetch.disable").catch(() => {});
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
  await cdp.send("Network.disable").catch(() => {});
  return wrapped;
}

/** The reports `captureError` was given since the page loaded. */
const reports = (d) =>
  d.eval("JSON.stringify(window.__qaSentry ?? [])").then((t) => JSON.parse(t ?? "[]"));

/** Anything in `text` that reads as a place on this PC: a project folder, the home folder, a drive path. */
function pathsIn(text) {
  const hits = [];
  const low = text.toLowerCase();
  for (const p of [projectsRoot(), os.homedir(), path.dirname(projectsRoot())]) {
    for (const form of [p, p.replaceAll("\\", "/"), p.replaceAll("\\", "\\\\")])
      if (low.includes(form.toLowerCase())) hits.push(form);
  }
  for (const m of text.matchAll(/\b[A-Za-z]:[\\/]+[^\s"']*/g)) hits.push(m[0]);
  if (/\busers[\\/]+[^\\/\s"']+/i.test(text)) hits.push("…\\Users\\<name>");
  return [...new Set(hits)];
}

const NOTICE_RE = "library file was damaged";
/** The notice bar's text when it is the damaged-library notice (MenuBar's `role=status` bar), else null. */
const NOTICE = `[...document.querySelectorAll('[role=status]')].map((e) => e.innerText).find((t) => t.includes(${JSON.stringify(NOTICE_RE)})) ?? null`;
const noticeText = (d) => d.eval(NOTICE);
const waitNotice = (d, ms = 15_000) => d.waitFor(NOTICE, ms, 50).catch(() => null);

async function waitGone(file, ms = 20_000) {
  const end = Date.now() + ms;
  while (existsSync(file)) {
    if (Date.now() > end) return false;
    await sleep(200);
  }
  return true;
}

async function waitThere(test, ms = 60_000, every = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const v = test();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

async function newProject(d, name) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) await closeProject(d);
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

/** Copy `files` in the way the library's file input takes them (copied into the project: owned media). Resolves with
 *  the new catalog rows, by the file name imported. */
async function importCopies(d, id, files) {
  const before = rows(id).length;
  await d.setFiles('input[type=file][accept*="video"]', files);
  const end = Date.now() + 180_000;
  for (;;) {
    const now = rows(id);
    if (now.length >= before + files.length) {
      const byName = {};
      for (const c of now) byName[c.filename] = c;
      return byName;
    }
    if (Date.now() > end)
      throw new Error(`import timed out: ${now.length - before}/${files.length} in the library`);
    await sleep(300);
  }
}

function clipCount(id) {
  const tl = readJson(path.join(projectDir(id), "internals", "timeline.json"), null);
  return (tl?.tracks ?? []).reduce((n, t) => n + (t.clips ?? []).length, 0);
}

/** Put a library row on v1 with the editor's own addClip (setup, not the thing under test). */
async function place(d, id, row, atFrame = 0) {
  const before = clipCount(id);
  const r = await d.eval(
    `window.__artdaddyTest.editor.getState().addClip(${JSON.stringify(row.path)}, 'v1', ${atFrame}).then(() => 'ok', (e) => 'threw: ' + String(e))`,
  );
  if (r !== "ok") throw new Error(`addClip ${row.filename}: ${r}`);
  if (!(await waitThere(() => clipCount(id) > before, 20_000)))
    throw new Error(`${row.filename} never reached the saved timeline`);
  await sleep(400);
}

/** The poster file the app makes for a library row (the library tile's picture), by the app's own naming. */
const posterOf = (d, row) =>
  d.eval(
    `import('/src/preview/proxyPaths.ts').then((m) => m.posterRel(${JSON.stringify(row.path)}))`,
  );

async function openFromPicker(d, name, id) {
  await openMenu(d, "File", "Open Project…");
  await d.waitFor(`document.body.innerText.includes(${JSON.stringify(name)})`, 20_000);
  const t0 = performance.now();
  await d.clickText(name, { sel: "button" });
  await d.waitFor(
    `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(id)}`,
    60_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 180_000, 100);
  return { t0, editorMs: performance.now() - t0 };
}

/** File > Close Project; resolves with the wait from the click on the item to the start screen. */
async function closeProject(d) {
  await d.key("Escape");
  await d.clickText("File", { sel: "button" });
  const item = await d.waitFor(
    `(() => { const e = [...document.querySelectorAll('button,[role=menuitem]')].find((x) => (x.innerText ?? '').trim().split('\\n')[0] === 'Close Project');
      if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    8000,
  );
  const t0 = performance.now();
  await d.clickAtPoint(item.x, item.y);
  await d.waitFor("!location.pathname.startsWith('/p/')", 60_000, 50);
  return performance.now() - t0;
}

/** The cleanup's reports (`project.gc.*`) since `since`. */
const gcReports = async (d, since) =>
  (await reports(d)).filter((r) => r.at >= since && /^project\.gc\./.test(r.extra?.scope ?? ""));

/** Wait for the close-time cleanup to have reported keeping everything (the cache sweep reports last), or `ms`. */
async function sweepReports(d, since, ms = 20_000) {
  const end = Date.now() + ms;
  let got = [];
  while (Date.now() < end) {
    got = await gcReports(d, since);
    if (got.some((r) => r.extra.scope === "project.gc.cache")) break;
    await sleep(250);
  }
  return got;
}

function judgeReports(label, list, id, scopes = ["project.gc.sweep", "project.gc.cache"]) {
  check(
    `${label}: the cleanup said why it kept everything (${scopes.length === 2 ? "a report from each sweep" : `a ${scopes.join(", ")} report`})`,
    scopes.every((s) => list.some((r) => r.extra?.scope === s)),
    list.map((r) => `${r.extra?.scope}: ${r.name}: ${r.message}`).join(" | ") || "no report",
  );
  for (const r of list) {
    check(
      `${label}: the ${r.extra?.scope} report carries the project's id, not its folder`,
      r.extra?.projectId === id && !("projectDir" in (r.extra ?? {})),
      JSON.stringify(r.extra),
    );
    // What the report says (the error's name and message, and its context). Its stack names the page's own source
    // files by URL (here the dev server's, in a release the app's bundle), not a place on this PC.
    const found = pathsIn(JSON.stringify({ name: r.name, message: r.message, extra: r.extra }));
    check(
      `${label}: the ${r.extra?.scope} report names no place on this PC`,
      !found.length,
      found.length ? found.join(", ") : r.message,
    );
    const inStack = pathsIn(r.stack ?? "");
    if (inStack.length)
      note(`${label}: the ${r.extra?.scope} report's stack names ${inStack.join(", ")}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// MCP, as an outside agent

function mcpFor(app) {
  const client = mcpClient({
    name: "qa-cleanup-lane",
    version: "1.0.0",
    guard: () => portHolder() === app.pid,
  });
  const callTool = async (tool, args) => {
    const out = await client.rpc("tools/call", { name: tool, arguments: args });
    const result = out.json?.result;
    const text = result?.content?.find?.((c) => c.type === "text")?.text ?? "";
    let payload = text;
    try {
      payload = JSON.parse(text);
    } catch {
      /* plain text */
    }
    return { status: out.status, isError: result?.isError === true, payload, text };
  };
  return {
    client,
    /** `tool` on the open project, only when the app says the open project is `id` (one of this run's). */
    async onProject(id, tool, args) {
      if (!id.startsWith(ID_PREFIX)) throw new Error(`refusing ${tool} on ${id}`);
      const cur = await callTool("manage_project", { action: "current" });
      if (cur.payload?.active_id !== id)
        throw new Error(`the open project is ${cur.payload?.active_id}, not ${id}: nothing sent`);
      const out = await callTool(tool, args);
      report.mcp = [...(report.mcp ?? []), { id, tool, args, reply: out.payload }];
      return out;
    },
    /** `library_op` on the open project `id`. */
    library(id, args) {
      return this.onProject(id, "library_op", args);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The scenarios

async function catalogGroup(app, created, mcp) {
  const d = app.d;
  console.log("\n▶ catalog: a damaged library.json and its healthy twin");
  const projects = {};
  for (const label of ["damaged", "twin"]) {
    const name = `${PREFIX} ${label}`;
    const id = await newProject(d, name);
    created.push(id);
    const byName = await importCopies(
      d,
      id,
      [MEDIA.A, MEDIA.B].map((f) => copyOf(f)),
    );
    const A = byName[path.basename(MEDIA.A)];
    const B = byName[path.basename(MEDIA.B)];
    await place(d, id, B);
    const posters = { A: await posterOf(d, A), B: await posterOf(d, B) };
    for (const [k, rel] of Object.entries(posters)) {
      const there = await waitThere(() => existsSync(path.join(projectDir(id), rel)), 90_000);
      check(`${label}: the library made ${k}'s picture (${rel})`, there);
    }
    await closeProject(d);
    projects[label] = { id, name, A, B, posters };
  }
  const oId = contentId(MEDIA.O);
  const oRel = `library/${oId}.mp4`;
  const oPoster = await posterOf(d, { path: oRel });
  // What an earlier session can leave behind, by hand: owned bytes no row names, and the picture of a deleted asset.
  for (const p of Object.values(projects)) {
    const dir = projectDir(p.id);
    copyFileSync(MEDIA.O, path.join(dir, ...oRel.split("/")));
    copyFileSync(path.join(dir, ...p.posters.A.split("/")), path.join(dir, ...oPoster.split("/")));
    p.leftovers = [oRel, oPoster];
  }
  const D = projects.damaged;
  const H = projects.twin;
  const dDir = projectDir(D.id);
  const catalog = path.join(dDir, "internals", "library.json");
  const good = path.join(runDir, "evidence", "damaged.library.json.good");
  mkdirSync(path.dirname(good), { recursive: true });
  copyFileSync(catalog, good);
  const cut = cutShort(catalog);
  note(`damaged's library.json cut from ${cut.from} to ${cut.to} bytes`);
  const dBefore = snapshot("damaged: before", D.id);
  const hBefore = snapshot("twin: before", H.id);
  const mustStay = [D.A.path, D.B.path, D.posters.A, D.posters.B, oRel, oPoster];

  const opens = { damaged: [], twin: [] };
  const closes = { damaged: [], twin: [] };
  let keptCopy = null;
  let twinRemoved = null;
  for (let round = 1; round <= 3; round++) {
    // The damaged project.
    const since = new Date().toISOString();
    const o = await openFromPicker(d, D.name, D.id);
    opens.damaged.push(o.editorMs);
    time(
      "projects: open a project whose library file was damaged, to the editor (dev build)",
      o.editorMs,
    );
    const said = await waitNotice(d);
    const noticeMs = performance.now() - o.t0;
    const text = said ?? (await noticeText(d));
    if (text)
      time(
        "projects: open a project whose library file was damaged, to its notice (dev build)",
        noticeMs,
      );
    const named = /internals\/(library\.json\.corrupt-\d+)/.exec(text ?? "")?.[1] ?? null;
    const copies = readdirSync(path.join(dDir, "internals")).filter((n) =>
      /^library\.json\.corrupt-\d+$/.test(n),
    );
    if (round === 1) keptCopy = named;
    check(
      `damaged, open ${round}: the notice says the library file was damaged and names the kept copy`,
      !!text && !!named,
      text ?? "no notice",
    );
    check(
      `damaged, open ${round}: the copy it names is on disk in the project's internals folder, and it is the only one`,
      !!named && copies.length === 1 && copies[0] === named,
      `named ${named}; on disk ${copies.join(", ") || "none"}`,
    );
    check(
      `damaged, open ${round}: the notice says the media files stay on disk`,
      /your media files stay on disk/i.test(text ?? ""),
    );
    if (round > 1)
      check(
        `damaged, open ${round}: it names the same copy as the first open`,
        named === keptCopy,
        named,
      );
    if (round === 1) {
      const tiles = await d.eval(
        `[...document.querySelectorAll('[data-artdaddy-drop="library"] button[title]')].map((b) => b.title)`,
      );
      report.projects[D.id].libraryShown = tiles;
      note(
        `damaged, open 1: the library panel shows ${tiles?.length ?? 0} item(s): ${(tiles ?? []).join(", ")}`,
      );
      // What the person sees: the whole notice inside the window, none of its words cut off.
      const fit = await d.eval(`(() => {
        const s = [...document.querySelectorAll('[role=status]')].find((e) => e.innerText.includes(${JSON.stringify(NOTICE_RE)}));
        if (!s) return null; const r = s.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight,
          clipped: s.scrollWidth > s.clientWidth + 1 || s.scrollHeight > s.clientHeight + 1 }; })()`);
      check(
        "damaged, open 1: the whole notice is inside the window and none of it is cut off",
        !!fit &&
          fit.left >= 0 &&
          fit.top >= 0 &&
          fit.right <= fit.w &&
          fit.bottom <= fit.h &&
          !fit.clipped,
        JSON.stringify(fit),
      );
      await d.screenshot(path.join(runDir, "notice.png")).catch(() => {});
      if (text) {
        await d.clickText("Dismiss", { sel: "[role=status] button" });
        await sleep(400);
        check("damaged, open 1: Dismiss takes the notice away", !(await noticeText(d)));
      } else check("damaged, open 1: Dismiss takes the notice away", false, "no notice to dismiss");
    }
    const cms = await closeProject(d);
    closes.damaged.push(cms);
    time(
      "projects: close a project whose library file was damaged, to the start screen (dev build)",
      cms,
    );
    const got = await sweepReports(d, since);
    if (report.sentryWrapped) judgeReports(`damaged, close ${round}`, got, D.id);
    else await sleep(5000);
    const after = snapshot(`damaged: after close ${round}`, D.id);
    const gone = removedSince(dBefore, after);
    check(
      `damaged, close ${round}: no media or derived file was deleted`,
      gone.length === 0,
      gone.join(", "),
    );
    check(
      `damaged, close ${round}: the unplaced file, the placed one, the leftover and their pictures are all on disk`,
      mustStay.every((rel) => after.has(rel)),
      mustStay.filter((rel) => !after.has(rel)).join(", ") || "all there",
    );

    // Its healthy twin.
    const ho = await openFromPicker(d, H.name, H.id);
    opens.twin.push(ho.editorMs);
    time("projects: open its healthy twin, to the editor (dev build)", ho.editorMs);
    await sleep(round === 1 ? 4000 : 1500);
    check(`twin, open ${round}: no notice about a damaged library file`, !(await noticeText(d)));
    const hSince = new Date().toISOString();
    const hcms = await closeProject(d);
    closes.twin.push(hcms);
    time("projects: close its healthy twin, to the start screen (dev build)", hcms);
    if (round === 1) {
      const collected = await waitGone(path.join(projectDir(H.id), ...oRel.split("/")));
      await sleep(1500);
      const hAfter = snapshot("twin: after close 1", H.id);
      twinRemoved = removedSince(hBefore, hAfter);
      check(
        "twin, close 1: the cleanup removed the leftover file and the deleted asset's picture",
        collected && twinRemoved.includes(oRel) && twinRemoved.includes(oPoster),
        twinRemoved.join(", ") || "nothing removed",
      );
      check(
        "twin, close 1: it kept the unplaced file, the placed one and their pictures",
        [H.A.path, H.B.path, H.posters.A, H.posters.B].every((rel) => hAfter.has(rel)),
      );
      const hReports = await gcReports(d, hSince);
      check(
        "twin, close 1: the cleanup reported nothing",
        hReports.length === 0,
        JSON.stringify(hReports),
      );
    } else await sleep(1500);
  }

  // A notice must not make open slower: the damaged project against its twin, the same run, taking turns.
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const budget = (xs) => median(xs) * 1.2;
  const dOpen = median(opens.damaged);
  const hOpen = median(opens.twin);
  check(
    "timing: opening the damaged project is within its twin's time plus 20 %",
    dOpen <= budget(opens.twin),
    `damaged ${opens.damaged.map(Math.round).join("/")} ms, median ${Math.round(dOpen)}; twin ${opens.twin.map(Math.round).join("/")} ms, median ${Math.round(hOpen)}; budget ${Math.round(budget(opens.twin))}`,
  );
  const dClose = median(closes.damaged);
  check(
    "timing: closing the damaged project is within its twin's time plus 20 %",
    dClose <= budget(closes.twin),
    `damaged ${closes.damaged.map(Math.round).join("/")} ms, median ${Math.round(dClose)}; twin ${closes.twin.map(Math.round).join("/")} ms, median ${Math.round(median(closes.twin))}; budget ${Math.round(budget(closes.twin))}`,
  );
  report.timing = { opens, closes };

  // Another way to close it: switching to another project from Open Project.
  console.log("\n▶ catalog: switching away from the damaged project, and a copy of it");
  {
    const since = new Date().toISOString();
    await openFromPicker(d, D.name, D.id);
    await waitNotice(d);
    // An outside agent backs the project up (manage_project's duplicate over MCP): the copy carries the damaged file aside too.
    const dup = await mcp
      .onProject(D.id, "manage_project", { action: "duplicate", name: `${PREFIX} damaged copy` })
      .catch((e) => ({ payload: { error: String(e.message ?? e) } }));
    const copyId = dup.payload?.created;
    if (typeof copyId === "string" && copyId.startsWith(ID_PREFIX)) created.push(copyId);
    check(
      "damaged, copied: manage_project's duplicate makes a copy",
      typeof copyId === "string" && existsSync(projectDir(copyId)),
      JSON.stringify(dup.payload),
    );
    await openMenu(d, "File", "Open Project…");
    await d.waitFor(`document.body.innerText.includes(${JSON.stringify(H.name)})`, 20_000);
    await d.clickText(H.name, { sel: "button" });
    await d.waitFor(
      `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(H.id)}`,
      60_000,
    );
    await d.waitFor("!!document.querySelector('[data-track-id]')", 120_000);
    const got = await sweepReports(d, since);
    if (report.sentryWrapped) judgeReports("damaged, switched away", got, D.id);
    else await sleep(5000);
    const gone = removedSince(dBefore, snapshot("damaged: after the switch", D.id));
    check(
      "damaged, switched away: no media or derived file was deleted",
      gone.length === 0,
      gone.join(", "),
    );
    await closeProject(d);

    if (typeof copyId === "string" && existsSync(projectDir(copyId))) {
      const copyBefore = snapshot("copy: before", copyId);
      const copySince = new Date().toISOString();
      await openFromPicker(d, `${PREFIX} damaged copy`, copyId);
      const said = await waitNotice(d);
      check(
        "damaged, copied: opening the copy says its library file was damaged",
        /kept as internals\/library\.json\.corrupt-\d+/.test(said ?? ""),
        said ?? "no notice",
      );
      await closeProject(d);
      // A copy carries no cache (Duplicate skips it): the cache sweep reports only when the copy made one since.
      const hasCache = existsSync(path.join(projectDir(copyId), "internals", "cache"));
      const copyGot = await sweepReports(d, copySince, hasCache ? 20_000 : 6_000);
      if (report.sentryWrapped)
        judgeReports(
          "damaged, copied",
          copyGot,
          copyId,
          hasCache ? undefined : ["project.gc.sweep"],
        );
      else await sleep(5000);
      const copyGone = removedSince(copyBefore, snapshot("copy: after close", copyId));
      check(
        "damaged, copied: the copy's close deletes no media",
        copyGone.length === 0 && [D.A.path, D.B.path, oRel].every((rel) => copyBefore.has(rel)),
        copyGone.join(", ") ||
          [...copyBefore.keys()].filter((k) => k.startsWith("library/")).join(", "),
      );
    }
  }

  // The person puts the catalog back from a copy of their own and deletes the damaged one by hand.
  console.log("\n▶ catalog: the kept copy removed by hand, the catalog reads again");
  {
    const internals = path.join(dDir, "internals");
    const copies = readdirSync(internals).filter((n) => /^library\.json\.corrupt-\d+$/.test(n));
    for (const n of copies) rmSync(path.join(internals, n));
    copyFileSync(good, catalog);
    note(`recover: removed ${copies.join(", ")} and put back the catalog the project had`);
    const before = snapshot("damaged: recovered, before", D.id);
    const since = new Date().toISOString();
    await openFromPicker(d, D.name, D.id);
    await sleep(4000);
    check("recovered: no notice once the damaged copy is gone", !(await noticeText(d)));
    await closeProject(d);
    const collected = await waitGone(path.join(dDir, ...oRel.split("/")));
    await sleep(1500);
    const after = snapshot("damaged: recovered, after close", D.id);
    const removed = removedSince(before, after);
    check(
      "recovered: the close removes exactly what the healthy twin's close removed",
      collected && JSON.stringify(removed) === JSON.stringify(twinRemoved),
      `recovered ${removed.join(", ") || "nothing"}; twin ${twinRemoved?.join(", ") || "nothing"}`,
    );
    const late = await gcReports(d, since);
    check("recovered: the cleanup reported nothing", late.length === 0, JSON.stringify(late));
  }
}

async function chatGroup(app, created, mcp) {
  const d = app.d;
  console.log("\n▶ chat: media only a put-away chat names");
  const name = `${PREFIX} chat`;
  const id = await newProject(d, name);
  created.push(id);
  const dir = projectDir(id);
  // X stays on the timeline until a library delete takes its clip with it; Y is taken off the timeline first, so its
  // delete is the unused-item one. A put-away chat's one turn placed both: it can bring both back.
  const byName = await importCopies(d, id, [copyOf(MEDIA.X), copyOf(MEDIA.O)]);
  const X = byName[path.basename(MEDIA.X)];
  const Y = byName[path.basename(MEDIA.O)];
  const tlFile = path.join(dir, "internals", "timeline.json");
  const before = readJson(tlFile, null);
  await place(d, id, X, 0);
  await place(d, id, Y, 200);
  const withBoth = readJson(tlFile, null);
  const clipsOf = (tl, row) =>
    (tl?.tracks ?? [])
      .flatMap((t) => t.clips ?? [])
      .filter((c) => String(c.media_ref).includes(row.id))
      .map((c) => c.id);
  check(
    "chat: both clips are on the saved timeline (setup)",
    clipsOf(withBoth, X).length > 0 && clipsOf(withBoth, Y).length > 0,
    JSON.stringify(withBoth?.tracks?.map((t) => t.clips)),
  );
  await d.eval(
    `window.__artdaddyTest.editor.getState().deleteClips(${JSON.stringify(clipsOf(withBoth, Y))})`,
  );
  await waitThere(() => clipsOf(readJson(tlFile, null), Y).length === 0, 20_000);
  // Put away with the app's own writer (transcriptFile.ts archiveSession), in the shape every chat file has.
  const chatId = await d.eval(`(async () => {
    const store = window.__artdaddyTest.editor.getState().store;
    const m = await import('/src/store/transcriptFile.ts');
    const id = crypto.randomUUID();
    const session = { requests: [{ id: crypto.randomUUID(), message: { text: 'Put my two clips on the timeline' },
      checkpoint: { timeline: ${JSON.stringify(before)}, timeline_after: ${JSON.stringify(withBoth)} } }],
      providerSnapshot: null, transcriptId: id };
    return (await m.archiveSession(store, id, session, new Date().toISOString())) ? id : null;
  })()`);
  const chatFile = path.join(dir, "internals", "chat", "sessions", `${chatId}.json`);
  const chatText = chatId && existsSync(chatFile) ? readFileSync(chatFile, "utf8") : "";
  check(
    "chat: a chat is put away that names both clips (setup)",
    chatText.includes(X.id) && chatText.includes(Y.id),
    chatId,
  );
  const xFile = path.join(dir, ...X.path.split("/"));
  const yFile = path.join(dir, ...Y.path.split("/"));
  const delY = await mcp.library(id, { action: "delete", id: Y.id });
  check(
    "chat: library_op delete of an unused item that a put-away chat names takes its row and keeps its bytes",
    delY.payload?.ok === true &&
      delY.payload?.removed_file === null &&
      existsSync(yFile) &&
      !rows(id).some((r) => r.id === Y.id),
    JSON.stringify(delY.payload),
  );
  const delX = await mcp.library(id, { action: "delete", id: X.id });
  await waitThere(() => clipCount(id) === 0, 20_000);
  check(
    "chat: library_op delete of an item in use takes its clip and row and keeps its bytes (setup)",
    delX.payload?.ok === true && existsSync(xFile) && clipCount(id) === 0,
    JSON.stringify(delX.payload),
  );
  await closeProject(d);
  await sleep(4000);
  check(
    "chat, healthy: the close keeps the files only the put-away chat names",
    existsSync(xFile) && existsSync(yFile),
    `${path.basename(xFile)} ${existsSync(xFile) ? "kept" : "deleted"}, ${path.basename(yFile)} ${existsSync(yFile) ? "kept" : "deleted"}`,
  );

  const cut = cutShort(chatFile);
  rmSync(path.join(dir, "internals", "chat", "sessions", `${chatId}.meta.json`), { force: true });
  note(`chat: the put-away chat cut from ${cut.from} to ${cut.to} bytes, its summary removed`);
  const snapBefore = snapshot("chat: before", id);
  await openFromPicker(d, name, id);
  const sessions = path.join(dir, "internals", "chat", "sessions");
  const findAside = () =>
    readdirSync(sessions).find((n) => n.startsWith(`${chatId}.json.corrupt-`));
  // The person opens the chat history; listing it reads the damaged chat, which the app keeps aside.
  const clicked = await d
    .click('button[aria-label="Chat history"]')
    .then(() => true)
    .catch(() => false);
  if (!clicked) {
    note("chat: no Chat history button on screen; the list was asked for through the chat store");
    await d.eval(
      `import('/src/store/chat.ts').then((m) => m.useChat.getState().listChats()).then(() => 'ok')`,
    );
  }
  const aside = await waitThere(findAside, 15_000);
  check(
    "chat: listing the chats keeps the damaged one aside (setup, by the app itself)",
    !!aside,
    aside,
  );
  await d.key("Escape");
  const since = new Date().toISOString();
  await closeProject(d);
  const got = await sweepReports(d, since);
  if (report.sentryWrapped) {
    judgeReports("chat, kept aside", got, id);
    check(
      "chat, kept aside: the report names the damaged chat file",
      got.some((r) => r.message.includes(`${chatId}.json`)),
      got.map((r) => r.message).join(" | "),
    );
  } else await sleep(5000);
  const after = snapshot("chat: after close", id);
  const gone = removedSince(snapBefore, after);
  check(
    "chat, kept aside: the close keeps the files only the damaged chat named",
    existsSync(xFile) && existsSync(yFile) && gone.length === 0,
    gone.join(", ") || "nothing removed",
  );
}

async function opsGroup(app, created, mcp) {
  const d = app.d;
  console.log("\n▶ ops: library deletes in a healthy project");
  {
    const name = `${PREFIX} ops`;
    const id = await newProject(d, name);
    created.push(id);
    const dir = projectDir(id);
    const byName = await importCopies(
      d,
      id,
      ["E", "F", "G", "K", "M"].map((k) => copyOf(MEDIA[k])),
    );
    const [E, F, G, K, M] = ["E", "F", "G", "K", "M"].map((k) => byName[path.basename(MEDIA[k])]);
    const file = (row) => path.join(dir, ...row.path.split("/"));

    const del = await mcp.library(id, { action: "delete", id: E.id });
    check(
      "ops, healthy: delete of an unused item removes its file",
      del.payload?.ok === true && del.payload?.removed_file && (await waitGone(file(E), 5000)),
      JSON.stringify(del.payload),
    );
    for (const row of [F, G])
      await mcp.library(id, { action: "move", id: row.id, folder: "old takes" });
    const df = await mcp.library(id, { action: "delete_folder", folder: "old takes", force: true });
    check(
      "ops, healthy: deleting a folder with its contents removes their files",
      df.payload?.ok === true && (await waitGone(file(F), 5000)) && (await waitGone(file(G), 5000)),
      JSON.stringify(df.payload),
    );
    const dup = path.join(dir, "library", "detail copy.mp4");
    copyFileSync(file(K), dup);
    const rs = await mcp.library(id, { action: "rescan" });
    check(
      "ops, healthy: rescan removes a real duplicate and keeps the original",
      (rs.payload?.removed_dup_files ?? []).includes("detail copy.mp4") &&
        !existsSync(dup) &&
        existsSync(file(K)),
      JSON.stringify(rs.payload),
    );
    await place(d, id, M);
    const used = await mcp.library(id, { action: "delete", id: M.id });
    await waitThere(() => clipCount(id) === 0, 20_000);
    check(
      "ops, healthy: delete of an item in use removes its clip and keeps its bytes for undo",
      used.payload?.ok === true &&
        used.payload?.removed_clips === 1 &&
        existsSync(file(M)) &&
        clipCount(id) === 0,
      JSON.stringify(used.payload),
    );
    await closeProject(d);
    check(
      "ops, healthy: the close collects the deleted item's bytes",
      await waitGone(file(M), 20_000),
    );
  }

  console.log("\n▶ ops: the same deletes while a damaged library file is kept aside, then Quit");
  {
    const name = `${PREFIX} ops damaged`;
    const id = await newProject(d, name);
    created.push(id);
    const dir = projectDir(id);
    const Q = (await importCopies(d, id, [copyOf(MEDIA.A)]))[path.basename(MEDIA.A)];
    await closeProject(d);
    const cut = cutShort(path.join(dir, "internals", "library.json"));
    note(`ops damaged: library.json cut from ${cut.from} to ${cut.to} bytes`);
    await openFromPicker(d, name, id);
    const text = await waitNotice(d);
    check("ops, damaged: the notice is up", !!text, text);
    const byName = await importCopies(
      d,
      id,
      ["E", "F", "G", "K"].map((k) => copyOf(MEDIA[k])),
    );
    const [E, F, G, K] = ["E", "F", "G", "K"].map((k) => byName[path.basename(MEDIA[k])]);
    const file = (row) => path.join(dir, ...row.path.split("/"));
    const dup = path.join(dir, "library", "detail copy.mp4");
    copyFileSync(file(K), dup);
    const before = snapshot("ops damaged: before the deletes", id);
    const rs = await mcp.library(id, { action: "rescan" });
    check(
      "ops, damaged: rescan keeps the duplicate",
      (rs.payload?.removed_dup_files ?? []).length === 0 && existsSync(dup),
      JSON.stringify(rs.payload),
    );
    const del = await mcp.library(id, { action: "delete", id: E.id });
    check(
      "ops, damaged: delete of an unused item takes its row and keeps its file",
      del.payload?.ok === true && del.payload?.removed_file === null && existsSync(file(E)),
      JSON.stringify(del.payload),
    );
    for (const row of [F, G])
      await mcp.library(id, { action: "move", id: row.id, folder: "old takes" });
    const df = await mcp.library(id, { action: "delete_folder", folder: "old takes", force: true });
    await sleep(1000);
    check(
      "ops, damaged: deleting a folder with its contents takes the rows and keeps the files",
      df.payload?.ok === true && existsSync(file(F)) && existsSync(file(G)),
      JSON.stringify(df.payload),
    );
    // Quit with the damaged project open: the close runs on the way out.
    report.sentry.push(...(await reports(d).catch(() => [])));
    const quit = await app.quit();
    check("ops, damaged: File > Exit ends the app", quit);
    const after = snapshot("ops damaged: after Quit", id);
    const gone = removedSince(before, after);
    check(
      "ops, damaged: after Quit no media or derived file was deleted",
      gone.length === 0 && [Q, E, F, G, K].every((r) => existsSync(file(r))) && existsSync(dup),
      gone.join(", ") || "nothing removed",
    );
    await app.launch("after Quit");
    report.sentryWrapped2 = await watchPage(app).catch(() => false);
    const dd = app.d;
    await openFromPicker(dd, name, id);
    const again = await waitNotice(dd);
    check("ops, damaged: after a restart the notice is up again", !!again, again);
    await closeProject(dd);
    await sleep(3000);
  }
}

// ---------------------------------------------------------------------------------------------------------------

/** A copy of a fixture in the run folder, under its own name (copies only: rule 6). */
function copyOf(file) {
  const dst = path.join(footage, path.basename(file));
  if (!existsSync(dst)) copyFileSync(file, dst);
  return dst;
}

function readAppLogs() {
  const out = [];
  for (const base of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
    const dir = base && path.join(base, IDENTIFIER, "logs");
    if (!dir || !existsSync(dir)) continue;
    for (const n of readdirSync(dir))
      out.push({ file: path.join(dir, n), text: readFileSync(path.join(dir, n), "utf8") });
  }
  for (const n of readdirSync(runDir).filter((n) => /^app-\d+\.log$/.test(n)))
    out.push({ file: path.join(runDir, n), text: readFileSync(path.join(runDir, n), "utf8") });
  return out;
}

async function main() {
  if (process.argv.includes("--build-only")) {
    // The shell alone, under this lane's identity: a heavy step to run in a heavy slot before the real-app one.
    const shell = buildShell(path.join(runDir, "cargo.log"));
    console.log(`built ${shell.exe} (${shell.builtAt}) in ${shell.ms} ms`);
    rmSync(runDir, { recursive: true, force: true });
    return;
  }
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
  const holder = portHolder();
  if (holder)
    throw new Error(`the MCP port 19787 is held by process ${holder}: nothing started (qa rule 7)`);
  report.othersAtStart = artdaddyProcesses();
  report.signInLinkBefore = signInLinkTarget();
  const leftovers = existsSync(projectsRoot())
    ? readdirSync(projectsRoot()).filter((n) => n.startsWith(ID_PREFIX))
    : [];

  const shell = buildShell(path.join(runDir, "cargo.log"));
  const status = git("status", "--short").split(/\r?\n/).filter(Boolean);
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: status.length === 0,
    status,
    appSourceChanged: status.some(
      (l) => !/^(e2e|reports)\//.test(l.slice(3).replaceAll("\\", "/")),
    ),
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
  };
  const standIn = await startStandIn();
  const page = await startPage(standIn.url);
  const app = new App();
  const created = [];
  try {
    const bootMs = await app.launch("first launch");
    const d = app.d;
    report.build.version = await d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')");
    report.build.identifier = await d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.pid = app.pid;
    report.build.commandLine = processCommandLine(app.pid);
    report.build.webviewArgs = browserArgs();
    if (report.build.identifier !== IDENTIFIER)
      throw new Error(`the app reports ${report.build.identifier}: stale or foreign build`);
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : " (+changes)"} · v${report.build.version} · ${shell.exe} · up in ${bootMs} ms`,
    );
    report.sentryWrapped = await watchPage(app).catch((e) => {
      note(`the report recorder could not be installed: ${e.message}`);
      return false;
    });
    check(
      "the page's captureError is recorded (the dev build sends no report)",
      report.sentryWrapped,
    );
    if (leftovers.length) report.leftoversRemoved = await removeProjects(d, leftovers);

    const held = await waitThere(() => portHolder() === app.pid, 60_000, 500);
    report.mcpPort = { holder: portHolder(), app: app.pid };
    check("the MCP port 19787 belongs to this run's app", !!held, JSON.stringify(report.mcpPort));
    const mcp = mcpFor(app);
    if (held) {
      const init = await mcp.client.initialize();
      check("an outside agent connects over MCP", init.status === 200, init.status);
    }

    for (const [group, fn] of [
      ["catalog", catalogGroup],
      ["chat", chatGroup],
      ["ops", opsGroup],
    ]) {
      if (!runs(group)) continue;
      if (!held && group !== "catalog") {
        check(`${group}: not run, the MCP door is not this run's app's`, false);
        continue;
      }
      try {
        await fn(app, created, mcp);
      } catch (e) {
        check(`${group}: the group finished`, false, e?.stack ?? e);
        await app.d?.screenshot(path.join(runDir, `${group}-error.png`)).catch(() => {});
        if (
          app.running() &&
          (await app.d.eval("location.pathname.startsWith('/p/')").catch(() => false))
        )
          await closeProject(app.d).catch(() => {});
      }
    }
    if (app.running()) report.sentry.push(...(await reports(app.d).catch(() => [])));
  } catch (e) {
    check("the run finished", false, e?.stack ?? e);
    await app.d?.screenshot(path.join(runDir, "error.png")).catch(() => {});
  } finally {
    try {
      if (!app.running()) await app.launch("clean-up");
      const d = app.d;
      await d.key("Escape");
      if (await d.eval("location.pathname.startsWith('/p/')")) await closeProject(d);
      report.projectsRemoved = await removeProjects(d, created);
      check(
        "clean-up: every project this run made is gone from the projects folder",
        created.every((id) => !existsSync(projectDir(id))),
        created.filter((id) => existsSync(projectDir(id))).join(", ") ||
          `${created.length} removed`,
      );
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    report.launches = app.launches;
    await app.stop();
    await page.close();
    standIn.stop();
    const asked = readFileSync(standIn.log, "utf8").split(/\r?\n/).filter(Boolean);
    report.standIn = asked;
    check(
      "no request reached a model, a vendor or a paid route (the stand-in's log)",
      !asked.some((l) => /\s\/(ai|inference|generate|gen|vision|tts)\b/i.test(l)),
      asked.filter((l) => /\s\/(ai|inference)/.test(l)).join(" | "),
    );
    check(
      "no sign-in route was answered 401 or 403",
      !asked.some((l) => /\s\/auth\/\S*\s(401|403)$/.test(l)),
    );
    report.console = app.console;
    // What the app's own logs (its log file, its output, the page's console) say about the cleanup, and whether any of
    // those lines names a place on this PC. The project folders' names hold "sweep" and "cleanup", so the words are
    // the cleanup's own: its report scopes, its error names, a kept-aside copy.
    const aboutCleanup = (l) =>
      /project\.gc|mediaGc|kept aside|\.corrupt-\d|KeptAside|UnusableSource|sweepOwnedMedia|sweepArtifactCache/.test(
        l,
      );
    const logs = readAppLogs();
    report.appLogs = logs.map(({ file, text }) => {
      const lines = text.split(/\r?\n/);
      return {
        file,
        lines: lines.length,
        linesNamingAPlace: lines.filter((l) => pathsIn(l).length).length,
        aboutCleanup: lines.filter(aboutCleanup).slice(0, 20),
      };
    });
    report.consoleAboutCleanup = app.console.filter(aboutCleanup).slice(0, 20);
    const cleanupLines = [
      ...report.appLogs.flatMap((l) => l.aboutCleanup),
      ...report.consoleAboutCleanup,
    ];
    check(
      "the app's own logs name no place on this PC where they speak of the cleanup",
      !cleanupLines.some((l) => pathsIn(l).length),
      `${cleanupLines.length} line(s) about the cleanup`,
    );
    for (const r of report.sentry) {
      if (/^project\.gc\./.test(r.extra?.scope ?? "")) continue;
      const found = pathsIn(JSON.stringify(r));
      if (found.length)
        note(
          `another report (${r.extra?.scope ?? r.extra?.phase ?? "no scope"}) names a place: ${r.message.slice(0, 160)}`,
        );
    }
    check(
      "the sign-in link of the installed app is untouched",
      signInLinkTarget() === report.signInLinkBefore,
      signInLinkTarget(),
    );
    spawnSync("reg", ["delete", `HKCU\\Software\\Classes\\${LINK_SCHEME}`, "/f"], {
      encoding: "utf8",
    });
    for (const base of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
      const dir = base && path.join(base, IDENTIFIER);
      if (!dir || !existsSync(dir)) continue;
      mkdirSync(path.join(runDir, "identity"), { recursive: true });
      for (const l of logs.filter((x) => x.file.startsWith(dir)))
        copyFileSync(l.file, path.join(runDir, "identity", path.basename(l.file)));
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch (e) {
        report.notRemoved = [...(report.notRemoved ?? []), `${dir}: ${e.message}`];
      }
    }
    try {
      rmSync(path.join(runDir, "webview"), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 500,
      });
    } catch (e) {
      report.notRemoved = [...(report.notRemoved ?? []), `webview: ${e.message}`];
    }
    report.finished = new Date().toISOString();
    writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    console.log(
      `\n${failed ? `${failed} check(s) failed` : "all checks passed"}; report ${path.join(runDir, "report.json")}`,
    );
  }
}

await main().catch((e) => {
  console.error(e);
  failed += 1;
});
process.exit(failed ? 1 : 0);

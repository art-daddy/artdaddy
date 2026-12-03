// QA of the taskbar flash (art-daddy/backlog#333, art-daddy/artdaddy#97) on the REAL app: the journeys a QA worker takes
// beyond the builder's own check (run.mjs beside this file). Each wait is judged four ways:
// - what the Windows shell was told: the test window (window.ps1) hears HSHELL_FLASH for the app's window;
// - what the app says it did: lib/attention.ts keeps a record, read through the dev build's seam (src/main.tsx). A page
//   without the seam (staging, before the feature) is judged on the rest, and its attention checks are only reported;
// - what a person sees: the taskbar button's pixels while it flashes and after they are back (box.ps1 grabs), the page,
//   and the words of each system box;
// - what each system box's answer then does: the saved project, the projects folder, the Recycle Bin, the app process.
//   Run once with this branch's page and once with staging's (--page staging), the same checks say whether an answer
//   still does what it did.
//
//   node --experimental-websocket e2e/desktop/attention/qa.mjs [--page pr|round2|staging|broken] [--page-commit <sha>]
//                                                             [--only a,b] [--src-change <what was changed on purpose>]
//                                                             [--runask stall,clock]
//                                                             [--runaskqa finish,clock,card,min,dialog,two] [--runaskqa-ref <mp4>]
//
// Groups, in the order they run (--only picks some; a group that needs a clip on the timeline places one):
//   canvas    a clip that does not fit the project's chosen canvas: the box in front (Keep Current), then behind
//             another window (Change to Match), and the person coming back to the box by the taskbar
//   approval  the assistant's approval lands while the person is in another window; they come back
//   twowaits  the approval lands while the person is answering one of the app's own boxes, in front
//   continue  the assistant's Continue pause, the other wait of the assistant, while they are away
//   question  an export the assistant starts while they are away stops at the export check's question (the PC's free
//             memory is reported short, as the export lane does: e2e/desktop/export/journey.mjs, pcSays)
//   projects  Delete in Open Project: behind (Cancel), in front (OK, to the Recycle Bin); Rename: a name, and Cancel
//   discard   "Save changes before closing?" then Discard: the system box behind (Cancel), in front (OK)
//   gate      the server says this build must be updated (426) while the person is away; Retry Check lets them back in
//   gone      the second round of #97: waits that end without the person while they are away (an approval answered or
//             cancelled elsewhere, a system box, the export question answered elsewhere or stopped, a dialog closed by
//             its own code, the update-required screen gone): the flash stops, the window still behind; two overlapping
//             waits ask once and flash until both end; a wait with no signal keeps flashing until the person is back
//             (expected). Only reported on a page without the take-back
//   runask    the questions an export asks while it runs (art-daddy/backlog#286, #359): no progress (its encoder
//             suspended, then resumed) and four hours (a fake clock in the page). Each comes up behind another window
//             and minimised and flashes; the flash stops when the export moves again and when the question is answered
//             elsewhere, the person still away. Staging before #359 keeps flashing: those rows fail there
//   runaskqa  the QA of #359 (runaskQa.mjs beside this file, its header lists its parts): every way those questions go
//             (the card, the Export dialog, the queue, MCP, the switch, the four-hour one making way or the export
//             ending), the person at the window, a question coming back, two exports at once, the delivered file
//   quit      an export runs; the app is closed from the taskbar while behind (Cancel), then by its X in front (OK)
//
// The app is built from THIS worktree under its own identity (com.artdaddy.qa.attention-qa, its own link scheme, the
// window titled "ArtDaddy QA (test)"), its page served by Vite with the API pointed at a stand-in server on 127.0.0.1
// that answers the build check and each model round with a written reply, answers 426 for the gate, and refuses
// everything else with 503, /auth/ included (a 401 there would sign the owner out of his installed app:
// art-daddy/backlog#99). No request can reach a model or a vendor, the picture is never allowed, and no body is logged.
// While the app is behind nothing is pressed over CDP (CDP input gives the page the focus: the builder's finding); what
// happens behind happens by itself (a model's answer, the app's own code, a window message the taskbar would send, a
// box answered by its button's message). Projects are named `sweep_qa97 …` and removed through the app at the end; the
// one moved to the Recycle Bin is removed from it. Output: reports/qa/attention/qa-<page>-<stamp>/.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { record as recordTime } from "../../lib/timing.mjs";
import { connectPage } from "../export/cdp.mjs";
import {
  dialogState,
  exportProcesses,
  nativeDialog,
  openExportDialog,
  pcSays,
  pressInDialog,
  startExport,
} from "../export/journey.mjs";
import { busyClip, partialsIn } from "../export/media.mjs";
import { projectsRoot } from "../webdriver.mjs";
import { runaskQa } from "./runaskQa.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const IDENTIFIER = "com.artdaddy.qa.attention-qa";
const LINK_SCHEME = "artdaddy-qa-attention-qa";
const WINDOW_TITLE = "ArtDaddy QA (test)";
const PAGE_PORT = Number(process.env.ARTDADDY_QA97_PAGE_PORT || 5334);
const CDP_PORT = Number(process.env.ARTDADDY_QA97_CDP_PORT || 9334);
const API_PORT = Number(process.env.ARTDADDY_QA97_API_PORT || 8334);
const PREFIX = "sweep_qa97";
/** How long after a wait begins its ask must have settled (the record and the shell's report). */
const SETTLE_MS = 2_500;
/** How long the stand-in takes over a round: the person turns to another window meanwhile. */
const HOLD_MS = 6_000;
/** How long a system box stays open with nobody answering it. */
const BOX_OPEN_MS = 3_000;
/** How long the shell is listened to once the person is back. */
const AFTER_BACK_MS = 3_000;
/** A flash already on its way when the window came forward is not counted against the return. The shell reports a
 *  lasting flash about once a second, so one more within this much is the last of it, and a second would follow. */
const IN_FLIGHT_MS = 700;

const args = process.argv.slice(2);
const arg = (name, fallback = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PAGE = arg("page", "pr");
const ONLY = new Set(arg("only").split(",").filter(Boolean));
/** The parts of the runask group to run: `stall` (the no-progress question) and `clock` (the four-hour one). */
const RUNASK = new Set(arg("runask", "stall,clock").split(",").filter(Boolean));
const wants = (group) => ONLY.size === 0 || ONLY.has(group);

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "attention", `qa-${PAGE}-${stamp}`);
mkdirSync(runDir, { recursive: true });
process.env.ARTDADDY_TIMING_FILE ??= path.join(runDir, "timing.jsonl");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8" });

const report = {
  lane: "e2e/desktop/attention/qa.mjs",
  page: PAGE,
  started: new Date().toISOString(),
  build: {},
  checks: [],
  notes: [],
  boxes: [],
};
/** A check of what a box's answer does, or of the app at all: it passes or fails on either page. */
function check(name, ok, detail = {}) {
  report.checks.push({ name, ok: !!ok, ...detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${JSON.stringify(detail)}`);
}
/** The pages that carry the feature: on any other (staging, a page broken on purpose) its checks are only reported. */
const FEATURE_PAGES = new Set(["pr", "round2"]);
/** A check of the feature itself: on the page before it (staging) it is only reported. */
function att(name, ok, detail = {}) {
  const info = !FEATURE_PAGES.has(PAGE);
  report.checks.push({ name, ok: !!ok, info, ...detail });
  console.log(`${info ? "INFO" : ok ? "PASS" : "FAIL"} ${name} ${JSON.stringify(detail)}`);
}
/** Whether this page takes the call back when the last wait ends without the person (the second round of #97): its
 *  record then says "ended". A page without it is only reported on the `gone` group. */
const TAKES_BACK = (() => {
  try {
    return readFileSync(path.join(root, "src", "lib", "attention.ts"), "utf8").includes('"ended"');
  } catch {
    return false;
  }
})();
/** Whether the page has the feature's module at all: staging does not, and the `gone` group drives it directly. */
const HAS_ATTENTION = existsSync(path.join(root, "src", "lib", "attention.ts"));
/** A check of the take-back: reported only, on a page that does not have it. */
function gone(name, ok, detail = {}) {
  const info = !FEATURE_PAGES.has(PAGE) || !TAKES_BACK;
  report.checks.push({ name, ok: !!ok, info, ...detail });
  console.log(`${info ? "INFO" : ok ? "PASS" : "FAIL"} ${name} ${JSON.stringify(detail)}`);
}
const note = (s) => {
  report.notes.push(s);
  console.log(`note: ${s}`);
};

/** No model key may reach the app or anything it starts. */
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(key)) delete env[key];
  return { ...env, ...extra };
}

// ---------------------------------------------------------------------------------------------------------------
// The stand-in server: written replies, keyed on what the person typed.

const EXPORT_FILE = path.join(runDir, "out", "assistant export.mp4");

function startBackend() {
  const seen = [];
  const answered = [];
  let seq = 0;
  const usage = () => ({ input_tokens: 1200, output_tokens: 40, reasoning_tokens: 0, cost_usd: 0 });
  const calls = (list) => ({
    kind: "tool_calls",
    pending_calls: list.map((c) => ({ call_id: `call_qa97_${++seq}`, ...c })),
    final_text: "",
    error: "",
    finish_reason: "tool_calls",
    usage: usage(),
    provider_snapshot: {},
  });
  const words = (text) => ({
    kind: "text",
    pending_calls: [],
    final_text: text,
    error: "",
    finish_reason: "stop",
    usage: usage(),
    provider_snapshot: {},
  });
  /** The reply to one round: a round that carries what the person just typed is answered by what they asked (it may
   *  also carry results owed from a turn that was stopped); a round of tool results alone is answered in words. */
  function replyFor(round) {
    const input = round?.round_input ?? {};
    const text = `${input.user_text ?? ""} ${(input.extra_texts ?? []).join(" ")}`.toLowerCase();
    if (!text.trim() && Array.isArray(input.tool_results) && input.tool_results.length)
      return { kind: "words", result: words("All right."), hold: 0 };
    if (text.includes("picture"))
      return {
        kind: "picture",
        // "slow": long enough for the person to open one of the app's boxes before it lands (group twowaits).
        hold: text.includes("slow") ? 3 * HOLD_MS : HOLD_MS,
        result: calls([
          {
            name: "generate_image",
            arguments: { prompt: "a red kite over green hills at dawn", aspect_ratio: "9:16" },
            rationale: "I'll make a picture for the opening.",
          },
        ]),
      };
    if (text.includes("look over"))
      // Forty reads in one round: the default mode's cap (agent/loop.ts, CONTINUE_CAPS), so the turn pauses at Continue.
      return {
        kind: "reads",
        hold: HOLD_MS,
        result: calls(
          Array.from({ length: 40 }, () => ({ name: "get_project_state", arguments: {} })),
        ),
      };
    if (text.includes("export"))
      return {
        kind: "export",
        hold: HOLD_MS,
        result: calls([{ name: "export", arguments: { output_path: EXPORT_FILE } }]),
      };
    if (text.includes("update")) return { kind: "426", hold: HOLD_MS, status: 426 };
    return { kind: "words", result: words("Hello."), hold: 0 };
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    const cors = {
      "Access-Control-Allow-Origin": req.headers.origin || "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": req.headers["access-control-request-headers"] || "*",
      "Access-Control-Expose-Headers": "X-Request-ID, Retry-After",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      if (body.length < 4 << 20) body += chunk;
    });
    req.on("end", () => {
      const p = url.pathname;
      const answer = (status, payload) => {
        seen.push(`${new Date().toISOString()} ${req.method} ${p} ${status}`);
        res.writeHead(status, { ...cors, "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "POST" && p === "/client/compatibility") {
        let id = null;
        try {
          id = JSON.parse(body).catalog_id ?? null;
        } catch {
          /* answered as unsupported */
        }
        const ok = typeof id === "string" && id.length > 0;
        return answer(200, { catalog_id: id, supported: ok, required_update: !ok });
      }
      if (req.method === "POST" && p === "/inference/stream") {
        let round = {};
        try {
          round = JSON.parse(body);
        } catch {
          /* answered in words */
        }
        const reply = replyFor(round);
        setTimeout(() => {
          answered.push({ t: Date.now(), kind: reply.kind });
          if (reply.status) {
            seen.push(`${new Date().toISOString()} POST ${p} ${reply.status} (${reply.kind})`);
            res.writeHead(reply.status, { ...cors, "Content-Type": "application/json" });
            res.end(JSON.stringify({ detail: "This build must be updated." }));
            return;
          }
          if (round?.history_mode === "client") reply.result.history_mode = "client";
          seen.push(`${new Date().toISOString()} POST ${p} 200 (${reply.kind})`);
          res.writeHead(200, {
            ...cors,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            "X-Request-ID": `qa97-${seq}`,
          });
          res.end(`event: result\r\ndata: ${JSON.stringify(reply.result)}\r\n\r\n`);
        }, reply.hold);
        return;
      }
      answer(503, { detail: "attention QA stand-in: no service here" });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(API_PORT, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${API_PORT}`,
        seen,
        answered,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    );
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The shell, the page, the app, the test window and the boxes.

function tauriConfig() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  return {
    identifier: IDENTIFIER,
    build: {
      devUrl: `http://127.0.0.1:${PAGE_PORT}`,
      beforeDevCommand: "",
      beforeBuildCommand: "",
    },
    app: { windows: conf.app.windows.map((w) => ({ ...w, title: WINDOW_TITLE })) },
    plugins: { "deep-link": { desktop: { schemes: [LINK_SCHEME] } } },
  };
}

function exePath() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const target = process.env.CARGO_TARGET_DIR || path.join(root, "src-tauri", "target");
  return path.join(target, "debug", `${conf.mainBinaryName || conf.productName}.exe`);
}

function buildShell() {
  const t0 = Date.now();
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
  writeFileSync(path.join(runDir, "cargo-build.log"), `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  if (r.status !== 0) throw new Error(`cargo build failed (${r.status}); see cargo-build.log`);
  return { ms: Date.now() - t0, exe: exePath(), builtAt: statSync(exePath()).mtime.toISOString() };
}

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
    server: { host: "127.0.0.1", port: PAGE_PORT, strictPort: true, hmr: false, ws: false },
  });
  await server.listen();
  return server;
}

function launchApp(label) {
  const chunks = [];
  const child = spawn(exePath(), [], {
    cwd: root,
    env: cleanEnv({
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
      WEBVIEW2_USER_DATA_FOLDER: path.join(runDir, "webview"),
      RUST_LOG: process.env.RUST_LOG || "info",
    }),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
  });
  child.stdout.on("data", (d) => chunks.push(d));
  child.stderr.on("data", (d) => chunks.push(d));
  child.on("exit", () =>
    writeFileSync(path.join(runDir, `app-${label}.log`), Buffer.concat(chunks)),
  );
  return child;
}
const running = (child) => !!child && child.exitCode === null && child.signalCode === null;

/** The test window: it stands in front of the app, and hears what the shell is told (window.ps1, the builder's). */
function startWindow() {
  const events = [];
  const waiters = [];
  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-STA",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(here, "window.ps1"),
      "-Log",
      path.join(runDir, "shell.jsonl"),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let partial = "";
  child.stdout.on("data", (d) => {
    partial += d.toString();
    const lines = partial.split(/\r?\n/);
    partial = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim().startsWith("{")) continue;
      const event = JSON.parse(line);
      events.push(event);
      for (const w of [...waiters])
        if (w.match(event)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(event);
        }
    }
  });
  const next = (match, ms = 15_000) =>
    new Promise((resolve, reject) => {
      const found = events.find(match);
      if (found) return resolve(found);
      const w = { match, resolve };
      waiters.push(w);
      setTimeout(() => {
        if (waiters.includes(w)) {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error("the test window did not answer"));
        }
      }, ms);
    });
  return {
    events,
    child,
    ready: () => next((e) => e.event === "ready", 60_000),
    async command(line, event) {
      // The test window stamps its answers with .NET Framework's clock, which follows the system timer tick (up to 15.6 ms
      // behind node's precise clock): an answer that comes at once can carry a time just before the command was sent.
      const since = Date.now() - 50;
      child.stdin.write(`${line}\n`);
      return next((e) => e.event === event && e.t >= since);
    },
  };
}

/** box.ps1: the app's system boxes (read, answered by their buttons' messages), and its taskbar button. */
function box(kind, pid, extra = []) {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(here, "box.ps1"),
      "-Kind",
      kind,
      ...(pid ? ["-ProcessId", String(pid)] : []),
      ...extra.map(String),
    ],
    { encoding: "utf8", windowsHide: true },
  );
  const line = (r.stdout || "").trim().split(/\r?\n/).pop() ?? "";
  try {
    return JSON.parse(line);
  } catch {
    return { ok: false, reason: `box.ps1 printed: ${(r.stdout + r.stderr).slice(0, 400)}` };
  }
}

// ---------------------------------------------------------------------------------------------------------------

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this check reads the Windows shell");

  const head = git("rev-parse", "HEAD").stdout.trim();
  const pageCommit = arg("page-commit", head);
  report.build = {
    worktree: root,
    head,
    clean: git("status", "--short").stdout.trim() === "",
    page: PAGE,
    pageCommit,
    // The page is this worktree's src/ as it is on disk: say which commit's src/ that is.
    srcIsPageCommit: git("diff", "--quiet", pageCommit, "--", "src").status === 0,
    shellIsHeadShell: git("diff", "--quiet", head, "--", "src-tauri").status === 0,
    // A page changed on purpose (a line broken to show the checks can fail) says what was changed.
    srcChange: arg("src-change") || null,
    srcDiff: git("diff", "--stat", pageCommit, "--", "src").stdout.trim() || null,
  };
  process.env.ARTDADDY_BUILD ??= `${PAGE}@${pageCommit.slice(0, 12)}`;
  if (!report.build.srcIsPageCommit && !report.build.srcChange)
    throw new Error(`src/ on disk is not ${pageCommit}'s src/: name the page's commit`);
  const linkBefore = spawnSync(
    "reg",
    ["query", "HKCU\\Software\\Classes\\artdaddy\\shell\\open\\command", "/ve"],
    {
      encoding: "utf8",
    },
  ).stdout.trim();

  const win = startWindow();
  const ready = await win.ready();
  check("the test window hears the shell", ready.hooked, { window: ready.hwnd });
  const before = await win.command("fg", "fg");
  note(`in front before the run: pid ${before.foreground.pid}`);
  await win.command("selfflash", "selfflash");
  await sleep(2500);
  check(
    "the shell reports a flash (the test window's own, before anything relies on it)",
    win.events.some((e) => e.event === "flash" && e.hwnd === ready.hwnd),
  );

  // Made once and kept between runs (reports/ is ignored by git): a busy 150 s picture takes a while to encode.
  const media = busyClip(path.join(root, "reports", "qa", "attention", "media"), { seconds: 150 });
  mkdirSync(path.dirname(EXPORT_FILE), { recursive: true });
  const backend = await startBackend();
  const page = await startPage(backend.url);
  let app = null;
  let d = null;
  let appHwnd = null;
  let hasRecord = false;
  const made = {};
  let taskbar = null;
  /** The app's own record of each ask (lib/attention.ts, capped at 50), kept in the report before the app quits. */
  const keepRecord = async () => {
    if (!hasRecord || !d || !running(app)) return;
    const seen = new Set((report.attention ?? []).map((r) => `${r.at}:${r.outcome}`));
    for (const r of await d.eval(`window.__artdaddyTest.attention()`))
      if (!seen.has(`${r.at}:${r.outcome}`)) (report.attention ??= []).push(r);
  };

  const connect = async (label) => {
    app = launchApp(label);
    const child = app;
    report.build.launches = [
      ...(report.build.launches ?? []),
      { label, pid: child.pid, at: new Date().toISOString() },
    ];
    d = await connectPage(CDP_PORT, 120_000, () => !running(child));
    await d.waitFor(
      `[...document.querySelectorAll('button')].some(b => (b.innerText ?? '').trim() === 'File')`,
      300_000,
    );
    // The speech model is not wanted by this check (App.tsx fetches it 3 s in, unless declined).
    await d
      .eval(`import('/src/tools/modelDecline.ts').then((m) => { m.declineModel(); return true; })`)
      .catch(() => {});
    await d.waitFor(`!!window.__artdaddyTest?.editor`, 30_000);
    hasRecord = await d.eval(`typeof window.__artdaddyTest?.attention === 'function'`);
    const found = await win.command(`find ${child.pid}`, "found");
    const w = found.windows.find((x) => x.title === WINDOW_TITLE);
    if (!w) throw new Error(`the app's window was not found: ${JSON.stringify(found.windows)}`);
    appHwnd = w.hwnd;
  };

  /** Remove these projects through the app's own removal (folder and list entry); the open one is closed first. */
  async function removeProjects(ids) {
    // Nothing may stand in the way: a box left open, a dialog, the update-required screen (it takes no clicks).
    try {
      for (const b of box("list", app.pid).boxes ?? []) {
        if (!box("press", app.pid, ["-Hwnd", b.hwnd, "-Id", 2]).ok)
          box("press", app.pid, ["-Hwnd", b.hwnd, "-Id", 1001]);
      }
    } catch {
      /* nothing open */
    }
    await d
      .eval(
        `import('/src/store/closeCoordinator.ts').then(({ useCloseCoordinator }) => { useCloseCoordinator.getState().clearPending(); return true; })`,
      )
      .catch(() => {});
    await d
      .eval(
        `import('/src/update/compatibility.ts').then(async ({ useCompatibility }) => { if (useCompatibility.getState().status !== 'allowed') await useCompatibility.getState().check(); return useCompatibility.getState().status; })`,
      )
      .catch(() => {});
    if (await d.eval("location.pathname.startsWith('/p/')")) {
      await d.key("Escape");
      await d.clickText("File", { sel: "button" });
      await d.clickText("Close Project", { sel: "button,[role=menuitem]" });
      await d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      await sleep(400);
    }
    const out = [];
    for (const id of ids.filter((x) => x && x.startsWith(`${PREFIX}_`))) {
      const result = await d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            return useProjects.getState().removePermanently(${JSON.stringify(id)}).then(() => 'ok', (e) => 'threw: ' + e);
          })`,
        )
        .catch((e) => `threw: ${e.message}`);
      out.push({ id, result, gone: !existsSync(path.join(projectsRoot(), id)) });
    }
    return out;
  }
  const projectDir = (id) => path.join(projectsRoot(), id);

  try {
    report.build.shell = buildShell();
    await connect("run");
    report.build.pid = app.pid;
    report.build.commandLine = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${app.pid}").CommandLine`,
      ],
      { encoding: "utf8" },
    ).stdout.trim();
    report.build.version = await d.eval(
      `window.__TAURI_INTERNALS__.invoke('plugin:app|version').catch((e) => 'unknown: ' + e)`,
    );
    report.build.window = appHwnd;
    report.build.attentionRecord = hasRecord;
    note(`the page ${hasRecord ? "keeps" : "does not keep"} an attention record`);
    const tb = box("taskbar", 0, ["-Name", WINDOW_TITLE]);
    // Buttons grouped by program are named after the program ("artdaddy - 1 running window"), not the window: that
    // one is taken only when it is the only such button (an installed ArtDaddy has one of the same name).
    const byProgram = tb.buttons?.length
      ? []
      : (box("taskbar", 0, ["-Name", "artdaddy - "]).buttons ?? []).filter((b) =>
          /^artdaddy - /i.test(b.name),
        );
    taskbar = tb.buttons?.[0] ?? (byProgram.length === 1 ? byProgram[0] : null);
    note(
      `the app's taskbar button: ${taskbar ? JSON.stringify(taskbar) : `not found (${tb.reason ?? `no button named ${WINDOW_TITLE}; ${byProgram.length} named artdaddy`})`}`,
    );

    // What an earlier run left, removed through the app first.
    const leftovers =
      await d.eval(`import('/src/store/projects.ts').then(async ({ useProjects }) => {
      await useProjects.getState().refresh();
      return useProjects.getState().projects.map((p) => p.id).filter((id) => id.startsWith(${JSON.stringify(`${PREFIX}_`)}));
    })`);
    if (leftovers.length) report.leftoversRemoved = await removeProjects(leftovers);

    // ---------------------------------------------------------------------------------------------------------
    // Moving the front, and reading what the app and the shell said.

    const focusState = () =>
      d.eval(`Promise.all([
        document.hasFocus(),
        window.__TAURI_INTERNALS__.invoke('plugin:window|is_focused', { label: 'main' }).catch(() => null),
      ]).then(([page, system]) => ({ page, system }))`);
    const focused = async () => {
      const { page, system } = await focusState();
      return page === true || system === true;
    };
    /** The person comes to the app's window (as a click on its taskbar button does). Resolves with when the shell saw it. */
    const toFront = async () => {
      const since = Date.now();
      await win.command(`give ${appHwnd}`, "give");
      const end = Date.now() + 10_000;
      while (!(await focused())) {
        if (Date.now() > end)
          throw new Error(
            `the app did not come to the front: ${JSON.stringify(await focusState())}`,
          );
        await sleep(150);
      }
      const act = win.events.find(
        (e) => e.event === "activated" && e.hwnd === appHwnd && e.t >= since - 1,
      );
      return act?.t ?? Date.now();
    };
    /** The person turns to another window. */
    const behind = async () => {
      await win.command("front", "front");
      const end = Date.now() + 10_000;
      while (await focused()) {
        if (Date.now() > end)
          throw new Error(`the app stayed in front: ${JSON.stringify(await focusState())}`);
        await sleep(150);
      }
    };
    const outcomesSince = async (t) =>
      hasRecord
        ? (await d.eval(`window.__artdaddyTest.attention()`))
            .filter((r) => r.at >= t - 20)
            .map((r) => r.outcome)
        : null;
    const flashes = (from, to = Infinity) =>
      win.events.filter(
        (e) => e.event === "flash" && e.hwnd === appHwnd && e.t >= from && e.t <= to,
      );
    /** What the app and the shell said of a wait that began at t0. */
    const said = async (t0) => {
      const f = flashes(t0);
      return {
        outcomes: await outcomesSince(t0),
        flashes: f.length,
        firstFlashMs: f.length ? f[0].t - t0 : null,
      };
    };
    const asked = (s) =>
      s.outcomes ? s.outcomes.filter((o) => o === "requested").length === 1 : true;
    const quiet = (s) =>
      s.outcomes ? s.outcomes.length > 0 && s.outcomes.every((o) => o === "in_front") : true;
    /** The request was taken back: by the person's return ("withdrawn") or, from the second round on, by the end of
     *  the last wait it covered ("ended": a box answered at the box ends its wait as the window takes the front). */
    const takenBack = (outcomes) =>
      !outcomes || outcomes.some((o) => o === "withdrawn" || o === "ended");
    /** The person comes back: the request is taken back and the shell stops flashing the window. */
    const comeBack = async (name, t0) => {
      const since = Date.now();
      const at = await toFront();
      await sleep(AFTER_BACK_MS);
      const after = flashes(at + IN_FLIGHT_MS);
      const last = flashes(t0, at + IN_FLIGHT_MS).pop();
      const outcomes = await outcomesSince(since);
      att(
        `${name}: back at the window, the request is taken back and the taskbar stops flashing`,
        after.length === 0 && (!outcomes || outcomes.includes("withdrawn")),
        {
          outcomes,
          flashesAfterBack: after.length,
        },
      );
      if (last)
        recordTime(
          "attention: back at the window to the taskbar's last flash",
          Math.max(0, last.t - at),
        );
      return { at, after: after.length, outcomes };
    };
    /** The person comes back by the taskbar while one of the app's system boxes is open: Windows brings the box
     *  forward (the window under it is disabled). They answer it there (button `id`); the box goes and the app's
     *  window has the front again. */
    const backToBox = async (name, b, t0, id) => {
      const toBox = Date.now();
      await win.command(`give ${b.hwnd}`, "give");
      await sleep(AFTER_BACK_MS);
      const boxFront = win.events.find(
        (e) => e.event === "activated" && e.hwnd === b.hwnd && e.t >= toBox - 1,
      );
      const atBox = (boxFront?.t ?? toBox) + IN_FLIGHT_MS;
      const whileAtBox = flashes(atBox).length;
      att(`${name}: the person is back at the box, the taskbar stops flashing`, whileAtBox === 0, {
        boxActivated: !!boxFront,
        flashesWhileAtTheBox: whileAtBox,
        outcomes: await outcomesSince(toBox),
      });
      const last = flashes(t0, atBox).pop();
      if (last && boxFront)
        recordTime(
          "attention: back at a system box of the app to the taskbar's last flash",
          Math.max(0, last.t - boxFront.t),
        );
      const answeredAt = Date.now();
      answerBox(b, id);
      await sleep(AFTER_BACK_MS);
      const afterAnswer = flashes(answeredAt + IN_FLIGHT_MS).length;
      const outcomes = await outcomesSince(toBox);
      att(
        `${name}: answered there, the window has the front, the request is taken back and nothing flashes`,
        afterAnswer === 0 && takenBack(outcomes),
        { focus: await focusState(), outcomes, flashesAfterTheAnswer: afterAnswer },
      );
    };
    const shot = (name) =>
      d
        .screenshot(path.join(runDir, `${name.replace(/[^\w]+/g, "-").slice(0, 60)}.png`))
        .catch(() => {});
    /** A click made by the page's own code (element.click()): it moves no focus, so it can happen behind. */
    const press = async (what, js) => {
      const ok = await d.eval(
        `(() => { const e = ${js}; if (!e) return false; e.click(); return true; })()`,
      );
      if (!ok) throw new Error(`nothing to press: ${what}`);
    };
    const buttonText = (text, within = "document") =>
      `[...${within}.querySelectorAll('button')].find((b) => (b.innerText ?? '').trim() === ${JSON.stringify(text)})`;
    const modal = `document.querySelector('[role="dialog"][aria-modal="true"]')`;

    /** Wait for a system box of the app whose text has `words`. */
    const waitBox = async (words, ms = 20_000) => {
      const end = Date.now() + ms;
      for (;;) {
        const r = box("list", app.pid);
        const hit = (r.boxes ?? []).find((b) => `${b.title}\n${b.text}`.includes(words));
        if (hit) {
          report.boxes.push({ at: new Date().toISOString(), ...hit });
          return hit;
        }
        if (Date.now() > end)
          throw new Error(`no box saying "${words}" came: ${JSON.stringify(r.boxes ?? r)}`);
        await sleep(300);
      }
    };
    const answerBox = (b, id) => {
      const r = box("press", app.pid, ["-Hwnd", b.hwnd, "-Id", id]);
      if (!r.ok) throw new Error(`the box did not take button ${id}: ${JSON.stringify(r)}`);
      return r;
    };
    /** Close whatever system box is still open (a scenario that stopped half-way), as Cancel: the plugin's own Cancel
     *  (2) or, on a box with its own labels, the Cancel one (1001). */
    const sweepBoxes = () => {
      for (const b of box("list", app.pid).boxes ?? []) {
        const r = box("press", app.pid, ["-Hwnd", b.hwnd, "-Id", 2]);
        if (!r.ok) box("press", app.pid, ["-Hwnd", b.hwnd, "-Id", 1001]);
      }
    };
    /** The taskbar button's pixels, `count` pictures `every` ms apart. */
    const grabs = (label, count, every) =>
      taskbar
        ? box("grabs", 0, [
            "-Rect",
            `${taskbar.x},${taskbar.y},${taskbar.w},${taskbar.h}`,
            "-Count",
            count,
            "-EveryMs",
            every,
            "-OutDir",
            path.join(runDir, "taskbar", label),
          ])
        : null;

    const savedTimeline = (id) => {
      try {
        return JSON.parse(
          readFileSync(path.join(projectDir(id), "internals", "timeline.json"), "utf8"),
        );
      } catch {
        return null;
      }
    };
    const clipCount = (tl) => (tl?.tracks ?? []).reduce((n, t) => n + (t.clips ?? []).length, 0);
    const listed = () =>
      d.eval(`import('/src/store/projects.ts').then(async ({ useProjects }) => {
        await useProjects.getState().refresh();
        return useProjects.getState().projects.map((p) => ({ id: p.id, name: p.name }));
      })`);

    const composer = 'textarea[placeholder="Message the editor…"]';
    const composerReady = () =>
      d.waitFor(
        `!!document.querySelector(${JSON.stringify(composer)}) && !document.querySelector(${JSON.stringify(composer)}).disabled`,
        60_000,
      );
    /** The person types a request in the chat (the window is in front: they are typing). */
    const sendPrompt = async (text) => {
      await composerReady();
      await d.click(composer);
      await d.type(text);
      await d.key("Enter");
      await d.waitFor(`!document.querySelector(${JSON.stringify(composer)}).value`, 10_000);
    };

    // ---------------------------------------------------------------------------------------------------------
    // Set-up: two spare projects (made through the app's store), then the one the person works in, made through
    // File > New Project with its canvas chosen (9:16), and the assistant switched on (no server says who is signed in).

    // The assistant is switched on before the project opens: the change re-draws the screen, and a file handed to a
    // file input in the middle of that is lost (it happened to two runs on 2 Dec).
    await d.eval(
      `import('/src/store/auth.ts').then((m) => { m.useAuth.setState({ status: 'unlocked' }); return true; })`,
    );
    const spares = await d.eval(`import('/src/store/projects.ts').then(async ({ useProjects }) => {
      const a = await useProjects.getState().create(${JSON.stringify(`${PREFIX} keep`)}, '16:9');
      const b = await useProjects.getState().create(${JSON.stringify(`${PREFIX} trash`)}, '16:9');
      return [a.id, b.id];
    })`);
    made.keep = spares[0];
    made.trash = spares[1];
    await toFront();
    await d.key("Escape");
    await d.clickText("File", { sel: "button" });
    await d.clickText("New Project…", { sel: "button,[role=menuitem]" });
    const nameBox = 'input[placeholder="Project name…"]';
    await d.waitFor(`!!document.querySelector(${JSON.stringify(nameBox)})`);
    await d.click(nameBox);
    await d.type(`${PREFIX} main`);
    await d.select('select[aria-label="Aspect"]', "9:16");
    await d.clickText("Create", { sel: "button" });
    made.main = await d.waitFor(
      "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
      120_000,
    );
    await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
    await d.eval(
      `import('/src/store/auth.ts').then((m) => { m.useAuth.setState({ status: 'unlocked' }); return true; })`,
    );
    await sleep(1500);
    const project = { id: made.main, dir: projectDir(made.main) };
    /** Import the file the way the library's input takes it (copied into the project), judged on library.json. The
     *  library's input is the first of the page's file inputs; should a try take nothing, the next is handed the file. */
    const importMedia = async (file) => {
      const libraryFile = path.join(project.dir, "internals", "library.json");
      const want = path.basename(file);
      const found = () => {
        try {
          return (JSON.parse(readFileSync(libraryFile, "utf8")).clips ?? []).find(
            (c) => c.filename === want,
          );
        } catch {
          return undefined;
        }
      };
      const sel = `input[type=file][accept*="video"]`;
      await d.cdp.send("DOM.enable").catch(() => {});
      for (let attempt = 0; attempt < 3; attempt++) {
        const n = await d.eval(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
        const index = n ? attempt % n : 0;
        const { result } = await d.cdp.send("Runtime.evaluate", {
          expression: `document.querySelectorAll(${JSON.stringify(sel)})[${index}]`,
        });
        if (result?.objectId)
          await d.cdp.send("DOM.setFileInputFiles", { files: [file], objectId: result.objectId });
        const end = Date.now() + 90_000;
        while (Date.now() < end) {
          const hit = found();
          if (hit) return hit;
          await sleep(400);
        }
        note(`import: try ${attempt + 1} (file input ${index} of ${n}) took nothing in 90 s`);
      }
      throw new Error(`${want} never reached the library`);
    };
    const entry = await importMedia(media);
    const ref =
      path.isAbsolute(String(entry.path)) || /^[A-Za-z]:[\\/]/.test(String(entry.path))
        ? entry.id
        : entry.path;
    const canvasNow = () => savedTimeline(made.main)?.canvas ?? null;
    note(
      `project ${made.main}: canvas ${JSON.stringify(canvasNow())}; the clip is ${ref} (1920x1080, 150 s)`,
    );

    const timelineHasClips = `(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).some((t) => (t.clips ?? []).length > 0)`;
    /** A clip on the timeline, for the groups that need one when the canvas group did not run. */
    const ensureClip = async () => {
      if (clipCount(savedTimeline(made.main)) > 0) return;
      await toFront();
      const placing = d.eval(
        `window.__artdaddyTest.editor.getState().addClip(${JSON.stringify(ref)}, 'v1', 0).then(() => 'ok', (e) => 'threw: ' + e)`,
      );
      const b = await waitBox("Clip and project differ", 8_000).catch(() => null);
      if (b) answerBox(b, 1000);
      await placing;
      await d.waitFor(timelineHasClips, 20_000);
    };
    /** The assistant's answers in words so far: each round after a tool call ends with one more. */
    const wordsSoFar = () =>
      d.eval(`(document.body.innerText.match(/All right\\./g) ?? []).length`);
    const moreWords = async (than, ms = 60_000) =>
      d.waitFor(`(document.body.innerText.match(/All right\\./g) ?? []).length > ${than}`, ms);

    const group = async (name, fn) => {
      if (!wants(name)) return;
      console.log(`--- ${name}`);
      try {
        await fn();
      } catch (e) {
        check(`${name}: the group ran to its end`, false, {
          error: String(e?.stack ?? e).slice(0, 800),
        });
        await shot(`error-${name}`);
        try {
          sweepBoxes();
        } catch {
          /* nothing open */
        }
      }
    };

    // ---------------------------------------------------------------------------------------------------------
    await group("canvas", async () => {
      check(
        "the project's canvas is the one chosen (9:16)",
        canvasNow()?.width === 1080 && canvasNow()?.height === 1920,
        { canvas: canvasNow() },
      );
      // In front: the library's door (addClip), as a person dragging the clip in.
      await toFront();
      let t0 = Date.now();
      const placing = d.eval(
        `window.__artdaddyTest.editor.getState().addClip(${JSON.stringify(ref)}, 'v1', 0).then(() => 'ok', (e) => 'threw: ' + e)`,
      );
      let b = await waitBox("Clip and project differ");
      await sleep(BOX_OPEN_MS);
      let s = await said(t0);
      att(
        "canvas box, window in front: nothing asked, nothing flashes",
        quiet(s) && s.flashes === 0,
        s,
      );
      check(
        "the box offers Change to Match and Keep Current",
        b.buttons.includes("Change to Match") && b.buttons.includes("Keep Current"),
        { buttons: b.buttons, text: b.text },
      );
      answerBox(b, 1001);
      check("Keep Current: the clip is placed", (await placing) === "ok");
      await d.waitFor(timelineHasClips, 20_000);
      await sleep(1500);
      check(
        "Keep Current: the canvas stays 1080x1920, with the clip on it",
        canvasNow()?.width === 1080 &&
          canvasNow()?.height === 1920 &&
          clipCount(savedTimeline(made.main)) >= 1, // the picture and its sound: one clip or two
        {
          canvas: canvasNow(),
          clips: clipCount(savedTimeline(made.main)),
        },
      );
      // Undo the placement, so the timeline is empty and the question can be asked again.
      await d.eval(`window.__artdaddyTest.editor.getState().undo().then(() => true)`);
      await d.waitFor(`!${timelineHasClips}`, 20_000);
      await sleep(1500);

      // Behind another window: a clip arrives by the drop's door (addClips), as a file dropped from Explorer onto the
      // app's window in the background does.
      await behind();
      t0 = Date.now();
      const dropping = d.eval(
        `window.__artdaddyTest.editor.getState().addClips([${JSON.stringify(ref)}], 'v1', 0).then(() => 'ok', (e) => 'threw: ' + e)`,
      );
      b = await waitBox("Clip and project differ");
      const boxAt = Date.now();
      await sleep(BOX_OPEN_MS);
      s = await said(t0);
      att(
        "canvas box, window behind: asked before the box opens, and the taskbar flashes",
        asked(s) && s.flashes > 0,
        s,
      );
      if (s.firstFlashMs !== null)
        recordTime(
          "attention: a system box opens behind another window to the first taskbar flash",
          s.firstFlashMs,
        );
      note(`canvas box behind: the box was found ${boxAt - t0} ms after the clip arrived`);
      // The person comes back by the taskbar: Windows brings the box forward (the window under it is disabled).
      const toBox = Date.now();
      await win.command(`give ${b.hwnd}`, "give");
      await sleep(AFTER_BACK_MS);
      const boxFront = win.events.find(
        (e) => e.event === "activated" && e.hwnd === b.hwnd && e.t >= toBox - 1,
      );
      const whileAtBox = flashes((boxFront?.t ?? toBox) + IN_FLIGHT_MS);
      att(
        "canvas box: the person is back at the box, the taskbar stops flashing",
        whileAtBox.length === 0,
        {
          boxActivated: !!boxFront,
          flashesWhileAtTheBox: whileAtBox.length,
          outcomes: await outcomesSince(toBox),
        },
      );
      // They answer it there: the box goes, and the app's window has the front.
      const answeredAt = Date.now();
      answerBox(b, 1000);
      check("Change to Match: the clip is placed", (await dropping) === "ok");
      await d.waitFor(timelineHasClips, 20_000);
      await sleep(AFTER_BACK_MS);
      check(
        "Change to Match: the canvas becomes the clip's 1920x1080",
        canvasNow()?.width === 1920 &&
          canvasNow()?.height === 1080 &&
          clipCount(savedTimeline(made.main)) >= 1, // the picture and its sound: one clip or two
        {
          canvas: canvasNow(),
          clips: clipCount(savedTimeline(made.main)),
        },
      );
      const afterAnswer = flashes(answeredAt + IN_FLIGHT_MS);
      const outcomes = await outcomesSince(toBox);
      att(
        "canvas box: answered, the window has the front, the request is taken back and nothing flashes",
        afterAnswer.length === 0 && takenBack(outcomes),
        {
          focus: await focusState(),
          outcomes,
          flashesAfterTheAnswer: afterAnswer.length,
        },
      );
    });

    // ---------------------------------------------------------------------------------------------------------
    await group("approval", async () => {
      await toFront();
      await sendPrompt("Make a picture for the opening.");
      await behind();
      const base = grabs("approval-before", 3, 200);
      const t0 = Date.now();
      await d.waitFor(`document.body.innerText.includes('wants to:')`, 60_000);
      const landed = backend.answered.filter((a) => a.kind === "picture").pop()?.t ?? t0;
      const during = grabs("approval-flashing", 10, 200);
      await sleep(SETTLE_MS);
      const s = await said(t0);
      att(
        "approval, window behind another: asked, and the taskbar flashes",
        asked(s) && s.flashes > 0,
        s,
      );
      const first = flashes(landed)[0];
      if (first)
        recordTime(
          "attention: an approval lands behind another window to the first taskbar flash",
          first.t - landed,
        );
      if (during) {
        const baseHash = base?.frames?.[0]?.hash;
        att(
          "what a person sees: the taskbar button changes while it flashes",
          during.distinct >= 2 || during.frames.some((f) => f.hash !== baseHash),
          {
            distinctWhileFlashing: during.distinct,
            means: during.frames.map((f) => f.mean.join(",")),
            before: base?.frames?.map((f) => f.mean.join(",")),
          },
        );
      } else note("the taskbar button was not found: what a person sees there is not captured");
      const back = await comeBack("approval", t0);
      if (taskbar) {
        const after = grabs("approval-back", 6, 200);
        att(
          "what a person sees: the taskbar button is steady once they are back",
          after?.distinct === 1,
          { distinctAfterBack: after?.distinct },
        );
      }
      check(
        "the approval is on screen when the person is back",
        await d.eval(`document.body.innerText.includes('wants to:')`),
        { backAt: back.at },
      );
      await shot("approval-on-return");
      const wordsBefore = await wordsSoFar();
      await press("Deny", buttonText("Deny"));
      await d.waitFor(`!document.body.innerText.includes('wants to:')`, 30_000);
      await moreWords(wordsBefore);
    });

    // ---------------------------------------------------------------------------------------------------------
    // Two waits, and the person is right there: they are answering one of the app's own system boxes (in front) when
    // the approval lands. The app is in front, so nothing should flash. (A system box takes the focus from the page
    // and the window, which is what lib/attention.ts reads.)
    await group("twowaits", async () => {
      await toFront();
      await d.key("Escape");
      const wordsBefore = await wordsSoFar();
      await sendPrompt("Make a slow picture for the closing.");
      await d.eval(`import('/src/store/closeCoordinator.ts').then(({ useCloseCoordinator }) => {
        useCloseCoordinator.getState().setPending({ failedId: ${JSON.stringify(made.main)}, target: null, exit: false, kind: 'unsaved' });
        return true;
      })`);
      await d.waitFor(`document.body.innerText.includes('Save changes before closing?')`, 10_000);
      await d.clickText("Discard changes", { sel: '[role="dialog"][aria-modal="true"] button' });
      const b = await waitBox("Discard unsaved changes");
      const boxSeen = Date.now();
      await d.waitFor(`document.body.innerText.includes('wants to:')`, 60_000);
      const landed = backend.answered.filter((a) => a.kind === "picture").pop()?.t ?? Date.now();
      await sleep(SETTLE_MS);
      const s = await said(landed - 50);
      const valid = landed > boxSeen;
      if (!valid)
        note(
          `twowaits: the approval landed before the box was seen open (${boxSeen - landed} ms): not judged`,
        );
      else {
        const detail = {
          ...s,
          focus: await focusState(),
          boxOpenBeforeItLandedMs: landed - boxSeen,
        };
        // What a person sees, and what the app did: judged apart, as a request Windows ignores shows nothing here.
        att(
          "two waits: the approval lands while the person answers the app's own box in front: nothing flashes",
          s.flashes === 0,
          detail,
        );
        att(
          "two waits: the approval lands while the person answers the app's own box in front: the app asks nothing",
          !s.outcomes || !s.outcomes.includes("requested"),
          detail,
        );
      }
      const answered = Date.now();
      answerBox(b, 2);
      await sleep(AFTER_BACK_MS);
      att(
        "two waits: once the box is answered, nothing flashes",
        flashes(answered + IN_FLIGHT_MS).length === 0,
        {
          flashesAfterTheBox: flashes(answered + IN_FLIGHT_MS).length,
          outcomes: await outcomesSince(answered),
          focus: await focusState(),
        },
      );
      await press("Cancel", buttonText("Cancel", modal));
      await d.waitFor(`!document.body.innerText.includes('Save changes before closing?')`, 10_000);
      await press("Deny", buttonText("Deny"));
      await d.waitFor(`!document.body.innerText.includes('wants to:')`, 30_000);
      await moreWords(wordsBefore);
    });

    // ---------------------------------------------------------------------------------------------------------
    await group("continue", async () => {
      await toFront();
      await sendPrompt("Look over the timeline for me.");
      await behind();
      const t0 = Date.now();
      await d.waitFor(`document.body.innerText.includes('continue to iterate?')`, 90_000);
      await sleep(SETTLE_MS);
      const s = await said(t0);
      att(
        "Continue pause, window behind another: asked, and the taskbar flashes",
        asked(s) && s.flashes > 0,
        s,
      );
      await comeBack("Continue pause", t0);
      await shot("continue-on-return");
      const wordsBefore = await wordsSoFar();
      await d.clickText("▶ Continue", { sel: "button" });
      await d.waitFor(`!document.body.innerText.includes('continue to iterate?')`, 30_000);
      await moreWords(wordsBefore);
      await composerReady();
    });

    // ---------------------------------------------------------------------------------------------------------
    await group("question", async () => {
      await ensureClip();
      await toFront();
      const undoPc = await pcSays(d, { available_memory_bytes: 50_000_000 });
      try {
        await sendPrompt("Export the video to a file.");
        await behind();
        const t0 = Date.now();
        const QUESTION = "[data-export-question] [role=dialog]";
        await d.waitFor(`!!document.querySelector('${QUESTION}')`, 90_000);
        const shownAt = Date.now();
        await sleep(SETTLE_MS);
        const s = await said(t0);
        att(
          "the export check's question, window behind another: asked, and the taskbar flashes",
          asked(s) && s.flashes > 0,
          { ...s, questionAfterMs: shownAt - t0 },
        );
        await comeBack("export question", t0);
        const title = await d.eval(
          `document.querySelector('${QUESTION}')?.getAttribute('aria-label') ?? null`,
        );
        check(
          "the question is on screen when the person is back",
          title === "Not enough free memory",
          { title },
        );
        await shot("question-on-return");
        const wordsBefore = await wordsSoFar();
        await d.clickText("Cancel", { sel: `${QUESTION} button` });
        await d.waitFor(`!document.querySelector('${QUESTION}')`, 10_000);
        await moreWords(wordsBefore);
        await sleep(1500);
        check(
          "Cancel: nothing is exported",
          !existsSync(EXPORT_FILE) && exportProcesses().length === 0,
        );
      } finally {
        await undoPc();
      }
      await composerReady();
    });

    // ---------------------------------------------------------------------------------------------------------
    await group("projects", async () => {
      const keepName = `${PREFIX} keep`;
      const trashName = `${PREFIX} trash`;
      const renamed = `${PREFIX} renamed`;
      const rowButton = (name, title) =>
        `[...document.querySelectorAll('button')].find((b) => (b.innerText ?? '').trim() === ${JSON.stringify(name)})?.parentElement?.querySelector('button[title=${JSON.stringify(title)}]')`;
      await toFront();
      await d.key("Escape");
      await d.clickText("File", { sel: "button" });
      await d.clickText("Open Project…", { sel: "button,[role=menuitem]" });
      await d.waitFor(
        `!!(${rowButton(keepName, "Delete")}) && !!(${rowButton(trashName, "Delete")})`,
        15_000,
      );

      // Behind: Delete; the person comes back to the box and answers Cancel there.
      await behind();
      let t0 = Date.now();
      await press("Delete", rowButton(keepName, "Delete"));
      let b = await waitBox("to the trash");
      await sleep(BOX_OPEN_MS);
      let s = await said(t0);
      att(
        "Delete project box, window behind another: asked before it opens, and the taskbar flashes",
        asked(s) && s.flashes > 0,
        s,
      );
      check(
        "the box names the project and the trash",
        b.text.includes(`Move "${keepName}" to the trash?`),
        { text: b.text, buttons: b.buttons },
      );
      await backToBox("Delete project box", b, t0, 2);
      let list = await listed();
      check(
        "Cancel: the project stays, in the list and on disk",
        list.some((p) => p.id === made.keep) && existsSync(projectDir(made.keep)),
        {
          listed: list.some((p) => p.id === made.keep),
        },
      );
      await toFront();

      // In front: Delete, then OK. A real click on that row's button (the list also holds the owner's projects: nothing
      // else in it is ever pressed).
      t0 = Date.now();
      const at = await d.eval(
        `(() => { const e = ${rowButton(trashName, "Delete")}; if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
      );
      if (!at) throw new Error(`no Delete button on the row of ${trashName}`);
      await d.clickAtPoint(at.x, at.y);
      b = await waitBox("to the trash");
      if (!b.text.includes(`"${trashName}"`)) {
        answerBox(b, 2);
        throw new Error(`the Delete box named another project: ${b.text.split("\n")[0]}`);
      }
      await sleep(1500);
      s = await said(t0);
      att(
        "Delete project box, window in front: nothing asked, nothing flashes",
        quiet(s) && s.flashes === 0,
        s,
      );
      answerBox(b, 1);
      await d.waitFor(`!(${rowButton(trashName, "Delete")})`, 20_000).catch(() => {});
      await sleep(1500);
      list = await listed();
      const bin = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `$s = New-Object -ComObject Shell.Application; $b = $s.NameSpace(10); @($b.Items() | Where-Object { $_.Name -eq '${made.trash}' }).Count`,
        ],
        { encoding: "utf8" },
      ).stdout.trim();
      check(
        "OK: the project leaves the list and its folder goes to the Recycle Bin",
        !list.some((p) => p.id === made.trash) &&
          !existsSync(projectDir(made.trash)) &&
          Number(bin) >= 1,
        {
          listed: list.some((p) => p.id === made.trash),
          folder: existsSync(projectDir(made.trash)),
          inRecycleBin: Number(bin),
        },
      );
      made.trashed = Number(bin) >= 1;

      // Rename: a name, then Cancel. The prompt box is the browser engine's own, answered over CDP.
      let answerWith = renamed;
      const prompts = [];
      d.onEvent = (m) => {
        if (m.method !== "Page.javascriptDialogOpening") return;
        prompts.push({
          type: m.params?.type,
          message: m.params?.message,
          value: m.params?.defaultPrompt,
          at: Date.now(),
        });
        setTimeout(
          () =>
            void d.cdp
              .send(
                "Page.handleJavaScriptDialog",
                answerWith === null ? { accept: false } : { accept: true, promptText: answerWith },
              )
              .catch(() => {}),
          800,
        );
      };
      try {
        await press("Rename", rowButton(keepName, "Rename"));
        await d.waitFor(`!!(${rowButton(renamed, "Rename")})`, 15_000).catch(() => {});
        await sleep(800);
        list = await listed();
        const onDisk = (() => {
          try {
            return JSON.parse(
              readFileSync(path.join(projectDir(made.keep), "internals", "project.json"), "utf8"),
            ).name;
          } catch (e) {
            return `unreadable: ${e.message}`;
          }
        })();
        check(
          "Rename with a name: the project takes it, in the list and in its project.json",
          list.find((p) => p.id === made.keep)?.name === renamed && onDisk === renamed,
          {
            prompt: prompts[0] ?? null,
            listedAs: list.find((p) => p.id === made.keep)?.name,
            onDisk,
          },
        );
        answerWith = null;
        await press("Rename", rowButton(renamed, "Rename"));
        const end = Date.now() + 10_000;
        while (prompts.length < 2 && Date.now() < end) await sleep(100);
        await sleep(1500);
        list = await listed();
        check(
          "Rename, Cancel: the name stays",
          prompts.length >= 2 && list.find((p) => p.id === made.keep)?.name === renamed,
          {
            prompts: prompts.length,
            listedAs: list.find((p) => p.id === made.keep)?.name,
          },
        );
      } finally {
        d.onEvent = null;
      }
      await toFront();
      await d.key("Escape");
    });

    // ---------------------------------------------------------------------------------------------------------
    await group("discard", async () => {
      await toFront();
      await d.key("Escape");
      // "Save changes before closing?", as a close with unsaved edits raises it (the close coordinator's own state).
      const raise = () =>
        d.eval(`import('/src/store/closeCoordinator.ts').then(({ useCloseCoordinator }) => {
          useCloseCoordinator.getState().setPending({ failedId: ${JSON.stringify(made.main)}, target: null, exit: false, kind: 'unsaved' });
          return true;
        })`);
      await raise();
      await d.waitFor(`document.body.innerText.includes('Save changes before closing?')`, 10_000);

      // Behind: Discard changes; the person comes back to the system box and answers Cancel there.
      await behind();
      let t0 = Date.now();
      await press("Discard changes", buttonText("Discard changes", modal));
      let b = await waitBox("Discard unsaved changes");
      await sleep(BOX_OPEN_MS);
      let s = await said(t0);
      att(
        "Discard box, window behind another: asked before it opens, and the taskbar flashes",
        asked(s) && s.flashes > 0,
        s,
      );
      await backToBox("Discard box", b, t0, 2);
      check(
        "Cancel: the question stays and the project stays open",
        (await d.eval(`document.body.innerText.includes('Save changes before closing?')`)) &&
          (await d.eval(`location.pathname`)) === `/p/${encodeURIComponent(made.main)}`,
        {
          path: await d.eval(`location.pathname`),
        },
      );
      await toFront();

      // In front: Discard changes, then OK.
      t0 = Date.now();
      await d.clickText("Discard changes", { sel: '[role="dialog"][aria-modal="true"] button' });
      b = await waitBox("Discard unsaved changes");
      await sleep(1500);
      s = await said(t0);
      att(
        "Discard box, window in front: nothing asked, nothing flashes",
        quiet(s) && s.flashes === 0,
        s,
      );
      answerBox(b, 1);
      const closed = await d
        .waitFor(`!location.pathname.startsWith('/p/') && location.pathname`, 20_000)
        .catch(() => null);
      check(
        "OK: the changes are dropped and the project closes",
        !!closed &&
          !(await d.eval(`document.body.innerText.includes('Save changes before closing?')`)),
        { path: closed },
      );

      // Open it again for what follows.
      await d.key("Escape");
      await d.clickText("File", { sel: "button" });
      await d.clickText("Open Project…", { sel: "button,[role=menuitem]" });
      await d.clickText(`${PREFIX} main`, { sel: "button", ms: 15_000 });
      await d.waitFor(
        `location.pathname === ${JSON.stringify(`/p/${encodeURIComponent(made.main)}`)}`,
        60_000,
      );
      await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
      await d.eval(
        `import('/src/store/auth.ts').then((m) => { m.useAuth.setState({ status: 'unlocked' }); return true; })`,
      );
    });

    // ---------------------------------------------------------------------------------------------------------
    await group("gate", async () => {
      await toFront();
      await sendPrompt("Check for an update.");
      await behind();
      const t0 = Date.now();
      await d.waitFor(`document.body.innerText.includes('ArtDaddy update required')`, 60_000);
      await sleep(SETTLE_MS);
      const s = await said(t0);
      att(
        "update required, reached behind another window: asked, and the taskbar flashes",
        asked(s) && s.flashes > 0,
        s,
      );
      await comeBack("update required", t0);
      await shot("gate-on-return");
      await d.clickText("Retry Check", { sel: "button" });
      await d.waitFor(`!document.body.innerText.includes('ArtDaddy update required')`, 30_000);
      check(
        "Retry Check, the build verified again: the app is usable",
        await d.eval(`!!document.querySelector('[data-track-id]')`),
      );
    });

    // ---------------------------------------------------------------------------------------------------------
    // The second round of #97 (6f1165be): the call is taken back when the last wait ends while the window is still
    // behind. The rows: (1) a wait ends while the window is behind and the flash stops, for the waits that say when they
    // end (an approval answered or cancelled elsewhere, a system box, the export question answered elsewhere or stopped, a
    // dialog closed by its own code, the update-required screen gone); (2) two overlapping waits ask once, and the flash
    // goes on until both have ended; (3) coming back still stops it; (4) expected, not a fail: a wait with no signal
    // (askForAttention() with no argument, from the page; no wait of the app's own calls it so since
    // art-daddy/backlog#359) keeps flashing until the person is back.
    // And two edges: a box with only OK holds the call as long as it is open, and a dialog the person left open (About)
    // does not keep a call going for a question that has ended. Each wait ends without the person: by the app's own
    // code, as another surface, an assistant or a stop would end it.
    await group("gone", async () => {
      if (!HAS_ATTENTION) {
        note("this page has no lib/attention.ts: the gone group, which drives it, does not apply");
        return;
      }
      const STOP_GRACE_MS = 1_500;
      const STOP_WATCH_MS = 5_000;
      const QUESTION = "[data-export-question] [role=dialog]";
      const raisePending = () =>
        d.eval(`import('/src/store/closeCoordinator.ts').then(({ useCloseCoordinator }) => {
          useCloseCoordinator.getState().setPending({ failedId: ${JSON.stringify(made.main)}, target: null, exit: false, kind: 'unsaved' });
          return true;
        })`);
      const clearPending = () =>
        d.eval(
          `import('/src/store/closeCoordinator.ts').then(({ useCloseCoordinator }) => { useCloseCoordinator.getState().clearPending(); return true; })`,
        );
      const stopTurn = () =>
        d.eval(
          `import('/src/store/chat.ts').then(async ({ useChat }) => { await useChat.getState().stop(); return true; })`,
        );
      const deny = () => press("Deny", buttonText("Deny"));
      /** Run `end` with the window behind and say what the shell heard after it. */
      const after = async (end) => {
        const flashingBefore = flashes(Date.now() - 3_000).length;
        const since = Date.now();
        await end();
        const endedAt = Date.now();
        await sleep(STOP_GRACE_MS + STOP_WATCH_MS);
        const activatedAfter = win.events.filter(
          (e) => e.event === "activated" && e.hwnd === appHwnd && e.t >= endedAt,
        ).length;
        const focus = await focusState();
        return {
          flashingBefore,
          flashesAfter: flashes(endedAt + STOP_GRACE_MS, endedAt + STOP_GRACE_MS + STOP_WATCH_MS)
            .length,
          outcomes: await outcomesSince(since),
          focus,
          activatedAfter,
          // Behind by the shell (the app's window was not activated) and by the page. The system's own answer is not
          // used: it was seen saying "focused" while the shell saw no activation (6f1165be, 2 Dec), after a dialog of
          // the page closed with the window behind.
          stillBehind: activatedAfter === 0 && focus.page !== true,
        };
      };
      /** The call was taken back as the last wait ended, the window still behind, and the shell hears no more flash. */
      const stopped = (r) =>
        r.flashingBefore > 0 &&
        r.flashesAfter === 0 &&
        r.stillBehind &&
        (!r.outcomes || r.outcomes.includes("ended"));
      /** The person begins to be waited on while they are in another window: `begin` resolves once the wait is up. */
      const awayWith = async (label, begin) => {
        await behind();
        const t0 = Date.now();
        await begin();
        await sleep(SETTLE_MS);
        const s = await said(t0);
        att(
          `${label}, behind another window: asked, the taskbar flashes`,
          asked(s) && s.flashes > 0,
          s,
        );
        return t0;
      };
      const approvalUp = () => d.waitFor(`document.body.innerText.includes('wants to:')`, 60_000);
      const approvalGone = () =>
        d.waitFor(`!document.body.innerText.includes('wants to:')`, 30_000);
      note(
        `this page ${TAKES_BACK ? "takes the call back when the last wait ends" : "predates the take-back: the gone checks are only reported"}`,
      );

      // Edge: a box with only OK (lib/confirm.ts showMessage), opened behind. It waits on the person as long as it is
      // open, so the call must stand until it is answered. (Under Tauri `window.alert` returns before it is answered.)
      await toFront();
      await d.key("Escape");
      await behind();
      let t0 = Date.now();
      await d.eval(
        `import('/src/lib/confirm.ts').then((m) => { void m.showMessage('ArtDaddy QA: a message only you can close (attention check)'); return true; })`,
      );
      const mb = await waitBox("a message only you can close");
      const openAt = Date.now();
      await sleep(STOP_GRACE_MS + STOP_WATCH_MS);
      let s = await said(t0);
      const whileOpen = flashes(
        openAt + STOP_GRACE_MS,
        openAt + STOP_GRACE_MS + STOP_WATCH_MS,
      ).length;
      att(
        "a box with only OK, opened behind another window: the taskbar flashes as long as it is open",
        asked(s) && whileOpen > 0 && (!s.outcomes || !s.outcomes.includes("ended")),
        {
          ...s,
          flashesWhileItIsOpen: whileOpen,
          stillOpen: (box("list", app.pid).boxes ?? []).some((b) => b.hwnd === mb.hwnd),
        },
      );
      await backToBox("box with only OK", mb, t0, 1);

      // Row 1: a system box (the door every confirm goes through) answered while the window stays behind.
      await toFront();
      await d.key("Escape");
      let confirming = null;
      let cb = null;
      await awayWith("row 1: a system box (confirmDestructive, from the page)", async () => {
        confirming = d.eval(
          `import('/src/lib/confirm.ts').then((m) => m.confirmDestructive('ArtDaddy QA: a question only you can answer (attention check)'))`,
        );
        cb = await waitBox("a question only you can answer");
      });
      let r = await after(async () => {
        answerBox(cb, 2);
        await confirming;
      });
      // The box's own end, or the page's focus when the box goes: either way the flash must stop, the window behind.
      gone(
        "row 1: the system box is answered while the window stays behind: the call is taken back, the flash stops",
        r.flashingBefore > 0 &&
          r.flashesAfter === 0 &&
          r.activatedAfter === 0 &&
          takenBack(r.outcomes),
        r,
      );
      check("that box's Cancel reaches the page as no", (await confirming) === false);

      // Row 1: a dialog closed by its own code.
      await toFront();
      await d.key("Escape");
      await awayWith("row 1: 'Save changes before closing?'", async () => {
        await raisePending();
        await d.waitFor(`document.body.innerText.includes('Save changes before closing?')`, 10_000);
      });
      r = await after(clearPending);
      gone(
        "row 1: the dialog is closed by its own code while the person is away: the call is taken back, the flash stops",
        stopped(r),
        r,
      );

      // Row 1: an approval answered elsewhere, and one cancelled elsewhere.
      for (const [how, end] of [
        ["answered elsewhere (Deny, from the page)", deny],
        ["cancelled elsewhere (the turn stopped, from the page)", stopTurn],
      ]) {
        await toFront();
        await composerReady();
        const wordsBefore = await wordsSoFar();
        await sendPrompt("Make a picture for the end.");
        await awayWith("row 1: an approval", approvalUp);
        r = await after(async () => {
          await end();
          await approvalGone();
        });
        gone(
          `row 1: the approval is ${how} while the person is away: the call is taken back, the flash stops`,
          stopped(r),
          r,
        );
        if (end === deny) await moreWords(wordsBefore);
      }

      // Row 1: the export check's question answered elsewhere, and one whose request is stopped.
      const undoPc = await pcSays(d, { available_memory_bytes: 50_000_000 });
      try {
        for (const [how, end] of [
          [
            "answered elsewhere (Cancel on the chat's card, from the page)",
            () =>
              d.eval(
                `import('/src/store/exportQuestionHost.ts').then(({ useExportQuestions, answerQuestion }) => { const q = useExportQuestions.getState().open; return q ? answerQuestion(q.id, 'cancel', 'card') : 'no question'; })`,
              ),
          ],
          ["gone with its request (the turn stopped, from the page)", stopTurn],
        ]) {
          await toFront();
          await composerReady();
          const wordsBefore = await wordsSoFar();
          await sendPrompt("Export the video to a file.");
          await awayWith("row 1: the export check's question", () =>
            d.waitFor(`!!document.querySelector('${QUESTION}')`, 90_000),
          );
          r = await after(async () => {
            await end();
            await d.waitFor(`!document.querySelector('${QUESTION}')`, 15_000);
          });
          gone(
            `row 1: the export question is ${how} while the person is away: the call is taken back, the flash stops`,
            stopped(r),
            r,
          );
          if (end !== stopTurn) await moreWords(wordsBefore);
          check(
            `the export question ${how}: nothing is exported`,
            !existsSync(EXPORT_FILE) && exportProcesses().length === 0,
          );
        }
      } finally {
        await undoPc();
      }

      // Row 1: the update-required screen goes by itself (the app checks the build again, and it is fine).
      await toFront();
      await composerReady();
      await sendPrompt("Check for an update.");
      await awayWith("row 1: update required", () =>
        d.waitFor(`document.body.innerText.includes('ArtDaddy update required')`, 60_000),
      );
      r = await after(async () => {
        await d.eval(
          `import('/src/update/compatibility.ts').then(async ({ useCompatibility }) => { await useCompatibility.getState().check(); return useCompatibility.getState().status; })`,
        );
        await d.waitFor(`!document.body.innerText.includes('ArtDaddy update required')`, 30_000);
      });
      gone(
        "row 1: the update-required screen goes (the build checks out again) while the person is away: the call is taken back, the flash stops",
        stopped(r),
        r,
      );

      // Row 2: two overlapping waits (the approval, then the dialog) ask once; the first to end leaves the call
      // standing; when both have ended the flash stops.
      await toFront();
      await composerReady();
      let wordsBefore = await wordsSoFar();
      await sendPrompt("Make a picture for the middle.");
      t0 = await awayWith("row 2: the first of two waits (an approval)", approvalUp);
      const second = Date.now();
      await raisePending();
      await d.waitFor(`document.body.innerText.includes('Save changes before closing?')`, 10_000);
      await sleep(SETTLE_MS);
      const both = await outcomesSince(t0);
      const ofSecond = await outcomesSince(second);
      att(
        "row 2: two overlapping waits ask once (the second is covered by the call already out)",
        !both ||
          (both.filter((o) => o === "requested").length === 1 &&
            ofSecond.every((o) => o === "already_asked")),
        { outcomes: both, ofTheSecond: ofSecond },
      );
      r = await after(clearPending);
      gone(
        "row 2: the dialog ends first, the approval still waits: the call stands, the taskbar still flashes",
        r.flashesAfter > 0 && r.stillBehind && (!r.outcomes || !r.outcomes.includes("ended")),
        r,
      );
      r = await after(async () => {
        await deny();
        await approvalGone();
      });
      gone(
        "row 2: then the approval ends too (answered from the page): the call is taken back, the flash stops",
        stopped(r),
        r,
      );
      await moreWords(wordsBefore);

      // Row 4 (expected, not a fail): a wait with no signal keeps flashing until the person is back. Row 3: coming
      // back still stops it.
      await toFront();
      await d.key("Escape");
      t0 = await awayWith(
        "row 4: a wait with no signal (askForAttention() with no argument, from the page)",
        () =>
          d.eval(
            `import('/src/lib/attention.ts').then((m) => { void m.askForAttention(); return true; })`,
          ),
      );
      await sleep(STOP_GRACE_MS + STOP_WATCH_MS);
      const lastFive = flashes(Date.now() - STOP_WATCH_MS).length;
      const o4 = await outcomesSince(t0);
      att(
        "row 4 (expected): a wait with no signal keeps flashing while the person is away",
        lastFive > 0 && (!o4 || !o4.includes("ended")),
        { flashesInTheLast5s: lastFive, outcomes: o4 },
      );
      await comeBack("row 3: coming back to a wait with no signal", t0);

      // Edge: a dialog the person left open (About, built on Overlay, which every dialog's call counts as a wait) while
      // an approval landed; the approval is answered elsewhere. Nothing waits on the person any more: the flash should stop.
      await toFront();
      await d.key("Escape");
      await composerReady();
      wordsBefore = await wordsSoFar();
      await sendPrompt("Make a picture for the credits.");
      await d.clickText("Help", { sel: "button" });
      await d.clickText("About ArtDaddy", { sel: "button,[role=menuitem]" });
      await d.waitFor(
        `[...document.querySelectorAll('h2')].some((h) => h.innerText.trim() === 'About ArtDaddy')`,
        10_000,
      );
      await awayWith("an approval, About left open", approvalUp);
      r = await after(async () => {
        await deny();
        await approvalGone();
      });
      gone(
        "a dialog left open (About) does not keep the call going once the approval is answered elsewhere: the flash stops",
        stopped(r),
        r,
      );
      await moreWords(wordsBefore);
      await toFront();
      await d.key("Escape");
    });

    // ---------------------------------------------------------------------------------------------------------
    // Opt-in (`--only repeat`, `--times n`): how often an ask made behind another window reaches the taskbar. One run
    // of 2 Dec (a page whose box answers were swapped on purpose, nothing else changed) noted "requested" for the
    // Delete box and the shell heard no flash; every other ask made behind flashed. The page notes "requested" once the
    // call has returned, and Tao returns from that call without asking Windows when the calling thread's active window
    // is the window itself (GetActiveWindow), so the app thread's input state is sampled around each ask.
    if (ONLY.has("repeat"))
      await group("repeat", async () => {
        const TIMES = Number(arg("times", "10"));
        const WATCH_MS = 3_000;
        const helper = spawn(
          "powershell",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            path.join(here, "box.ps1"),
            "-Kind",
            "serve",
          ],
          { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
        );
        const answers = [];
        let rest = "";
        helper.stdout.on("data", (chunk) => {
          rest += chunk.toString();
          const lines = rest.split(/\r?\n/);
          rest = lines.pop() ?? "";
          for (const line of lines)
            if (line.trim().startsWith("{")) answers.shift()?.(JSON.parse(line));
        });
        /** The app thread's input state: its active and focus windows, and the window in front. */
        const threadState = () =>
          new Promise((resolve) => {
            const take = (r) => {
              clearTimeout(timer);
              resolve({
                active: r.active,
                focus: r.focus,
                front: r.foreground,
                activeIsTheWindow: r.active === appHwnd,
              });
            };
            const timer = setTimeout(() => {
              answers.splice(answers.indexOf(take), 1);
              resolve(null);
            }, 10_000);
            answers.push(take);
            helper.stdin.write(`thread ${appHwnd}\n`);
          });
        const runs = [];
        try {
          await threadState();
          const keepName = (await listed()).find((p) => p.id === made.keep)?.name;
          if (!keepName) throw new Error("the kept project is not listed");
          const deleteButton = `[...document.querySelectorAll('button')].find((b) => (b.innerText ?? '').trim() === ${JSON.stringify(keepName)})?.parentElement?.querySelector('button[title="Delete"]')`;
          for (let i = 0; i < TIMES; i++) {
            // The Delete box as in the run that missed: the project list has just opened, the person turns away, the
            // box is asked for, half the time at once and half a second later.
            await toFront();
            await d.key("Escape");
            await d.clickText("File", { sel: "button" });
            await d.clickText("Open Project…", { sel: "button,[role=menuitem]" });
            await d.waitFor(`!!(${deleteButton})`, 15_000);
            await behind();
            const waitMs = i % 2 ? 1_000 : 0;
            if (waitMs) await sleep(waitMs);
            const before = await threadState();
            const t0 = Date.now();
            await press("Delete", deleteButton);
            const b = await waitBox("to the trash");
            const atAsk = await threadState();
            await sleep(WATCH_MS);
            runs.push({ kind: "Delete box", waitMs, before, atAsk, ...(await said(t0)) });
            answerBox(b, 2);
            await sleep(500);
          }
          await toFront();
          await d.key("Escape");
          for (let i = 0; i < TIMES; i++) {
            // An ask of the page itself with no dialog open: the same call to the system.
            await toFront();
            await behind();
            const waitMs = i % 2 ? 1_000 : 0;
            if (waitMs) await sleep(waitMs);
            const before = await threadState();
            const t0 = Date.now();
            await d.eval(
              `import('/src/lib/attention.ts').then((m) => { window.__qaRepeat = new AbortController(); void m.askForAttention(window.__qaRepeat.signal); return true; })`,
            );
            await sleep(400);
            const atAsk = await threadState();
            await sleep(WATCH_MS);
            runs.push({ kind: "page", waitMs, before, atAsk, ...(await said(t0)) });
            await d.eval(`(window.__qaRepeat?.abort(), true)`);
            await sleep(1_000);
          }
        } finally {
          report.repeat = runs;
          try {
            helper.stdin.write("quit\n");
          } catch {
            /* gone already */
          }
          setTimeout(() => helper.kill(), 2_000).unref();
        }
        await toFront();
        const asks = runs.filter((r) => !r.outcomes || r.outcomes.includes("requested"));
        const missed = asks.filter((r) => r.flashes === 0);
        att(
          `every ask made behind another window reaches the taskbar (${asks.length - missed.length} of ${asks.length})`,
          asks.length === runs.length && missed.length === 0,
          {
            missed,
            activeWasTheWindow: runs.filter(
              (r) => r.before?.activeIsTheWindow || r.atAsk?.activeIsTheWindow,
            ).length,
          },
        );
        check(
          "the Delete boxes answered Cancel: the project stays",
          (await listed()).some((p) => p.id === made.keep) && existsSync(projectDir(made.keep)),
        );
      });

    // ---------------------------------------------------------------------------------------------------------
    // The questions an export asks while it runs (art-daddy/backlog#286): "No progress for N min" (Keep waiting / Stop)
    // and "Still exporting after 4 hours" (Keep going / Stop). Each calls the person to the window as it comes up, behind
    // another window and minimised; and the call stops when the question goes while the person is still away
    // (art-daddy/backlog#359): the export moving again, or the question answered elsewhere (its button pressed by the
    // page's own code, as the card's would be). A page whose questions call with no end (staging before #359) keeps the
    // flash going until the person is back: those rows fail there.
    //   A real stall: the export's encoder (the shipped ffmpeg) is suspended (NtSuspendProcess) and resumed, so the render
    //   stands still and moves again by itself; the no-progress rule asks after three minutes of nothing.
    //   Four hours: a fake clock in the page before the export starts (as e2e/desktop/export/scenarios/13-ask.mjs does):
    //   the page's Date.now runs CLOCK_RATE times faster and the export watch ticks every FAST_TICK_MS, so four hours pass
    //   in four minutes; the page is reloaded afterwards. The export is fifteen copies of the clip (37.5 minutes of video),
    //   so it is still rendering then on a fast PC: four copies were done in three minutes on the lab PC.
    await group("runask", async () => {
      const RULE_S = 180;
      const CLOCK_RATE = 60;
      const FAST_TICK_MS = 250;
      const STOP_GRACE_MS = 1_500;
      const STOP_WATCH_MS = 5_000;
      const STALL_Q = "[data-testid=export-stall-question]";
      const LONG_Q = "[data-testid=export-long-run-question]";
      const out = path.join(runDir, "out");
      mkdirSync(out, { recursive: true });
      const look = () =>
        d.eval(`(() => {
          const live = window.__artdaddyTest?.exportJob?.getState().live ?? null;
          const text = (sel) => document.querySelector(sel)?.innerText?.replace(/\\s+/g, ' ').trim() ?? null;
          return { jobId: live?.jobId ?? null, stage: live?.stage ?? null, asking: live?.asking === true,
            askingLong: live?.askingLong === true, stall: text('${STALL_Q}'), long: text('${LONG_Q}'), page: Date.now() };
        })()`);
      const waitLook = async (pred, ms) => {
        const end = Date.now() + ms;
        for (;;) {
          const l = await look();
          if (pred(l)) return l;
          if (Date.now() > end) return null;
          await sleep(1_000);
        }
      };
      /** The app's export encoders (its shipped ffmpeg, started by this run's app and nothing else), suspended or resumed
       *  by the Windows call a debugger uses. */
      const encoders = (how) => {
        const tree = spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ParentProcessId }",
          ],
          { encoding: "utf8", windowsHide: true },
        );
        const parentOf = new Map(
          (tree.stdout || "")
            .split(/\r?\n/)
            .map((line) => line.trim().split(/\s+/).map(Number))
            .filter(([id, parent]) => id > 0 && parent >= 0),
        );
        const fromApp = (pid) => {
          for (let at = pid, hops = 0; at && hops < 8; at = parentOf.get(at), hops++)
            if (at === app.pid) return true;
          return false;
        };
        const pids = exportProcesses()
          .map((p) => p.pid)
          .filter(fromApp);
        if (!pids.length || how === "list") return pids;
        const fn = how === "suspend" ? "NtSuspendProcess" : "NtResumeProcess";
        const r = spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `Add-Type -Namespace QaNt -Name P -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${fn}(System.IntPtr h);'; foreach ($id in @(${pids.join(",")})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { [void][QaNt.P]::${fn}($p.Handle) } }`,
          ],
          { encoding: "utf8", windowsHide: true },
        );
        if (r.status !== 0) note(`${fn}: ${(r.stderr || "").trim().slice(0, 200)}`);
        return pids;
      };
      /** The app's window minimised (6), as a click on its taskbar button or its own minimise button does. */
      const minimise = () => {
        spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `Add-Type -Namespace QaWin -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'; [void][QaWin.U]::ShowWindow([System.IntPtr]${appHwnd}, 6); Start-Sleep -Milliseconds 400; [QaWin.U]::IsIconic([System.IntPtr]${appHwnd})`,
          ],
          { encoding: "utf8", windowsHide: true },
        );
      };
      /** The attention record since a moment of the page's own clock (the fake one, when it is in). */
      const outcomesSincePage = async (pageT) =>
        hasRecord
          ? (await d.eval(`window.__artdaddyTest.attention()`))
              .filter((r) => r.at >= pageT - 20)
              .map((r) => r.outcome)
          : null;
      /** The question comes up with the person away: what the app and the shell said of it, once its ask has settled. The
       *  call is out when the app asked, or found the system already asked for a wait still going. */
      const cameUp = async (label, l, t0, pageT0, away) => {
        await sleep(SETTLE_MS);
        const outcomes = await outcomesSincePage(pageT0);
        const f = flashes(t0);
        const after = l ? f.filter((e) => e.t >= l.wall - 1_000) : [];
        const s = {
          question: l?.stall ?? l?.long ?? null,
          outcomes,
          flashes: f.length,
          flashesSinceTheQuestion: after.length,
        };
        check(
          `${label}, ${away}: the question is up, the app asks, and the taskbar flashes`,
          !!l &&
            (!outcomes || outcomes.some((o) => o === "requested" || o === "already_asked")) &&
            after.length > 0,
          s,
        );
        return s;
      };
      /** Run `end` with the person still away, and say what the shell heard after it: the flash must stop with the
       *  question, the window still away and the call taken back as the last wait ended. */
      const goes = async (label, end, gone) => {
        const flashingBefore = flashes(Date.now() - 3_000).length;
        const since = Date.now();
        const pageSince = await d.eval("Date.now()");
        await end();
        const l = await waitLook(gone, 30_000);
        const endedAt = Date.now();
        await sleep(STOP_GRACE_MS + STOP_WATCH_MS);
        const focus = await focusState();
        const activatedAfter = win.events.filter(
          (e) => e.event === "activated" && e.hwnd === appHwnd && e.t >= since,
        ).length;
        const r = {
          questionGone: !!l,
          flashingBefore,
          flashesAfter: flashes(endedAt + STOP_GRACE_MS, endedAt + STOP_GRACE_MS + STOP_WATCH_MS)
            .length,
          outcomes: await outcomesSincePage(pageSince),
          stillAway: activatedAfter === 0 && focus.page !== true,
          focus,
        };
        check(
          `${label}: the question goes while the person is away, the call is taken back and the taskbar stops flashing`,
          r.questionGone &&
            r.flashingBefore > 0 &&
            r.flashesAfter === 0 &&
            r.stillAway &&
            (!r.outcomes || r.outcomes.includes("ended")),
          r,
        );
        return r;
      };
      /** A button of a question, pressed by the page's own code (it moves no focus); without the card on screen, the
       *  call its button makes. */
      const answerOnPage = async (sel, label, call) => {
        const pressed = await d.eval(
          `(() => { const q = document.querySelector('${sel}'); const b = q && [...q.querySelectorAll('button')].find((x) => (x.innerText ?? '').trim() === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true; })()`,
        );
        if (pressed) return "the card's button";
        await d.eval(
          `import('/src/timeline/exportQueue.ts').then((m) => { const id = window.__artdaddyTest.exportJob.getState().live?.jobId; return ${call}; })`,
        );
        return "the call its button makes";
      };
      /** Start an export of the timeline from File > Export Video, then hide the dialog (the export runs on, the card
       *  follows it) once its render is moving. */
      const exportNow = async (name) => {
        await toFront();
        await d.key("Escape");
        await openExportDialog(d);
        const file = path.join(out, name);
        await startExport(d, app.pid, file);
        await d.waitFor(
          `/(\\d+)%/.test(document.querySelector('[aria-label="export video"] [data-testid=export-status]')?.innerText ?? '')`,
          180_000,
        );
        if ((await dialogState(d)).open) {
          await pressInDialog(d, "Hide");
          await d.waitFor(`!document.querySelector('[aria-label="export video"]')`, 10_000);
        }
        const l = await waitLook((x) => !!x.jobId && x.stage === "rendering", 60_000);
        if (!l) throw new Error(`the export of ${name} is not rendering`);
        return { file, jobId: l.jobId };
      };
      const stopExport = async (jobId) => {
        encoders("resume");
        await d.eval(
          `import('/src/timeline/exportQueue.ts').then((m) => m.cancelExport(${JSON.stringify(jobId)}, 'person_card'))`,
        );
        const end = Date.now() + 30_000;
        while (encoders("list").length && Date.now() < end) await sleep(500);
      };

      await keepRecord();
      await ensureClip();

      // The no-progress question: behind another window, then gone as the export moves again.
      if (RUNASK.has("stall")) {
        const first = await exportNow("runask-stall.mp4");
        try {
          await behind();
          let t0 = Date.now();
          let pageT0 = await d.eval("Date.now()");
          const suspended = encoders("suspend");
          note(
            `suspended the export's encoder(s) ${suspended.join(", ")} at ${new Date(t0).toISOString()}`,
          );
          let l = await waitLook((x) => x.asking, (RULE_S + 120) * 1000);
          if (l) l.wall = Date.now();
          if (l)
            recordTime(
              "export: encoder stood still to the no-progress question (real app)",
              l.wall - t0,
            );
          await cameUp("the no-progress question", l, t0, pageT0, "behind another window");
          if (!l) throw new Error("the no-progress question never came");
          await goes(
            "the no-progress question, the export moves again",
            async () => encoders("resume"),
            (x) => !x.asking && !x.stall,
          );

          // The person comes back, sees it moving and leaves the app minimised; it stands still again.
          await toFront();
          minimise();
          t0 = Date.now();
          pageT0 = await d.eval("Date.now()");
          encoders("suspend");
          l = await waitLook((x) => x.asking, (RULE_S + 120) * 1000);
          if (l) l.wall = Date.now();
          await cameUp("the no-progress question", l, t0, pageT0, "minimised");
          if (!l) throw new Error("the no-progress question did not come back");
          let how = "";
          await goes(
            "the no-progress question, answered elsewhere (Keep waiting)",
            async () => {
              how = await answerOnPage(
                STALL_Q,
                "Keep waiting",
                "m.keepWaitingOnExport(id, 'card')",
              );
            },
            (x) => !x.asking && !x.stall,
          );
          note(`Keep waiting was pressed through ${how}`);
        } finally {
          await stopExport(first.jobId);
          await toFront();
        }
      }

      // The four-hour question: behind another window when it comes (the test window is small, so the page stays visible
      // and its timers run at the fast clock's pace); it makes way for the no-progress question (the encoder stands
      // still), and comes back as the export moves again with the app minimised; then it is answered elsewhere (Keep
      // going). A minimised page's timers are throttled to about one a second, which the watch would count as the PC
      // asleep at the fast clock's pace, so the clock runs at real speed again before the window is minimised: by then
      // the export has run its four hours on the page's clock.
      if (RUNASK.has("clock")) {
        const appended = await d.eval(`(() => {
        const s = window.__artdaddyTest.editor.getState();
        const clips = (s.timeline?.tracks ?? []).flatMap((t) => t.clips ?? []);
        const end = Math.max(0, ...clips.map((c) => c.timeline_out ?? 0));
        return s.addClips([${Array.from({ length: 14 }, () => JSON.stringify(ref)).join(",")}], 'v1', end).then(() => end, (e) => 'threw: ' + e);
      })()`);
        for (let i = 0; i < 3; i++) {
          const differ = await waitBox("Clip and project differ", 6_000).catch(() => null);
          if (!differ) break;
          answerBox(differ, 1000);
        }
        await d.waitFor(
          `(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).flatMap((t) => t.clips ?? []).length >= 15`,
          30_000,
        );
        note(`fourteen more copies of the clip placed from frame ${appended}`);
        note(
          `fake clock: ${await d.eval(`(() => {
          if (window.__qaClock) return 'already in';
          const realNow = Date.now.bind(Date);
          const realSetInterval = window.setInterval.bind(window);
          const clock = { rate: ${CLOCK_RATE}, base: realNow(), realBase: realNow(), fastTicks: 0 };
          clock.now = () => clock.base + (realNow() - clock.realBase) * clock.rate;
          clock.setRate = (rate) => { clock.base = clock.now(); clock.realBase = realNow(); clock.rate = rate; return rate; };
          window.__qaClock = clock;
          Date.now = () => clock.now();
          window.setInterval = function (fn, ms, ...rest) {
            if (ms === 5000 && /\\/src\\/timeline\\/exportQueue\\.ts/.test(new Error().stack ?? '')) {
              clock.fastTicks++;
              return realSetInterval(fn, ${FAST_TICK_MS}, ...rest);
            }
            return realSetInterval(fn, ms, ...rest);
          };
          return 'in: the page clock runs ' + clock.rate + ' times faster';
        })()`)}`,
        );
        /** How the four-hour export stands on the page's clock: its record's run time, the watch's ticks, the page. */
        const clockLook = (jobId) =>
          d.eval(`import('/src/timeline/exportQueue.ts').then((m) => {
          const r = m.listExportRecords().find((x) => x.job_id === ${JSON.stringify(jobId)});
          return { state: r?.state ?? null, ranForS: r?.ranAt ? Math.round((Date.now() - r.ranAt) / 1000) : null,
            fastTicks: window.__qaClock?.fastTicks ?? null, rate: window.__qaClock?.rate ?? null,
            visibility: document.visibilityState };
        })`);
        const second = await exportNow("runask-four-hours.mp4");
        try {
          await behind();
          let t0 = Date.now();
          let pageT0 = await d.eval("Date.now()");
          let l = null;
          for (const end = Date.now() + 8 * 60_000; Date.now() < end && !l;) {
            l = await waitLook((x) => x.askingLong || x.asking, 30_000);
            if (l) break;
            const c = await clockLook(second.jobId);
            note(`waiting for four hours on the page clock: ${JSON.stringify(c)}`);
            if (c.state && c.state !== "running" && c.state !== "queued") break;
          }
          if (l) l.wall = Date.now();
          check(
            "the four-hour question came while the export still ran (not the no-progress one)",
            !!l && l.askingLong,
            { look: l, clock: await clockLook(second.jobId) },
          );
          if (l)
            recordTime(
              "export: four hours on the page clock to the question (real app, fake clock)",
              l.wall - t0,
            );
          await cameUp(
            "the four-hour question",
            l?.askingLong ? l : null,
            t0,
            pageT0,
            "behind another window",
          );
          if (!l?.askingLong) throw new Error("the four-hour question never came");
          // It makes way for the no-progress question while the encoder stands still (on the fast clock only a busy
          // ceiling asks: the processes' activity is read in real time, so it is always too old to say idle).
          encoders("suspend");
          const stall = await waitLook((x) => x.asking, 120_000);
          check(
            "the no-progress question took the four-hour one's place while the encoder stood still (one question at a time)",
            !!stall && !stall.askingLong && !stall.long,
            stall ?? {},
          );
          // The clock back at real speed, the app minimised; the encoder resumed: the four-hour question comes back.
          note(`the page clock at real speed: ${await d.eval("window.__qaClock.setRate(1)")}`);
          minimise();
          t0 = Date.now();
          pageT0 = await d.eval("Date.now()");
          encoders("resume");
          l = await waitLook((x) => x.askingLong && !x.asking, 180_000);
          if (l) l.wall = Date.now();
          await cameUp(
            "the four-hour question, back after the no-progress one",
            l,
            t0,
            pageT0,
            "minimised",
          );
          if (!l) throw new Error("the four-hour question did not come back");
          let how = "";
          await goes(
            "the four-hour question, answered elsewhere (Keep going)",
            async () => {
              how = await answerOnPage(LONG_Q, "Keep going", "m.keepGoingOnLongExport(id, 'card')");
            },
            (x) => !x.askingLong && !x.long,
          );
          note(`Keep going was pressed through ${how}`);
        } finally {
          await stopExport(second.jobId);
          // The fake clock goes with a reload of the page.
          await d.eval("location.reload()").catch(() => {});
          await sleep(2_000);
          await d.waitFor(`!!window.__artdaddyTest?.editor`, 120_000);
          await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
          note(
            `after the reload the page clock is real: ${await d.eval(`!window.__qaClock && Math.abs(Date.now() - ${Date.now()}) < 60000`)}`,
          );
          await toFront();
        }
      }
      made.out = out;
    });

    // ---------------------------------------------------------------------------------------------------------
    // The QA of #359: every way an export's question goes, each flash timed from the shell (runaskQa.mjs).
    await group("runaskqa", () =>
      runaskQa({
        d,
        app,
        appHwnd,
        hasRecord,
        win,
        report,
        runDir,
        check,
        note,
        toFront,
        behind,
        focusState,
        flashes,
        keepRecord,
        ensureClip,
        ref,
        waitBox,
        answerBox,
        shot,
        made,
      }),
    );

    // ---------------------------------------------------------------------------------------------------------
    await group("quit", async () => {
      await keepRecord();
      await ensureClip();
      await toFront();
      await d.key("Escape");
      const out = path.join(runDir, "out");
      const file = path.join(out, "quit.mp4");
      await openExportDialog(d);
      await startExport(d, app.pid, file);
      const stage = () =>
        d.eval(
          `document.querySelector('[aria-label="export video"] [data-testid=export-status]')?.innerText ?? ''`,
        );
      const pct = (x) => Number(/(\d+)%/.exec(x ?? "")?.[1] ?? -1);
      await d.waitFor(
        `/(\\d+)%/.test(document.querySelector('[aria-label="export video"] [data-testid=export-status]')?.innerText ?? '')`,
        120_000,
      );
      const before = await stage();

      // Behind: closed from the taskbar (the window message its Close window sends), then Cancel.
      await behind();
      let t0 = Date.now();
      nativeDialog(app.pid, ["-Kind", "close"]);
      let b = await waitBox("An export is still running");
      await sleep(BOX_OPEN_MS);
      let s = await said(t0);
      att(
        "quit while exporting, closed behind another window: asked before the box opens, and the taskbar flashes",
        asked(s) && s.flashes > 0,
        s,
      );
      if (s.firstFlashMs !== null)
        recordTime(
          "attention: closed from the taskbar while exporting to the first taskbar flash",
          s.firstFlashMs,
        );
      check(
        "the box says what quitting does",
        b.text.includes("An export is still running. Quit and stop it?"),
        { text: b.text, buttons: b.buttons },
      );
      await backToBox("quit while exporting", b, t0, 2);
      const after = await stage();
      check(
        "Cancel: the app stays open and the export goes on",
        running(app) && (pct(after) > pct(before) || /Checking|Saving|Done/.test(after)),
        { before, after },
      );
      await toFront();

      // In front: the window's X, then OK.
      if (!/Done|Failed|Cancelled/.test(await stage())) {
        t0 = Date.now();
        nativeDialog(app.pid, ["-Kind", "close"]);
        b = await waitBox("An export is still running");
        await sleep(1500);
        s = await said(t0);
        att(
          "quit while exporting, window in front: nothing asked, nothing flashes",
          quiet(s) && s.flashes === 0,
          s,
        );
        const during = await stage();
        const q0 = Date.now();
        const child = app;
        answerBox(b, 1);
        const end = Date.now() + 30_000;
        while (running(child) && Date.now() < end) await sleep(100);
        recordTime("app: quit while exporting, OK to the app gone", Date.now() - q0);
        check("OK: the app closes within 30 s", !running(child), { during });
        const stopEnd = Date.now() + 15_000;
        while (exportProcesses().length && Date.now() < stopEnd) await sleep(300);
        check("OK: the export's encoder stops with it", exportProcesses().length === 0);
        if (/Rendering|\d+%/.test(during))
          check("OK while it rendered: no file is delivered", !existsSync(file));
        note(`quit with OK while the dialog said "${during}"`);
        d = null;
      } else
        note(
          `the export ended before the in-front quit could be asked (${await stage()}): the OK answer was not taken`,
        );
      made.out = out;
    });
  } catch (e) {
    // Said now: an error in the clean-up below must not hide what stopped the run.
    console.error("the run stopped:", e);
    report.error = String(e?.stack ?? e);
    throw e;
  } finally {
    report.standIn = backend.seen;
    await keepRecord().catch(() => {});
    // Put it back: the projects (through the app: started again if the quit closed it), the app, the page, the stand-in,
    // the test window and the front, the link key, and this identity's own folders. Each step on its own: one that
    // fails does not leave the rest undone.
    const step = async (what, fn) => {
      try {
        await fn();
      } catch (e) {
        check(`clean-up: ${what}`, false, { error: String(e?.stack ?? e).slice(0, 400) });
      }
    };
    await step("the projects", async () => {
      if (report.build.shell && !running(app)) {
        await connect("cleanup");
        await sleep(2000);
      }
      if (made.out)
        check(
          "after the next start, no partial is left beside the export",
          partialsIn(made.out).length === 0,
          { partials: partialsIn(made.out) },
        );
      if (d && running(app)) {
        const ids = [made.main, made.keep];
        // A spare that was not trashed (the projects group did not get that far) goes with them.
        if (made.trash && !made.trashed && existsSync(projectDir(made.trash))) ids.push(made.trash);
        const removed = await removeProjects(ids);
        report.projectsRemoved = removed;
        check(
          "this run's projects are removed (folder and list)",
          removed.every((r) => r.gone),
          { removed },
        );
      }
    });
    // What this run sent to the Recycle Bin (the project deleted with OK; on a page with its answers swapped, any of
    // them) is removed from it. Only this run's own project ids are touched.
    await step("the Recycle Bin", async () => {
      const binIds = [made.trash, made.keep, made.main].filter(
        (x) => x && x.startsWith(`${PREFIX}_`),
      );
      if (!binIds.length) return;
      const r = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `$ids = @(${binIds.map((x) => `'${x}'`).join(",")}); $s = New-Object -ComObject Shell.Application; $b = $s.NameSpace(10); $n = 0; foreach ($i in @($b.Items() | Where-Object { $ids -contains $_.Name })) { $r = $i.Path; $leaf = Split-Path $r -Leaf; $meta = Join-Path (Split-Path $r) ('$I' + $leaf.Substring(2)); Remove-Item -LiteralPath $r -Recurse -Force; if (Test-Path -LiteralPath $meta) { Remove-Item -LiteralPath $meta -Force }; $n++ }; $n`,
        ],
        { encoding: "utf8" },
      );
      if (made.trashed)
        check(
          "the project sent to the Recycle Bin is removed from it",
          Number(r.stdout.trim()) >= 1,
          {
            removed: r.stdout.trim(),
            err: r.stderr.trim().slice(0, 200),
          },
        );
      else note(`Recycle Bin: ${r.stdout.trim() || 0} item(s) of this run removed`);
    });
    await step("the app, the page, the stand-in and the test window", async () => {
      try {
        d?.close();
      } catch {
        /* gone */
      }
      if (app?.pid)
        spawnSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"], { encoding: "utf8" });
      await page.close().catch(() => {});
      await backend.close().catch(() => {});
      await win.command(`give ${before.foreground.hwnd}`, "give").catch(() => {});
      await win.command("quit", "quit").catch(() => {});
    });
    spawnSync("reg", ["delete", `HKCU\\Software\\Classes\\${LINK_SCHEME}`, "/f"], {
      encoding: "utf8",
    });
    await sleep(1500);
    for (const base of [process.env.LOCALAPPDATA, process.env.APPDATA])
      try {
        if (base && existsSync(path.join(base, IDENTIFIER)))
          rmSync(path.join(base, IDENTIFIER), { recursive: true, force: true });
      } catch (e) {
        note(`${path.join(base, IDENTIFIER)} could not be removed: ${e.message}`);
      }
    const linkAfter = spawnSync(
      "reg",
      ["query", "HKCU\\Software\\Classes\\artdaddy\\shell\\open\\command", "/ve"],
      {
        encoding: "utf8",
      },
    ).stdout.trim();
    check("the installed app's sign-in link is unchanged", linkAfter === linkBefore);
    report.shell = win.events;
    report.ended = new Date().toISOString();
    writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    writeFileSync(path.join(runDir, "stand-in.log"), backend.seen.join("\n"));
    await sleep(1500);
    try {
      rmSync(path.join(runDir, "webview"), { recursive: true, force: true });
    } catch (e) {
      note(`the web view's folder could not be removed yet: ${e.message}`);
    }
    console.log(`report: ${path.join(runDir, "report.json")}`);
  }
}

main()
  .then(() => {
    const failed = report.checks.filter((c) => !c.ok && !c.info);
    console.log(
      `${report.checks.length - failed.length} of ${report.checks.length} checks passed or reported; ${failed.length} failed`,
    );
    process.exit(failed.length ? 1 : 0);
  })
  .catch((e) => {
    console.error(e);
    const said = String(e?.stack ?? e);
    report.error =
      report.error && report.error !== said ? `${report.error}\n--- then:\n${said}` : said;
    writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    process.exit(1);
  });

// The attention check (art-daddy/backlog#333) on the REAL app: when the app starts waiting on the person and its window
// is behind another program's, Windows is asked to flash its taskbar button; with the window in front, nothing is
// asked. Judged twice over: on what the app says it did (lib/attention.ts keeps a record, read through the dev build's
// seam in src/main.tsx) and on what the Windows shell was told (window.ps1 hears HSHELL_FLASH for the app's window).
//
//   node --experimental-websocket e2e/desktop/attention/run.mjs
//
// What a run does:
// - Builds the shell from THIS worktree under its own identity (com.artdaddy.qa.attention, its own link scheme), as the
//   export lane does (e2e/desktop/export/app.mjs says why), serves the page with Vite (hot reload off) and points it at
//   a stand-in server on 127.0.0.1. The stand-in answers the build check, and answers each model round with a written
//   reply: the first round of a prompt asks for a paid picture (generate_image), which the app's default mode stops to
//   ask about, and the round after a refusal answers in words. Every other route, /auth/ included, is refused with 503
//   (a 401 there would sign the owner out of his installed app: the keychain entry is shared, art-daddy/backlog#99). No
//   request can reach a model or a vendor, and the picture is never allowed. The assistant is switched on through the
//   page's own auth store, which with no server stays offline.
// - Moves the front between the app and its own test window (window.ps1) the way a person does, never with a key or the
//   pointer, and gives the front back at the end to whatever window had it before the run.
// - Waits on the person these ways: the approval bar with the window in front (nothing asked) and behind another window
//   (asked), then gone while the person is still away (the call taken back: the shell hears the app's flash stop, the
//   window still behind); a confirm dialog (Delete this chat?) behind another window, with a box of the system's own
//   opened over it in the same absence (one call for both, still flashing once the box is answered), the person coming
//   back to it (the call taken back), and again in a new absence, closing while they are away (the flash stops); the
//   browser engine's prompt box (Rename project) behind another window; and a box of the system's own (Discard unsaved
//   changes?, through lib/confirm.ts) behind another window. The system's boxes are closed by the test window as their
//   X button does.
// - Creates one project, `sweep_qa-attention`, and removes it through the app at the end (closed first: the app never
//   removes the project that is open), checking its folder is gone; what an earlier run left is removed at the start.
//
// What the first run of this check found (2 Dec 2026): on Windows `isFocused()` answers false while the app is in front
// and in use (the web view holds the keyboard focus, which the shell takes from the window), so the helper now asks the
// page too (lib/attention.ts, inFront). The checks print both answers.
//
// Run it inside the lab's real-app slot. Output: reports/qa/attention/run-<stamp>/ (report.json, shell.jsonl, the
// stand-in's request log, the app's log, screenshots). Exit code 1 when a check failed; a row that fails for an open bug
// (art-daddy/backlog#373) is an expected failure (XFAIL) only when its recorded trace shows that bug's signature
// (bug373.mjs, checked by bug373.check.mjs), any other failure of it is an ordinary one, and passing it fails the run so
// that the mark is removed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { connectPage } from "../export/cdp.mjs";
import { projectsRoot } from "../webdriver.mjs";
import {
  BUG_373,
  classify,
  earlyWithdrawalOnSecondQuestion,
  nothingLeftAfterEarlyWithdrawal,
} from "./bug373.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const IDENTIFIER = "com.artdaddy.qa.attention";
const LINK_SCHEME = "artdaddy-qa-attention";
const PAGE_PORT = Number(process.env.ARTDADDY_QA_ATTENTION_PAGE_PORT || 5333);
const CDP_PORT = Number(process.env.ARTDADDY_QA_ATTENTION_CDP_PORT || 9333);
const API_PORT = Number(process.env.ARTDADDY_QA_ATTENTION_API_PORT || 8333);
const PROJECT_NAME = "sweep_qa-attention";
/** How long after a wait begins its ask must have settled (the record and the shell's report). */
const SETTLE_MS = 2_500;
/** How long the stand-in takes to ask for the picture: the person turns to another window meanwhile. */
const HOLD_MS = 6_000;
/** How long a box stays open with nobody answering it, before the run answers it. */
const BOX_OPEN_MS = 3_000;
/** After a wait ends: how long a flash already on its way may still be heard, then how long the shell must hear none. A
 *  flash that lasts is heard about once a second. */
const STOP_GRACE_MS = 1_500;
const STOP_WATCH_MS = 5_000;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "attention", `run-${stamp}`);
mkdirSync(runDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();

const report = {
  lane: "e2e/desktop/attention",
  started: new Date().toISOString(),
  build: {},
  checks: [],
  notes: [],
};
/** A row marked for an open bug (art-daddy/backlog#373) is an expected failure only when its recorded trace shows the
 *  bug's signature (bug373.mjs says what that is); any other failure of it is an ordinary one. A pass means the bug is
 *  gone and fails the run so that the mark is removed. Returns whether the check passed. */
function check(name, ok, detail, bug = null, signature = false) {
  const verdict = classify({ ok: !!ok, bug, signature });
  if (verdict === "xpass" || verdict === "xfail") {
    report.checks.push({
      name: `${bug} | ${name}`,
      ok: false,
      info: verdict === "xfail",
      expectedFailure: bug,
      passed: verdict === "xpass",
      ...detail,
    });
    console.log(
      `${verdict === "xpass" ? "XPASS (remove the mark)" : "XFAIL"} ${bug} | ${name}${detail ? ` ${JSON.stringify(detail)}` : ""}`,
    );
    return !!ok;
  }
  report.checks.push({ name, ok: !!ok, ...detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` ${JSON.stringify(detail)}` : ""}`);
  return !!ok;
}

/** No model key may reach the app or anything it starts. */
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(key)) delete env[key];
  return { ...env, ...extra };
}

// ---------------------------------------------------------------------------------------------------------------
// The stand-in server.

const USAGE = { input_tokens: 1200, output_tokens: 40, reasoning_tokens: 0, cost_usd: 0 };
let callSeq = 0;
const askForPicture = () => ({
  kind: "tool_calls",
  pending_calls: [
    {
      call_id: `call_qa_attention_${++callSeq}`,
      name: "generate_image",
      arguments: { prompt: "a red kite over green hills at dawn", aspect_ratio: "9:16" },
      rationale: "I'll make a picture for the opening.",
    },
  ],
  final_text: "",
  error: "",
  finish_reason: "tool_calls",
  usage: { ...USAGE },
  provider_snapshot: {},
});
const answerInWords = () => ({
  kind: "text",
  pending_calls: [],
  final_text: "All right, no picture.",
  error: "",
  finish_reason: "stop",
  usage: { ...USAGE },
  provider_snapshot: {},
});

function startBackend() {
  const seen = [];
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
          /* a round with no body is answered in words */
        }
        const results = round?.round_input?.tool_results;
        const words = Array.isArray(results) && results.length > 0;
        const result = words ? answerInWords() : askForPicture();
        if (round?.history_mode === "client") result.history_mode = "client";
        seen.push(`${new Date().toISOString()} POST ${p} 200 (${result.kind})`);
        res.writeHead(200, {
          ...cors,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Request-ID": `qa-attention-${callSeq}`,
        });
        res.flushHeaders();
        // The picture is asked for a moment after the prompt, as a model takes its time: long enough for the person to
        // have turned to another window, which is when the approval lands.
        setTimeout(
          () => res.end(`event: result\r\ndata: ${JSON.stringify(result)}\r\n\r\n`),
          words ? 0 : HOLD_MS,
        );
        return;
      }
      answer(503, { detail: "attention check stand-in: no service here" });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(API_PORT, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${API_PORT}`,
        seen,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    );
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The shell, the page and the app.

const tauriConfig = () => ({
  identifier: IDENTIFIER,
  build: { devUrl: `http://127.0.0.1:${PAGE_PORT}`, beforeDevCommand: "", beforeBuildCommand: "" },
  plugins: { "deep-link": { desktop: { schemes: [LINK_SCHEME] } } },
});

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

function launchApp() {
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
  child.on("exit", () => writeFileSync(path.join(runDir, "app.log"), Buffer.concat(chunks)));
  return child;
}

/** The test window: it stands in front of the app, and hears what the shell is told (window.ps1). */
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
      const since = Date.now() - 1;
      child.stdin.write(`${line}\n`);
      return next((e) => e.event === event && e.t >= since);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The checks.

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("the attention check reads the Windows shell");

  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: git("status", "--short") === "",
  };
  const linkBefore = spawnSync(
    "reg",
    ["query", "HKCU\\Software\\Classes\\artdaddy\\shell\\open\\command", "/ve"],
    { encoding: "utf8" },
  ).stdout.trim();

  const win = startWindow();
  const ready = await win.ready();
  check("the test window hears the shell", ready.hooked, { window: ready.hwnd });
  const before = await win.command("fg", "fg");
  report.notes.push(`in front before the run: pid ${before.foreground.pid}`);
  await win.command("selfflash", "selfflash");
  const selfFlash = await new Promise((resolve) => {
    const end = Date.now() + 5_000;
    const look = () => {
      const hit = win.events.find((e) => e.event === "flash" && e.hwnd === ready.hwnd);
      if (hit || Date.now() > end) resolve(hit);
      else setTimeout(look, 100);
    };
    look();
  });
  check(
    "the shell reports a flash (the test window's own, before anything relies on it)",
    !!selfFlash,
  );

  const backend = await startBackend();
  const page = await startPage(backend.url);
  let app = null;
  let d = null;
  const projects = [];
  /** Remove these `sweep_qa_attention_` projects through the app's own removal (folder and list entry), and say
   *  whether each folder is gone. The app never removes the project that is open, so that is closed first. */
  async function removeProjects(ids) {
    if (await d.eval("location.pathname.startsWith('/p/')")) {
      await d.key("Escape");
      await d.clickText("File", { sel: "button" });
      await d.clickText("Close Project", { sel: "button,[role=menuitem]" });
      await d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      await sleep(400);
    }
    const out = [];
    for (const id of ids.filter((x) => /^sweep_qa_attention_/.test(x))) {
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
  try {
    report.build.shell = buildShell();
    app = launchApp();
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
    d = await connectPage(CDP_PORT, 120_000, () => app.exitCode !== null);
    await d.waitFor(
      `[...document.querySelectorAll('button')].some(b => (b.innerText ?? '').trim() === 'File')`,
      300_000,
    );
    report.build.version = await d.eval(
      `window.__TAURI_INTERNALS__.invoke('plugin:app|version').catch((e) => 'unknown: ' + e)`,
    );
    await d.waitFor(`!!window.__artdaddyTest?.attention`, 30_000);
    // What an earlier run of this check left (a run that stopped half-way), removed through the app first.
    const leftovers =
      await d.eval(`import('/src/store/projects.ts').then(async ({ useProjects }) => {
      await useProjects.getState().refresh();
      return useProjects.getState().projects.map((p) => p.id).filter((id) => /^sweep_qa_attention_/.test(id));
    })`);
    if (leftovers.length) report.leftoversRemoved = await removeProjects(leftovers);

    const found = await win.command(`find ${app.pid}`, "found");
    const appWindow = found.windows.find((w) => w.title === "ArtDaddy") ?? found.windows[0];
    if (!appWindow) throw new Error("the app's window was not found");
    report.build.window = appWindow.hwnd;

    /** In front, by the page's answer and by the system's: on Windows the system's says no while the page holds the
     *  keyboard focus (lib/attention.ts asks both, for that reason). */
    const focusState = () =>
      d.eval(`Promise.all([
        document.hasFocus(),
        window.__TAURI_INTERNALS__.invoke('plugin:window|is_focused', { label: 'main' }).catch(() => null),
      ]).then(([page, system]) => ({ page, system }))`);
    const focused = async () => {
      const { page, system } = await focusState();
      return page === true || system === true;
    };
    const record = () => d.eval(`window.__artdaddyTest.attention()`);
    const flashesSince = (t) =>
      win.events.filter((e) => e.event === "flash" && e.hwnd === appWindow.hwnd && e.t >= t).length;
    const flashesBetween = (from, to) =>
      win.events.filter(
        (e) => e.event === "flash" && e.hwnd === appWindow.hwnd && e.t >= from && e.t < to,
      ).length;
    const activatedSince = (t) =>
      win.events.filter((e) => e.event === "activated" && e.hwnd === appWindow.hwnd && e.t >= t)
        .length;
    const toFront = async () => {
      await win.command(`give ${appWindow.hwnd}`, "give");
      const end = Date.now() + 10_000;
      while (!(await focused())) {
        if (Date.now() > end)
          throw new Error(
            `the app did not come to the front: ${JSON.stringify(await focusState())}`,
          );
        await sleep(150);
      }
    };
    const behind = async () => {
      await win.command("front", "front");
      const end = Date.now() + 10_000;
      while (await focused()) {
        if (Date.now() > end)
          throw new Error(`the app stayed in front: ${JSON.stringify(await focusState())}`);
        await sleep(150);
      }
    };
    /** Run `wait` (what makes the app wait on the person), then report what the app and the shell said of it. A row
     *  marked with `bug` is an expected failure only when `signature(trace)` holds of what it recorded. Returns whether
     *  the row passed. */
    const scenario = async (
      name,
      wait,
      expect,
      bug = null,
      signature = null,
      detailExtra = null,
    ) => {
      const startedAt = Date.now();
      const focus = await focusState();
      const inFront = focus.page === true || focus.system === true;
      const seenBefore = (await record()).length;
      await wait();
      await sleep(SETTLE_MS);
      const outcomes = (await record()).slice(seenBefore).map((r) => r.outcome);
      const flashes = flashesSince(startedAt);
      const activations = activatedSince(startedAt);
      const ok = expect({ inFront, outcomes, flashes });
      const shows = !ok && signature ? signature({ inFront, activations, outcomes }) : false;
      const passed = check(
        name,
        ok,
        {
          focus,
          outcomes,
          shellFlashes: flashes,
          ...(bug ? { activations } : {}),
          ...detailExtra?.(),
        },
        bug,
        shows,
      );
      await d
        .screenshot(path.join(runDir, `${name.replace(/[^\w]+/g, "-").slice(0, 60)}.png`))
        .catch(() => {});
      return { passed, signature: shows };
    };
    /** Run `end` (what ends the last wait on the person) while the window is behind, then check that the app took its
     *  call back and that the shell stopped hearing the app's taskbar flash, the window still behind. */
    const stopsFlashing = async (name, end) => {
      const flashingBefore = flashesBetween(Date.now() - 3_000, Date.now());
      const seenBefore = (await record()).length;
      await end();
      const endedAt = Date.now();
      await sleep(STOP_GRACE_MS + STOP_WATCH_MS);
      const outcomes = (await record()).slice(seenBefore).map((r) => r.outcome);
      const flashesAfter = flashesBetween(
        endedAt + STOP_GRACE_MS,
        endedAt + STOP_GRACE_MS + STOP_WATCH_MS,
      );
      const stillBehind = !(await focused()) && activatedSince(endedAt) === 0;
      check(
        name,
        flashingBefore > 0 && outcomes.includes("ended") && flashesAfter === 0 && stillBehind,
        { outcomes, flashingBefore, flashesAfter, stillBehind },
      );
    };

    // A project, and the assistant switched on (there is no server to say who is signed in).
    await d.key("Escape");
    await d.clickText("File", { sel: "button" });
    await d.clickText("New Project…", { sel: "button,[role=menuitem]" });
    const nameBox = 'input[placeholder="Project name…"]';
    await d.waitFor(`!!document.querySelector(${JSON.stringify(nameBox)})`);
    await d.click(nameBox);
    await d.type(PROJECT_NAME);
    await d.clickText("Create", { sel: "button" });
    const id = await d.waitFor(
      "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
      120_000,
    );
    projects.push(id);
    await d.eval(
      `import('/src/store/auth.ts').then((m) => { m.useAuth.setState({ status: 'unlocked' }); return m.useAuth.getState().status; })`,
    );
    const composer = 'textarea[placeholder="Message the editor…"]';
    await d.waitFor(
      `!!document.querySelector(${JSON.stringify(composer)}) && !document.querySelector(${JSON.stringify(composer)}).disabled`,
      30_000,
    );

    // While the window is in front the person's input is real (CDP's pointer and keys). While it is behind, nothing is
    // pressed that way: input sent over CDP gives the page the focus of a window nobody is looking at
    // (document.hasFocus() turns true; found on the second run), which no person can do. What happens behind happens
    // the way it does for a person away from the window: the model's answer lands, or the app opens something itself
    // (here a click made by the page's own code, element.click(), which moves no focus).
    const press = async (what, js) => {
      const ok = await d.eval(
        `(() => { const e = ${js}; if (!e) return false; e.click(); return true; })()`,
      );
      if (!ok) throw new Error(`nothing to press: ${what}`);
    };
    const buttonText = (text, within = "document") =>
      `[...${within}.querySelectorAll('button')].find((b) => (b.innerText ?? '').trim() === ${JSON.stringify(text)})`;
    const modal = `document.querySelector('[role="dialog"][aria-modal="true"]')`;

    /** The person asks for a picture in the window (it is in front: they are typing). */
    const sendPrompt = async () => {
      await d.click(composer);
      await d.type("Make a picture for the opening.");
      await d.key("Enter");
      await d.waitFor(`!document.querySelector(${JSON.stringify(composer)}).value`, 10_000);
    };
    const approvalLands = () => d.waitFor(`document.body.innerText.includes('wants to:')`, 60_000);
    const refuse = async () => {
      await press("Deny", buttonText("Deny"));
      await d.waitFor(
        `!document.body.innerText.includes('wants to:') && document.body.innerText.includes('All right, no picture.')`,
        60_000,
      );
      await d.waitFor(
        `!!document.querySelector(${JSON.stringify(composer)}) && !document.querySelector(${JSON.stringify(composer)}).disabled`,
        30_000,
      );
    };
    const confirmDelete = async () => {
      // The list may still be open from the last time (a click from the page's code is not a click outside it).
      if (
        !(await d.eval(
          `document.querySelector('[aria-label="Chat history"]')?.getAttribute('aria-expanded') === 'true'`,
        ))
      )
        await press("Chat history", `document.querySelector('[aria-label="Chat history"]')`);
      await d.waitFor(`!!document.querySelector('[aria-label^="Delete chat:"]')`, 10_000);
      await press("Delete chat", `document.querySelector('[aria-label^="Delete chat:"]')`);
      await d.waitFor(`document.body.innerText.includes('Delete this chat?')`, 10_000);
    };
    const cancelConfirm = async () => {
      await press("Cancel", buttonText("Cancel", modal));
      await d.waitFor(`!document.body.innerText.includes('Delete this chat?')`, 10_000);
    };

    // 1. The approval bar with the window in front: the person is looking at it, nothing is asked.
    await toFront();
    await scenario(
      "approval, window in front: nothing asked",
      async () => {
        await sendPrompt();
        await approvalLands();
      },
      ({ inFront, outcomes, flashes }) =>
        inFront && outcomes.length > 0 && outcomes.every((o) => o === "in_front") && flashes === 0,
    );
    await refuse();

    // 2. The person asks for a picture, turns to another window, and the approval lands while they are away: asked,
    //    and the shell is told to flash the app's taskbar button.
    await toFront();
    await sendPrompt();
    await behind();
    await scenario(
      "approval, window behind another: the taskbar is asked to flash",
      approvalLands,
      ({ inFront, outcomes, flashes }) =>
        !inFront && outcomes.filter((o) => o === "requested").length === 1 && flashes > 0,
    );

    // 3. The approval goes away while the person is still away (answered from the page, as Stop, the turn's end or
    //    another surface would take it): nothing waits on them any more, so the call is taken back and the taskbar
    //    stops flashing, the window still behind.
    await stopsFlashing(
      "the approval goes away while the person is away: the call is taken back and the taskbar stops flashing",
      refuse,
    );

    // 4. Two waits in one absence. Delete this chat? opens: asked again, as the call for the approval was taken back.
    //    Then a box of the system's own opens over it (through lib/confirm.ts, from the page's code): the call is out
    //    already, so nothing more is asked. The box is closed; the confirm still waits, so the flash goes on.
    //    New chat puts the chat with the approvals away, so it can be deleted; it is offered once the turn is over.
    await d.waitFor(
      `document.querySelector('[aria-label="New chat"]')?.disabled === false`,
      30_000,
    );
    await press("New chat", `document.querySelector('[aria-label="New chat"]')`);
    await d.waitFor(`document.body.innerText.includes('Ask anything, or start with:')`, 30_000);
    const askedAgain = await scenario(
      "confirm (Delete this chat?), same absence after the call was taken back: asked again",
      confirmDelete,
      ({ inFront, outcomes, flashes }) =>
        !inFront && outcomes.filter((o) => o === "requested").length === 1 && flashes > 0,
    );
    let overBoxes = [];
    let boxClosedAt = 0;
    let frontDuring = null;
    let outcomesWhileOpen = [];
    let activationsWhileOpen = null;
    let boxOpenedAt = 0;
    const beforeBox = (await record()).length;
    const overConfirm = await scenario(
      "a box of the system's own over the confirm, same absence: nothing more asked",
      async () => {
        boxOpenedAt = Date.now();
        await d.eval(`import('/src/lib/confirm.ts').then((m) => {
          void m.showMessage('ArtDaddy QA: a second wait on the person (attention check)');
          return true;
        })`);
        await sleep(BOX_OPEN_MS);
        // What the app had recorded, and whether it was in front, while the box was still open and unanswered.
        frontDuring = await focused();
        activationsWhileOpen = activatedSince(boxOpenedAt);
        outcomesWhileOpen = (await record()).slice(beforeBox).map((r) => r.outcome);
        const end = Date.now() + 10_000;
        while (!overBoxes.length && Date.now() < end) {
          overBoxes = (await win.command(`closebox ${app.pid}`, "closebox")).windows;
          if (!overBoxes.length) await sleep(500);
        }
        boxClosedAt = Date.now();
      },
      ({ inFront, outcomes }) =>
        !inFront &&
        overBoxes.length > 0 &&
        outcomes.length > 0 &&
        outcomes.every((o) => o === "already_asked"),
      BUG_373,
      (trace) =>
        earlyWithdrawalOnSecondQuestion({
          ...trace,
          frontDuring,
          activations: activationsWhileOpen,
          outcomesWhileOpen,
          setupOk: askedAgain.passed,
          boxSeen: overBoxes.length > 0,
        }),
      () => ({ frontDuring, activationsWhileOpen, outcomesWhileOpen }),
    );
    report.notes.push(
      `the box over the confirm, closed by the test window: ${JSON.stringify(overBoxes)}`,
    );
    await sleep(Math.max(0, boxClosedAt + STOP_GRACE_MS + STOP_WATCH_MS - Date.now()));
    const sinceBox = (await record()).slice(beforeBox).map((r) => r.outcome);
    const flashesAfterBox = flashesBetween(
      boxClosedAt + STOP_GRACE_MS,
      boxClosedAt + STOP_GRACE_MS + STOP_WATCH_MS,
    );
    check(
      "the box answered, the confirm still waiting: the call stands and the taskbar still flashes",
      !sinceBox.includes("ended") && flashesAfterBox > 0,
      { outcomes: sinceBox, flashesAfterBox },
    );

    // 5. The person comes back, the confirm still waiting: the absence ends and the call is taken back.
    const back = (await record()).length;
    await toFront();
    await sleep(800);
    const afterBack = (await record()).slice(back).map((r) => r.outcome);
    check(
      "the person comes back: the request is taken back",
      afterBack.includes("withdrawn"),
      { outcomes: afterBack, earlyWithdrawalSeen: overConfirm.signature },
      BUG_373,
      nothingLeftAfterEarlyWithdrawal({
        earlyWithdrawalSeen: overConfirm.signature,
        outcomes: afterBack,
      }),
    );
    await cancelConfirm();

    // 6. A confirm that opens while the window is behind another, in a new absence: asked. It then closes while the
    //    person is still away (its own way out: the dialog goes), which takes the call back and stops the flash.
    await behind();
    await scenario(
      "confirm (Delete this chat?), window behind another: the taskbar is asked to flash",
      confirmDelete,
      ({ inFront, outcomes, flashes }) =>
        !inFront && outcomes.filter((o) => o === "requested").length === 1 && flashes > 0,
    );
    await stopsFlashing(
      "the confirm closes while the person is away: the call is taken back and the taskbar stops flashing",
      cancelConfirm,
    );

    // 7. A box of the browser engine's own (Rename project: the prompt box) that opens while the window is behind
    //    another. The Open Project dialog is opened in front, as a person opens it; the box is then asked for while
    //    they are away, and left open for BOX_OPEN_MS (nobody is there to answer it) before it is dismissed.
    await toFront();
    await d.key("Escape");
    await d.clickText("File", { sel: "button" });
    await d.clickText("Open Project…", { sel: "button,[role=menuitem]" });
    await d.waitFor(`document.body.innerText.includes('Open Project')`, 10_000);
    const dialogs = [];
    d.onEvent = (m) => {
      if (m.method === "Page.javascriptDialogOpening") {
        dialogs.push({ type: m.params?.type, message: m.params?.message, at: Date.now() });
        setTimeout(
          () => void d.cdp.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {}),
          BOX_OPEN_MS,
        );
      }
    };
    await behind();
    await scenario(
      "the prompt box (Rename project), window behind another: asked before it opens",
      async () => {
        await press(
          "Rename",
          `[...document.querySelectorAll('button')].find((b) => (b.innerText ?? '').trim() === ${JSON.stringify(PROJECT_NAME)})?.parentElement?.querySelector('button[title="Rename"]')`,
        );
        const end = Date.now() + 10_000;
        while (!dialogs.length && Date.now() < end) await sleep(50);
        await sleep(BOX_OPEN_MS + 500); // the page answers nothing while the box is open
      },
      ({ inFront, outcomes, flashes }) =>
        !inFront &&
        dialogs.some((x) => x.type === "prompt") &&
        outcomes.filter((o) => o === "requested").length === 1 &&
        flashes > 0,
    );
    report.notes.push(`boxes the page opened: ${JSON.stringify(dialogs)}`);
    d.onEvent = null;

    // 8. A box of the system's own (the dialog plugin's, through lib/confirm.ts) that opens while the window is
    //    behind another: "Discard unsaved changes?", asked from the unsaved-changes dialog a close from the taskbar
    //    raises. That dialog is opened in front here (through the page's close coordinator, as the close does);
    //    Discard is then pressed by the page's own code while the person is away, and the box is left open for
    //    BOX_OPEN_MS before the test window closes it (its X button: Cancel, so nothing is discarded).
    await toFront();
    await d.key("Escape");
    await d.eval(`import('/src/store/closeCoordinator.ts').then(({ useCloseCoordinator }) => {
      useCloseCoordinator.getState().setPending({ failedId: ${JSON.stringify(id)}, target: null, exit: false, kind: 'unsaved' });
      return true;
    })`);
    await d.waitFor(`document.body.innerText.includes('Save changes before closing?')`, 10_000);
    await behind();
    let boxes = [];
    await scenario(
      "a box of the system's own (Discard unsaved changes?), window behind another: asked before it opens",
      async () => {
        await press("Discard changes", buttonText("Discard changes", modal));
        await sleep(BOX_OPEN_MS);
        const end = Date.now() + 10_000;
        while (!boxes.length && Date.now() < end) {
          boxes = (await win.command(`closebox ${app.pid}`, "closebox")).windows;
          if (!boxes.length) await sleep(500);
        }
      },
      ({ inFront, outcomes, flashes }) =>
        !inFront &&
        boxes.length > 0 &&
        outcomes.filter((o) => o === "requested").length === 1 &&
        flashes > 0,
    );
    report.notes.push(`system boxes closed by the test window: ${JSON.stringify(boxes)}`);
    await d.waitFor(`document.body.innerText.includes('Save changes before closing?')`, 10_000);
    await press("Cancel", buttonText("Cancel", modal));
    await d.waitFor(`!document.body.innerText.includes('Save changes before closing?')`, 10_000);
    await toFront();
  } finally {
    report.standIn = backend.seen;
    report.shell = win.events;
    // Put it back: this run's project, the app, the page, the stand-in, the test window, the front, the link key.
    if (d) {
      const removed = await removeProjects(projects).catch((e) => [{ error: String(e) }]);
      report.projectsRemoved = removed;
      check(
        "this run's project is removed (folder and list)",
        projects.length === 0 ||
          (removed.length === projects.length && removed.every((r) => r.gone)),
        { removed },
      );
      d.close();
    }
    if (app?.pid)
      spawnSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"], { encoding: "utf8" });
    await page.close().catch(() => {});
    await backend.close().catch(() => {});
    await win.command(`give ${before.foreground.hwnd}`, "give").catch(() => {});
    await win.command("quit", "quit").catch(() => {});
    spawnSync("reg", ["delete", `HKCU\\Software\\Classes\\${LINK_SCHEME}`, "/f"], {
      encoding: "utf8",
    });
    const linkAfter = spawnSync(
      "reg",
      ["query", "HKCU\\Software\\Classes\\artdaddy\\shell\\open\\command", "/ve"],
      { encoding: "utf8" },
    ).stdout.trim();
    check("the installed app's sign-in link is unchanged", linkAfter === linkBefore);
    report.ended = new Date().toISOString();
    writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    writeFileSync(path.join(runDir, "stand-in.log"), backend.seen.join("\n"));
    console.log(`report: ${path.join(runDir, "report.json")}`);
  }
}

main()
  .then(() => process.exit(report.checks.every((c) => c.ok || c.info) ? 0 : 1))
  .catch((e) => {
    console.error(e);
    report.error = String(e?.stack ?? e);
    writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    process.exit(1);
  });

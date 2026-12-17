// The attachment note in the REAL app (QA of art-daddy/backlog#80, client pull request #203): every way a person attaches
// a file to a chat message names that file, in everything the app sends, by its library ref and its own name, never by
// where it is on the computer; and a file still coming in is said to be coming in.
//
//   start-screen     the start screen: a prompt, "Add footage…" (the native dialog), Start. On a page built for
//                    production (no React StrictMode double effect), so the first message goes out with the footage
//   paperclip        the paperclip (the native "Attach files" dialog), twice: a linked clip and a linked picture
//   os-drop          a clip dragged from the shell onto the chat box (a real OLE drop)
//   paste            a picture copied as a file to the Windows clipboard, pasted into the chat box (Ctrl+V)
//   documents        a PDF and a Word document by the paperclip: read by their doc_ refs
//   retry-resend     the round fails, "Try again"; then thumbs down (the problem report); then Restore Checkpoint and
//                    the same message sent again
//   old-chat         a chat saved the way v0.31.0 saved it (the attachment's disk path in the file) is opened and
//                    carried on: what is sent with every later round, and the file once saved again
//   still-importing  a long file dropped on the chat (Send waits for it), and a long File > Import Media while a message
//                    is sent (the import note)
//
// Every file attached is a copy the lane makes in its run folder, under folders named like a person's (spaces, a
// OneDrive folder, a folder called Private) inside this computer's account folder, so the account name and those
// folders are what must never reach anything sent. For each message the lane keeps the request the stand-in received
// (the model's input is rebuilt from it: round_input.user_text and the chat history in transcript.requests) and judges:
// the note's line for each file gives its ref (the library row's id, media_…, or a doc_ ref for a document) and its
// name; no folder of the file, no account name and no disk path in the message, in the history, in the saved chat or in
// a problem report; nothing anywhere in the request names a folder of the file or the account. The record the server
// keeps of each message (its prompt row) is made from round_input.user_text, whole but for attached documents' text,
// so the message's check is the row's check; the lane also writes every message's text to prompts.json, for a reader
// with the server's own code to turn into its rows.
//
//   python <wiki>/scripts/dispatch.py slot heavy --item <item> -- node --experimental-websocket e2e/desktop/agent-and-models/attachRefs.mjs --build-only
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/agent-and-models/attachRefs.mjs [filter] [--no-bundle]
//
// The rules it keeps are the context-window lane's (../context-window/run.mjs, README there): its own identity
// (`com.artdaddy.qa.attach`, link scheme `artdaddy-qa-attach`, window "ArtDaddy QA (test): attachments") through
// TAURI_CONFIG, so a test build's own data folder and saved sign-in; the API is an in-process stand-in
// (attachStandIn.mjs) that answers every model round from pre-written replies, refuses every paid route, every sign-in
// route and every request with a token; nothing reaches a model, a vendor or a payment provider; the AI is switched on
// in the page's own sign-in store (the one test hook; buildPage.mjs adds its handle to the built page); throwaway
// projects only (`sweep_qa-attach …`), removed through the app at the end. The drag moves
// the PC's mouse and holds its button for about two seconds, and the paste puts a file on the Windows clipboard for a
// moment (clipboard.ps1 keeps whatever was there in memory and puts it back): run the lane only inside the real-app slot.
//
// Output: reports/qa/agent-and-models/attach-<stamp>/ (report.json; rounds/<scenario>-<n>.json, each request the stand-in
// received; feedback-<n>.json; prompts.json; the saved chats; app logs; screenshots on a failure). The waits go to
// the shared timing file (e2e/lib/timing.mjs), named `attachments: … [real app]`. Exit code 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { record } from "../../lib/timing.mjs";
import { manifest } from "../../ui/context-window/fixtures/generate.mjs";
import { errorResult, say, stream } from "../context-window/replies.mjs";
import { openMenu, removeProjects } from "../export/journey.mjs";
import { projectsRoot } from "../webdriver.mjs";
import { AttachStandIn } from "./attachStandIn.mjs";
import { documentTag, lastPart, noteLine, refOfLine, telltaleFolders, tracesIn } from "./leaks.mjs";

// This lane's own page and debugging ports, set before the MCP lane's app module reads them.
process.env.ARTDADDY_QA_MCP_PAGE_PORT = process.env.ARTDADDY_QA_ATTACH_PAGE_PORT || "5402";
process.env.ARTDADDY_QA_MCP_CDP_PORT = process.env.ARTDADDY_QA_ATTACH_CDP_PORT || "9402";
const {
  App,
  artdaddyProcesses,
  cleanEnv,
  exePath,
  PAGE_PORT,
  root,
  signInLinkTarget,
  sleep,
  startPage,
  processCommandLine,
} = await import("../mcp/app.mjs");

const IDENTIFIER = "com.artdaddy.qa.attach";
const here = path.dirname(fileURLToPath(import.meta.url));
const LINK_SCHEME = "artdaddy-qa-attach";
const WINDOW_TITLE = "ArtDaddy QA (test): attachments";
const API_PORT = Number(process.env.ARTDADDY_QA_ATTACH_API_PORT || 8402);
const OURS = /^sweep_qa_attach_/;

/** Every selector and visible word the lane finds the screen by (roles, labels and words, never class names). */
const UI = {
  pane: 'section[aria-label="Assistant"]',
  messageBox: '[role="group"][aria-label="Message box"]',
  composer: 'textarea[placeholder="Message the editor…"]',
  attach: 'button[aria-label="Attach"]',
  send: 'button[aria-label="Send"]',
  chatDropZone: '[data-artdaddy-drop="chat"]',
  removeAttachment: 'button[aria-label="remove attachment"]',
  attachDialog: "Attach files",
  footageDialog: "Add footage",
  importDialog: "Link media*",
  pickerPrompt: "#picker-prompt",
  footageList: 'ul[aria-label="Footage"]',
  projectName: 'input[placeholder="Project name…"]',
  importing: '[role="status"][aria-label="importing media"]',
  tryAgain: "Try again",
  restore: "Restore Checkpoint",
  badResponse: 'button[aria-label="Bad response"]',
  stop: "⏹ Stop",
};

/** The waits a person feels, against these limits (first runs on the lab PC; not yet in e2e/timing-budgets.json). */
const BUDGET = {
  chipMs: 15_000,
  firstMessageMs: 30_000,
};

const argv = process.argv.slice(2);
const buildOnly = argv.includes("--build-only");
const noBundle = argv.includes("--no-bundle");
const filter = argv.find((a) => !a.startsWith("--")) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "agent-and-models", `attach-${stamp}`);
const roundsDir = path.join(runDir, "rounds");
const filesDir = path.join(runDir, "files");
mkdirSync(roundsDir, { recursive: true });
// Everything the lane prints also goes to progress.log in the run folder, to follow a run while the slot holds its output.
const printLine = console.log.bind(console);
console.log = (...parts) => {
  printLine(...parts);
  try {
    appendFileSync(
      path.join(runDir, "progress.log"),
      `${new Date().toISOString().slice(11, 19)} ${parts.map(String).join(" ")}\n`,
    );
  } catch {
    /* the run folder is gone: printing is enough */
  }
};

const DROP_HELPER = path.join(root, "e2e", "desktop", "media-library", "osDropFiles.ps1");
const DIALOG_HELPER = path.join(root, "e2e", "desktop", "export", "nativeDialog.ps1");
const CLIPBOARD_HELPER = path.join(root, "e2e", "desktop", "agent-and-models", "clipboard.ps1");
const FFMPEG = path.join(
  root,
  "src-tauri",
  "binaries",
  "artdaddy-ffmpeg-x86_64-pc-windows-msvc.exe",
);

const MEDIA = path.join(root, "e2e", "ui", "agent-and-models", "fixtures", "media");
const DOCS = path.join(root, "e2e", "ui", "context-window", "fixtures", "documents");
const CLIP = path.join(MEDIA, "two_seconds.mp4");
const STILL = path.join(MEDIA, "still.png");
const PDF = path.join(DOCS, "brief-3p.pdf");
const DOCX = path.join(DOCS, "style-guide.docx");
const needlesOf = (name) =>
  (manifest().files.find((f) => f.name === name)?.needles ?? []).map((n) => n.text);

/** The computer's account name: what a Windows path to anything in this account's folders names. */
const ACCOUNT = os.userInfo().username;

/** The person's folders the lane makes its copies under (spaces, a OneDrive folder, a folder called Private). */
const PERSON = path.join(filesDir, "Users QA203", "Asha Verma QA203");
const FOLDER = {
  private: path.join(PERSON, "OneDrive - Contoso QA203", "Private QA203"),
  pictures: path.join(PERSON, "Pictures QA203"),
  desktop: path.join(PERSON, "Desktop QA203"),
  documents: path.join(PERSON, "Documents QA203"),
  videos: path.join(PERSON, "Videos QA203"),
};

const report = {
  lane: "e2e/desktop/agent-and-models/attachRefs.mjs",
  started: new Date().toISOString(),
  filter,
  machine: { host: os.hostname(), cpus: os.cpus().length },
  build: {},
  scenarios: [],
  timings: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const brief = (v, n = 300) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};
const wait = (what) => `attachments: ${what} [real app]`;

// ---------------------------------------------------------------------------------------------------------------
// The shell, under this lane's own identity, and the two pages it can load.

function tauriConfig() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  return {
    identifier: IDENTIFIER,
    build: {
      devUrl: `http://127.0.0.1:${PAGE_PORT}`,
      beforeDevCommand: "",
      beforeBuildCommand: "",
    },
    // A merge patch replaces a list whole, so the shipped window is copied and only its title changes.
    app: { windows: [{ ...conf.app.windows[0], title: WINDOW_TITLE }] },
    plugins: { "deep-link": { desktop: { schemes: [LINK_SCHEME] } } },
  };
}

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

/** The page as a production build makes it (buildPage.mjs: `vite build` in the client's e2e mode, so React's production
 *  build, no StrictMode double effect), talking to `apiBase`. */
function buildBundle(outDir, apiBase, log) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [path.join(here, "buildPage.mjs"), outDir], {
    cwd: root,
    env: cleanEnv({
      VITE_API_BASE_URL: apiBase,
      VITE_E2E_AUTH_BYPASS: "1",
      VITE_SENTRY_DSN: "",
      NODE_ENV: "production",
    }),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  writeFileSync(log, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  if (r.status !== 0 || !existsSync(path.join(outDir, "index.html")))
    throw new Error(`the production page did not build (${r.status}); see ${log}`);
  return { ms: Math.round(performance.now() - t0) };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

/** Serve a built page on the lane's page port: its files, and index.html for any route the app's router owns. */
async function serveBundle(dir) {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url || "/").split("?")[0]);
    let file = path.join(dir, url);
    if (!file.startsWith(dir) || !existsSync(file) || statSync(file).isDirectory())
      file = path.join(dir, "index.html");
    res.writeHead(200, {
      "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    });
    res.end(readFileSync(file));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PAGE_PORT, "127.0.0.1", resolve);
  });
  return {
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const linkKeyExists = () =>
  spawnSync("reg", ["query", `HKCU\\Software\\Classes\\${LINK_SCHEME}`], { encoding: "utf8" })
    .status === 0;
const removeLinkKey = () =>
  spawnSync("reg", ["delete", `HKCU\\Software\\Classes\\${LINK_SCHEME}`, "/f"], {
    encoding: "utf8",
  });

// ---------------------------------------------------------------------------------------------------------------
// What the app saved, read from disk.

const projectDir = (id) => path.join(projectsRoot(), id);
function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
const libraryRows = (id) =>
  readJson(path.join(projectDir(id), "internals", "library.json"), {}).clips ?? [];
const sessionFile = (id) => path.join(projectDir(id), "internals", "transcript.json");
const savedSession = (id) => readJson(sessionFile(id), null);
const savedRequests = (id) => savedSession(id)?.requests ?? [];
const savedMessage = (id, words) =>
  savedRequests(id).find((r) => String(r.message?.text ?? "").includes(words)) ?? null;
/** The library row of the file called `name` (a linked file's row keeps its own name). */
const rowNamed = (id, name) =>
  libraryRows(id).find((r) => r.filename === name || lastPart(r.path ?? "") === name) ?? null;

async function until(fn, ms, every = 100) {
  const end = performance.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() > end) return null;
    await sleep(every);
  }
}

/** Every string in `value` with where it is (a JSON path). */
function stringsOf(value, at = "$", out = []) {
  if (typeof value === "string") out.push({ at, value });
  else if (Array.isArray(value)) value.forEach((v, i) => stringsOf(v, `${at}[${i}]`, out));
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) stringsOf(v, `${at}.${k}`, out);
  return out;
}

/** The traces of `sources` anywhere in `value` (every string in it), each with where it is. */
function tracesAnywhere(value, sources, strict = false) {
  return stringsOf(value).flatMap(({ at, value: s }) =>
    tracesIn(s, { sources, account: ACCOUNT, strict }).map((t) => ({ ...t, field: at })),
  );
}
const said = (traces) =>
  traces.length
    ? traces
        .slice(0, 4)
        .map((t) => `${t.what}${t.field ? ` at ${t.field}` : ""}: …${t.at}…`)
        .join(" | ")
    : "none";

// ---------------------------------------------------------------------------------------------------------------
// What a person does in the window (CDP: real pointer and keyboard input), and what the screen shows.

function pageLib(ui) {
  if (window.__attachQa) return window.__attachQa;
  const visible = (e) => {
    if (!e || !e.getBoundingClientRect) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const box = () => [...document.querySelectorAll(ui.messageBox)].find(visible) ?? null;
  const name = (b) => (b.getAttribute("aria-label") ?? b.innerText ?? "").trim();
  const lib = {
    at(e) {
      if (!e) return null;
      e.scrollIntoView({ block: "center" });
      const r = e.getBoundingClientRect();
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        disabled: !!e.disabled || e.getAttribute("aria-disabled") === "true",
      };
    },
    paneText: () => document.querySelector(ui.pane)?.innerText ?? "",
    attachEl: () => [...document.querySelectorAll(ui.attach)].find(visible) ?? null,
    uploading: () => (lib.attachEl()?.innerText ?? "").includes("\u2026"),
    sendDisabled: () => {
      const s = [...document.querySelectorAll(ui.send)].find(visible);
      return s ? !!s.disabled : null;
    },
    chips: () =>
      [...(box()?.querySelectorAll(ui.removeAttachment) ?? [])].map((b) =>
        (b.parentElement?.innerText ?? "").replace("×", "").trim(),
      ),
    reading: () =>
      [...(box()?.querySelectorAll('[role="status"]') ?? [])].map(
        (e) => e.getAttribute("aria-label") ?? "",
      ),
    chip: (n) => lib.chips().find((c) => c.includes(n)) ?? null,
    composerValue: () => document.querySelector(ui.composer)?.value ?? null,
    buttonNamed: (n) =>
      [...document.querySelectorAll("button")].filter(visible).find((b) => name(b) === n) ?? null,
    lastButtonWith: (words) =>
      [...document.querySelectorAll("button")]
        .filter(visible)
        .filter((b) => (b.innerText ?? "").includes(words))
        .pop() ?? null,
    lastBadResponse: () => [...document.querySelectorAll(ui.badResponse)].pop() ?? null,
    importing: () => document.querySelector(ui.importing)?.innerText ?? null,
    footage: () =>
      [...document.querySelectorAll(`${ui.footageList} li`)].map((li) =>
        (li.innerText ?? "").replace("×", "").trim(),
      ),
    dropPoint() {
      const zone = [...document.querySelectorAll(ui.chatDropZone)].find(visible);
      if (!zone) return null;
      const target = zone.querySelector(ui.composer) ?? zone;
      target.scrollIntoView({ block: "center" });
      const r = target.getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y)?.closest("[data-artdaddy-drop]");
      return {
        x,
        y,
        dpr: window.devicePixelRatio || 1,
        zone: hit?.getAttribute("data-artdaddy-drop") ?? "",
      };
    },
  };
  window.__attachQa = lib;
  return lib;
}
const PAGE_LIB = `(${pageLib.toString()})(${JSON.stringify(UI)})`;
const L = (body) => `((L) => (${body}))(${PAGE_LIB})`;

async function press(d, expr, what, ms = 10_000) {
  const c = await d.waitFor(L(`L.at(${expr})`), ms).catch(() => null);
  if (!c) throw new Error(`${what} is not on screen`);
  if (c.disabled) throw new Error(`${what} is disabled`);
  await d.clickAtPoint(c.x, c.y);
}

const stopShown = `[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === ${JSON.stringify(UI.stop)})`;
const waitIdle = (d, ms = 30_000) => d.waitFor(`!(${stopShown})`, ms).catch(() => null);

async function typeInComposer(d, text) {
  await d.waitFor(
    `(() => { const b = document.querySelector(${JSON.stringify(UI.composer)}); return !!b && !b.disabled; })()`,
    30_000,
  );
  await d.click(UI.composer);
  await d.type(text);
}

/** Type a message and press Enter. */
async function send(d, text) {
  await typeInComposer(d, text);
  await d.key("Enter");
}

/** Press Enter in the chat box, as a person does after putting the cursor back in it. */
async function enterInComposer(d) {
  await d.click(UI.composer);
  await d.key("End");
  await d.key("Enter");
}

/** The AI switched on as a reachable server would leave it, the context-window lane's one test hook: a test build has
 *  no saved sign-in of its own, so the app stays "locked" (its chat box off) against a stand-in that signs nobody in.
 *  The dev page's sign-in store is reached through its module; the built page's through the hook buildPage.mjs adds. */
async function aiOn(d, dev) {
  const store = dev
    ? "import('/src/store/auth.ts').then(({ useAuth }) => useAuth)"
    : "Promise.resolve(globalThis.__artdaddyQaAuth)";
  const before = await d
    .waitFor(
      `${store}.then((a) => { const s = a?.getState().status; return s && s !== 'checking' ? s : null; })`,
      90_000,
    )
    .catch(() => null);
  const after = await d.eval(
    `${store}.then((a) => { a.setState({ status: 'unlocked' }); return a.getState().status; })`,
  );
  return `${before ?? "never settled"} -> ${after}`;
}

/** File > New Project, named `sweep_qa-attach <label>`. */
async function newProject(d, label) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) await closeProject(d);
  const name = `sweep_qa-attach ${label}`;
  await openMenu(d, "File", "New Project…");
  await d.waitFor(`!!document.querySelector(${JSON.stringify(UI.projectName)})`);
  await d.click(UI.projectName);
  await d.type(name);
  await d.clickText("Create", { sel: "button" });
  const id = await d.waitFor(
    "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
    120_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  await sleep(600);
  return { id, name };
}

async function closeProject(d) {
  await openMenu(d, "File", "Close Project");
  await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
  await sleep(400);
}

async function openProjectByName(d, project) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) await closeProject(d);
  await openMenu(d, "File", "Open Project…");
  await d.clickText(project.name, { sel: "button", ms: 20_000 });
  await d.waitFor(
    `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(project.id)}`,
    60_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
}

/** nativeDialog.ps1 without blocking this process (the page's modules come from a Vite server in it): -Kind save types
 *  -Path into the file name box of the dialog titled -Title and presses its OK button (Open, for an Open dialog). */
function nativeDialogAsync(pid, args) {
  return new Promise((resolve) => {
    const child = spawn(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        DIALOG_HELPER,
        "-ProcessId",
        String(pid),
        ...args,
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (b) => (out += b));
    child.on("error", (e) =>
      resolve({ ok: false, reason: `nativeDialog.ps1 did not start: ${e.message}` }),
    );
    child.on("close", () => {
      try {
        resolve(JSON.parse(out.trim().split(/\r?\n/).pop() ?? ""));
      } catch {
        resolve({ ok: false, reason: `nativeDialog.ps1 printed: ${out.slice(0, 300)}` });
      }
    });
  });
}

/** Answer the native file dialog titled `title` with `file`, after `open()` opens it. When `open()` was done (the
 *  helper answers the dialog within a second or two; its own exit comes later, so it cannot time what follows). */
async function pickInDialog(t, title, file, open) {
  const answer = nativeDialogAsync(t.app.pid, [
    "-Kind",
    "save",
    "-Title",
    title,
    "-Path",
    file,
    "-TimeoutMs",
    "60000",
  ]);
  await open();
  const opened = performance.now();
  const a = await answer;
  if (!a.ok) throw new Error(`the "${title}" dialog: ${a.reason ?? JSON.stringify(a)}`);
  return opened;
}

/** Wait until the message box holds a chip named `name` and nothing is still coming in or being read. */
async function chipLanded(d, name, ms = 60_000) {
  return d
    .waitFor(
      L(
        `L.chip(${JSON.stringify(name)}) && !L.uploading() && !L.reading().some((r) => r.startsWith('Reading ')) ? L.chip(${JSON.stringify(name)}) : null`,
      ),
      ms,
      150,
    )
    .catch(() => null);
}

/** The paperclip: the Attach button, the native dialog answered with `file`, and the chip it leaves. */
async function paperclip(t, file) {
  const name = lastPart(file);
  const clicked = await pickInDialog(t, UI.attachDialog, file, () =>
    press(t.d, "L.attachEl()", "the Attach button"),
  );
  const chip = await chipLanded(t.d, name);
  const ms = Math.round(performance.now() - clicked);
  t.check(
    `the paperclip: a chip named ${name} in the message box`,
    !!chip,
    chip ?? brief(await t.d.eval(L("L.chips()"))),
  );
  if (chip)
    t.time(
      wait(
        `the paperclip, Attach to the chip, the dialog answered by a script (${path.extname(name)})`,
      ),
      ms,
      BUDGET.chipMs,
    );
  return chip;
}

/** A real drag from the shell onto the chat box (osDropFiles.ps1). */
function dropHelper(args) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", DROP_HELPER, ...args],
    {
      encoding: "utf8",
      windowsHide: false,
      timeout: 60_000,
    },
  );
  return `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
}

async function dropOnChat(t, files) {
  const raised = dropHelper(["-ProcessId", String(t.app.pid), "-Raise"]);
  const [ox, oy, fg] = raised.split(",");
  if (!Number.isFinite(Number(ox)) || fg === "noapp" || fg === "nowindow")
    return { ok: false, why: `could not raise the app's window: ${raised}` };
  await sleep(1200);
  const at = await t.d.eval(L("L.dropPoint()"));
  if (!at) return { ok: false, why: "no chat drop zone on screen" };
  if (at.zone !== "chat")
    return { ok: false, why: `the page finds the drop zone "${at.zone}" there, not "chat"` };
  const x = Math.round(Number(ox) + at.x * at.dpr);
  const y = Math.round(Number(oy) + at.y * at.dpr);
  const out = dropHelper([
    "-ProcessId",
    String(t.app.pid),
    "-Files",
    files.join("|"),
    "-X",
    String(x),
    "-Y",
    String(y),
  ]);
  const released = Number(/releasedAt=(\d+)/.exec(out)?.[1] ?? NaN);
  const ok = !/ABORT|TIMEOUT/.test(out) && Number.isFinite(released);
  return { ok, out, released, why: ok ? "" : `the shell drag did not complete: ${out}` };
}

/** Put `file` on the Windows clipboard (as a copied file), keeping what was there in this helper's memory; `restore()`
 *  puts it back. Nothing of the clipboard is written anywhere. */
function clipboardWith(file, { image = false } = {}) {
  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-STA",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      CLIPBOARD_HELPER,
      "-File",
      file,
      ...(image ? ["-Image"] : []),
    ],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (b) => (out += b));
  const ready = new Promise((resolve) => {
    const look = setInterval(() => {
      if (/^(READY|FAILED)/m.test(out) || child.exitCode !== null) {
        clearInterval(look);
        resolve(/^READY/m.test(out) ? { ok: true, out } : { ok: false, out });
      }
    }, 50);
  });
  return {
    ready,
    restore: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve(out);
        child.on("close", () => resolve(out));
        child.stdin.end("restore\n");
        setTimeout(() => {
          if (child.exitCode === null)
            spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"]);
        }, 10_000);
      }),
  };
}

/** Ctrl+V into the focused element, as the keyboard sends it (Chromium's paste command reads the system clipboard). */
async function pasteKeys(d) {
  const base = {
    modifiers: 2,
    key: "v",
    code: "KeyV",
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
  };
  await d.cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base, commands: ["paste"] });
  await d.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

// ---------------------------------------------------------------------------------------------------------------
// Judging what was sent.

const state = {
  label: stamp.slice(11, 19).replace(/-/g, ""),
  created: [],
  prompts: [],
  bigFiles: [],
  clipboard: null,
};

/** A copy of `fixture` at `file` (folders made), and its path. */
function place(fixture, file) {
  mkdirSync(path.dirname(file), { recursive: true });
  copyFileSync(fixture, file);
  return file;
}

/** Keep a round's request in the run folder, and its message for the prompt rows. */
function keepRound(t, round, body, label) {
  const n = t.result.rounds.length + 1;
  const file = path.join(roundsDir, `${t.result.name}-${n}.json`);
  writeFileSync(file, JSON.stringify(body, null, 2));
  t.result.rounds.push({
    label,
    index: round.index,
    file: path.relative(runDir, file),
    userText: body?.round_input?.user_text ?? null,
  });
  const text = body?.round_input?.user_text;
  if (typeof text === "string" && text.trim())
    state.prompts.push({
      scenario: t.result.name,
      label,
      round: round.index,
      user_text: text,
      model: body.model ?? "",
      surface: body.surface ?? "",
      project_id: body.project_id ?? "",
      transcript_id: body.transcript_id ?? "",
      client_os: body.client_os ?? "",
      client_arch: body.client_arch ?? "",
      app_version: body.app_version ?? "",
      sources: t.sources.slice(),
    });
}

/** The rounds since `from` that a person's message started (no "background work finished" rounds), with their bodies. */
function roundsSince(standIn, from) {
  return standIn.rounds
    .map((r, i) => ({ round: r, body: standIn.bodies[i]?.body ?? null }))
    .slice(from)
    .filter((x) => !x.round.wake);
}

/** Script `reply`, send `typed` (or do `act`), and wait for the round it starts and the answer on screen. */
async function turn(t, typed, reply, { act, answer } = {}) {
  const from = t.standIn.rounds.length;
  t.standIn.script(reply);
  if (act) await act();
  else await send(t.d, typed);
  const got = await until(() => roundsSince(t.standIn, from)[0], 60_000);
  if (answer)
    await t.d
      .waitFor(L(`L.paneText().includes(${JSON.stringify(answer)})`), 30_000)
      .catch(() => null);
  await waitIdle(t.d);
  return got;
}

/** Judge one message as sent: each medium named by its ref and its name, each document by its doc_ ref, no trace of any
 *  attached file in the message, in the chat history it carries, or anywhere else in the request. */
function judgeSent(t, label, sent, { media = [], docs = [] } = {}) {
  if (!sent) return t.check(`${label}: the message reached the model`, false, "no round");
  const body = sent.body;
  keepRound(t, sent.round, body, label);
  const text = String(body?.round_input?.user_text ?? "");
  const sources = t.sources;
  for (const f of media) {
    const line = noteLine(text, f.name);
    t.check(
      `${label}: the note gives ${f.name} by its library ref (${f.ref ?? "no library row"})`,
      !!f.ref && refOfLine(line) === f.ref,
      line ?? `no line names (${f.name})`,
    );
  }
  for (const f of docs) {
    const tag = documentTag(text, f.name);
    t.check(
      `${label}: ${f.name} is given by its doc_ ref and its name`,
      !!tag && /^doc_[0-9a-f]+$/.test(tag.ref),
      tag?.tag ?? "no document tag names it",
    );
  }
  t.check(
    `${label}: the message to the model names no folder of the files, not the account, no disk path`,
    tracesIn(text, { sources, account: ACCOUNT, strict: true }).length === 0,
    said(tracesIn(text, { sources, account: ACCOUNT, strict: true })),
  );
  const history = (body?.transcript?.requests ?? []).map((r) => r?.message ?? {});
  const inHistory = tracesAnywhere(history, sources, true);
  t.check(
    `${label}: the chat history it carries (${history.length} message(s)) names no folder, no account, no disk path`,
    inHistory.length === 0,
    said(inHistory),
  );
  const anywhere = tracesAnywhere(body, sources);
  t.check(
    `${label}: nothing anywhere in the request names a folder of the files or the account`,
    anywhere.length === 0,
    said(anywhere),
  );
  return text;
}

/** Judge the saved chat: the message's attachments are refs and names, and the file names no folder of the files. */
async function judgeSaved(t, project, typed, { media = [], docs = [] } = {}) {
  const saved = await until(
    () => {
      const m = savedMessage(project.id, typed);
      return m && (m.response ?? []).length ? m : null;
    },
    15_000,
    200,
  );
  if (!saved)
    return t.check(`the saved chat holds "${typed.slice(0, 30)}…" with its answer`, false);
  const atts = saved.message?.attachments ?? [];
  for (const f of media) {
    const a = atts.find((x) => x.caption === f.name);
    t.check(`the saved chat keeps ${f.name} as its ref`, !!a && a.path === f.ref, brief(a ?? atts));
  }
  for (const f of docs) {
    const a = atts.find((x) => x.caption === f.name);
    t.check(
      `the saved chat keeps ${f.name} as its doc_ ref`,
      !!a && /^doc_[0-9a-f]+$/.test(a.path),
      brief(a ?? atts),
    );
  }
  const whole = tracesAnywhere(savedSession(project.id), t.sources);
  t.check(
    "the saved chat file names no folder of the files and not the account",
    whole.length === 0,
    said(whole),
  );
  copyFileSync(sessionFile(project.id), path.join(runDir, `saved-${t.result.name}.json`));
}

// ---------------------------------------------------------------------------------------------------------------
// The scenarios. Each runs in a project of its own (or the start screen's), with the files it attaches in `t.sources`.

const scenarios = [
  {
    name: "start-screen",
    bundle: true,
    what: 'The start screen: a prompt, "Add footage…" (the native dialog), Start. The first message goes out with the footage, named by its ref',
    async run(t) {
      const file = place(CLIP, path.join(FOLDER.private, "start footage.mp4"));
      t.sources.push(file);
      const name = lastPart(file);
      await t.d.waitFor(`!!document.querySelector(${JSON.stringify(UI.pickerPrompt)})`, 60_000);
      const typedName = `sweep_qa-attach ${state.label} start`;
      const typed = `${typedName}. Make a short reel from my clip.`;
      await t.d.click(UI.pickerPrompt);
      await t.d.type(typed);
      await pickInDialog(t, UI.footageDialog, file, () =>
        t.d.clickText("Add footage…", { sel: "button" }),
      );
      const listed = await t.d
        .waitFor(L(`L.footage().find((f) => f.includes(${JSON.stringify(name)})) ?? null`), 15_000)
        .catch(() => null);
      t.check(`"Add footage…" lists ${name}`, !!listed, brief(await t.d.eval(L("L.footage()"))));
      const answer = "Here is the plan for your reel.";
      const from = t.standIn.rounds.length;
      t.standIn.script(say(answer));
      const pressed = performance.now();
      await t.d.clickText("Start", { sel: "button" });
      const id = await t.d.waitFor(
        "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
        120_000,
      );
      state.created.push(id);
      if (!OURS.test(id)) throw new Error(`the new project's id ${id} is not this lane's`);
      const project = { id, name: typedName };
      t.note(`project ${id}`);
      const sent = await until(() => roundsSince(t.standIn, from)[0], 90_000);
      if (sent)
        t.time(
          wait("the start screen, Start to the first message sent with its footage"),
          sent.round.at - pressed,
          BUDGET.firstMessageMs,
        );
      await t.d
        .waitFor(L(`L.paneText().includes(${JSON.stringify(answer)})`), 30_000)
        .catch(() => null);
      await waitIdle(t.d);
      const row = rowNamed(id, name);
      t.check(`the footage is in the library (${row?.id ?? "no row"})`, !!row);
      const text = judgeSent(t, "the first message", sent, { media: [{ name, ref: row?.id }] });
      t.check(
        "the first message is the prompt typed on the start screen",
        text.startsWith(typed),
        brief(text, 120),
      );
      await judgeSaved(t, project, typed, { media: [{ name, ref: row?.id }] });
    },
  },
  {
    name: "paperclip",
    what: "The paperclip, twice (a linked clip, a linked picture), then a message: both named by their refs",
    async run(t) {
      const project = await t.project("clip");
      const clip = place(CLIP, path.join(FOLDER.private, "beach day.mp4"));
      const pic = place(STILL, path.join(FOLDER.pictures, "logo still.png"));
      t.sources.push(clip, pic);
      await paperclip(t, clip);
      await paperclip(t, pic);
      const typed = "Put both of these at the start of my video.";
      const answer = "I'll put them at the start.";
      const sent = await turn(t, typed, say(answer), { answer });
      const media = [clip, pic].map((f) => ({
        name: lastPart(f),
        ref: rowNamed(project.id, lastPart(f))?.id,
      }));
      judgeSent(t, "the message", sent, { media });
      await judgeSaved(t, project, typed, { media });
    },
  },
  {
    name: "os-drop",
    what: "A clip dragged from the shell onto the chat box: its chip, then a message naming it by its ref",
    async run(t) {
      const project = await t.project("drop");
      const clip = place(CLIP, path.join(FOLDER.desktop, "drop clip.mp4"));
      t.sources.push(clip);
      const drop = await dropOnChat(t, [clip]);
      t.note(`drag helper: ${drop.out ?? drop.why}`);
      if (!drop.ok) return t.notRun(drop.why);
      const name = lastPart(clip);
      const chip = await chipLanded(t.d, name);
      t.check(
        `a chip named ${name} in the message box`,
        !!chip,
        chip ?? brief(await t.d.eval(L("L.chips()"))),
      );
      if (chip)
        t.time(
          wait("a clip dropped from the shell to its chip"),
          Date.now() - drop.released,
          BUDGET.chipMs,
        );
      const typed = "What is in this clip?";
      const answer = "It is a short test clip.";
      const sent = await turn(t, typed, say(answer), { answer });
      const media = [{ name, ref: rowNamed(project.id, name)?.id }];
      judgeSent(t, "the message", sent, { media });
      await judgeSaved(t, project, typed, { media });
    },
  },
  {
    name: "paste",
    what: "A picture copied as a file and pasted into the chat box (Ctrl+V): its chip, then a message naming it by its ref",
    async run(t) {
      const project = await t.project("paste");
      const pic = place(STILL, path.join(FOLDER.pictures, "pasted still.png"));
      t.sources.push(pic);
      const before = new Set(libraryRows(project.id).map((r) => r.id));
      /** Ctrl+V with `what` on the clipboard: the new library row it made, or null. */
      const pasteOnce = async (image) => {
        await t.d.click(UI.composer);
        const clip = clipboardWith(pic, { image });
        state.clipboard = clip;
        const held = await clip.ready;
        if (!held.ok) {
          state.clipboard = null;
          t.note(
            `clipboard helper (${image ? "picture" : "file"}): ${brief(await clip.restore())}`,
          );
          return { row: null, pressed: 0, held: false };
        }
        const pressed = performance.now();
        await pasteKeys(t.d);
        const row = await until(
          () => libraryRows(project.id).find((r) => !before.has(r.id)) ?? null,
          15_000,
          150,
        );
        t.note(
          `clipboard helper (${image ? "picture" : "file"}): ${brief((await clip.restore()).replace(/\s+/g, " "), 300)}`,
        );
        state.clipboard = null;
        return { row, pressed, held: true };
      };
      let pasted = await pasteOnce(false);
      if (!pasted.row) {
        t.note(
          "Ctrl+V of a file copied as Explorer copies it attached nothing in 15 s: trying the picture itself (a screenshot's paste)",
        );
        pasted = await pasteOnce(true);
      }
      const landed = pasted.row;
      if (!landed)
        return t.notRun(
          "Ctrl+V attached nothing, neither a copied file nor a copied picture (no new library row)",
        );
      const name = landed.filename ?? lastPart(landed.path ?? "");
      const chip = await chipLanded(t.d, name, 20_000);
      t.check(
        `a chip named ${name} in the message box`,
        !!chip,
        chip ?? brief(await t.d.eval(L("L.chips()"))),
      );
      if (chip)
        t.time(
          wait("a file pasted to its chip"),
          performance.now() - pasted.pressed,
          BUDGET.chipMs,
        );
      t.note(`the pasted file's library row: ${landed.id}, ${name}, path ${landed.path}`);
      const typed = "Use this picture as the thumbnail.";
      const answer = "I'll use it as the thumbnail.";
      const sent = await turn(t, typed, say(answer), { answer });
      const media = [{ name, ref: landed.id }];
      judgeSent(t, "the message", sent, { media });
      await judgeSaved(t, project, typed, { media });
    },
  },
  {
    name: "documents",
    what: "A PDF and a Word document by the paperclip: each read by its doc_ ref and its name, its words inlined",
    async run(t) {
      const project = await t.project("docs");
      const pdf = place(PDF, path.join(FOLDER.documents, "brief-3p.pdf"));
      const docx = place(DOCX, path.join(FOLDER.documents, "style-guide.docx"));
      t.sources.push(pdf, docx);
      await paperclip(t, pdf);
      await paperclip(t, docx);
      const typed = "What do the brief and the style guide say?";
      const answer = "I read both documents.";
      const sent = await turn(t, typed, say(answer), { answer });
      const docs = [pdf, docx].map((f) => ({ name: lastPart(f) }));
      const text = judgeSent(t, "the message", sent, { docs });
      // Every page of the PDF and every section of the Word document is in the message; the Word document's tracked
      // deletion is not (manifest.json: "should NOT be shown as current text"). Its footnote is the reader's business.
      const want = [
        ...needlesOf("brief-3p.pdf"),
        ...needlesOf("style-guide.docx").filter((n) => /^NEEDLE-DOCX-S\d/.test(n)),
      ];
      const carried = want.filter((n) => text.includes(n));
      t.check(
        `the documents' words are in the message (${carried.length} of ${want.length} pages and sections)`,
        want.length > 0 && carried.length === want.length,
        want.filter((n) => !carried.includes(n)).join(", ") || "all",
      );
      t.check("…and not the Word document's deleted text", !text.includes("NEEDLE-DOCX-DELETED"));
      await judgeSaved(t, project, typed, { docs });
    },
  },
  {
    name: "retry-resend",
    what: 'The round fails and "Try again" sends it again; thumbs down sends a problem report; Restore Checkpoint puts the message back and it is sent again',
    async run(t) {
      const project = await t.project("retry");
      const clip = place(CLIP, path.join(FOLDER.private, "retry clip.mp4"));
      t.sources.push(clip);
      await paperclip(t, clip);
      const name = lastPart(clip);
      const media = () => [{ name, ref: rowNamed(project.id, name)?.id }];
      const typed = "Trim this clip to three seconds.";
      const failed = await turn(
        t,
        typed,
        stream("fails", {
          result: errorResult("The AI service had a problem and did not answer."),
        }),
      );
      judgeSent(t, "the first try (it fails)", failed, { media: media() });
      const again = await t.d
        .waitFor(L(`L.at(L.lastButtonWith(${JSON.stringify(UI.tryAgain)}))`), 15_000)
        .catch(() => null);
      t.check('"Try again" is offered', !!again);
      if (again) {
        const answer = "Trimmed to three seconds.";
        const pressedAt = performance.now();
        const retried = await turn(t, "", say(answer), {
          act: () => t.d.clickAtPoint(again.x, again.y),
          answer,
        });
        if (retried) t.time(wait('"Try again" to the round sent'), retried.round.at - pressedAt);
        judgeSent(t, '"Try again"', retried, { media: media() });
      }
      // Thumbs down: the problem report carries the chat.
      const reportsBefore = t.standIn.feedback.length;
      const thumb = await t.d.eval(L("L.at(L.lastBadResponse())"));
      if (thumb) {
        await t.d.clickAtPoint(thumb.x, thumb.y);
        const got = await until(() => t.standIn.feedback[reportsBefore], 15_000);
        if (got) {
          const file = path.join(runDir, `feedback-${t.result.name}.json`);
          writeFileSync(file, JSON.stringify(got.body, null, 2));
          const inChat = tracesAnywhere(got.body?.bundle?.transcript ?? null, t.sources, true);
          t.check(
            "the problem report's chat names no folder, no account, no disk path",
            inChat.length === 0,
            said(inChat),
          );
          const whole = tracesAnywhere(got.body, t.sources);
          t.check(
            "nothing in the problem report names a folder of the file or the account",
            whole.length === 0,
            said(whole),
          );
          const strict = tracesAnywhere(got.body, t.sources, true).filter(
            (x) => x.what === "a disk path",
          );
          if (strict.length) t.note(`a disk path elsewhere in the report: ${said(strict)}`);
        } else
          t.check("thumbs down sent a problem report", false, "none reached the stand-in in 15 s");
      } else t.note("no thumbs-down button on screen: the problem report was not sent");
      // Restore Checkpoint: the message and its attachment back in the box, sent again.
      const restore = await t.d.eval(L(`L.at(L.lastButtonWith(${JSON.stringify(UI.restore)}))`));
      if (!restore) return t.check("Restore Checkpoint is offered on the message", false);
      await t.d.clickAtPoint(restore.x, restore.y);
      const back = await t.d
        .waitFor(
          L(
            `L.composerValue() === ${JSON.stringify(typed)} && L.chip(${JSON.stringify(name)}) ? L.chip(${JSON.stringify(name)}) : null`,
          ),
          15_000,
        )
        .catch(() => null);
      t.check(
        `Restore Checkpoint puts the message and the chip ${name} back in the box`,
        !!back,
        brief({
          value: await t.d.eval(L("L.composerValue()")),
          chips: await t.d.eval(L("L.chips()")),
        }),
      );
      if (!back) return;
      const answer = "Trimmed it again.";
      const resent = await turn(t, "", say(answer), { act: () => enterInComposer(t.d), answer });
      judgeSent(t, "the message sent again after Restore Checkpoint", resent, { media: media() });
      await judgeSaved(t, project, typed, { media: media() });
    },
  },
  {
    name: "old-chat",
    what: "A chat saved the way v0.31.0 saved it (the attachment's disk path in the file) is opened and carried on: no later round, and not the file once saved again, names its folders",
    async run(t) {
      const project = await t.project("old");
      const clip = place(CLIP, path.join(FOLDER.private, "old chat clip.mp4"));
      t.sources.push(clip);
      const name = lastPart(clip);
      await paperclip(t, clip);
      const typed = "Make a short reel from this clip.";
      const first = "I'll cut a short reel from it.";
      const sent = await turn(t, typed, say(first), { answer: first });
      if (!sent) return t.check("the first message reached the model", false);
      const row = rowNamed(project.id, name);
      const saved = await until(
        () => {
          const m = savedMessage(project.id, typed);
          return m && (m.response ?? []).length ? m : null;
        },
        15_000,
        200,
      );
      if (!row || !saved)
        return t.check(
          "the first turn was saved with the file in the library",
          false,
          brief({ row, saved: !!saved }),
        );
      await closeProject(t.d);
      // The file as v0.31.0 wrote it (347cfb81: transcriptFile.ts sessionJson, chatTranscript.ts buildRequests): the same
      // turns, with the attachment named as that version named it, by its library path, which for a linked file is its
      // full path on disk (chatMedia.ts attachmentsFromUploads: `path: u.rel`; upload.ts: `rel: entry.path`); and none of
      // the fields later versions added (estimate, marks, from_app).
      const session = savedSession(project.id);
      const old = {
        version: 1,
        id: session.id,
        requests: session.requests.map((r) => {
          const { from_app: _fromApp, ...message } = r.message ?? {};
          return {
            ...r,
            message: {
              ...message,
              attachments: (message.attachments ?? []).map((a) =>
                a.caption === name ? { path: row.path, kind: a.kind, caption: a.caption } : a,
              ),
            },
          };
        }),
        provider_snapshot: session.provider_snapshot ?? null,
        session: session.session ?? null,
        ...(session.restore ? { restore: session.restore } : {}),
      };
      writeFileSync(sessionFile(project.id), JSON.stringify(old, null, 2));
      copyFileSync(
        sessionFile(project.id),
        path.join(runDir, `saved-${t.result.name}-as-v0.31.0.json`),
      );
      t.check(
        "the chat file now names the file by its disk path, as v0.31.0 saved it",
        readFileSync(sessionFile(project.id), "utf8").includes(
          JSON.stringify(row.path).slice(1, -1),
        ),
        row.path,
      );
      const opened = performance.now();
      await openProjectByName(t.d, project);
      const shown = await t.d
        .waitFor(L(`L.paneText().includes(${JSON.stringify(first)})`), 30_000)
        .catch(() => null);
      t.check("the reopened chat shows its earlier turn", !!shown);
      if (shown)
        t.time(wait("an old chat reopened to its turns on screen"), performance.now() - opened);
      const next = "Now make it vertical.";
      const answer = "Made it vertical.";
      const carried = await turn(t, next, say(answer), { answer });
      judgeSent(t, "the next message of the reopened chat", carried);
      const hist = (carried?.body?.transcript?.requests ?? []).find((r) =>
        String(r?.message?.text ?? "").startsWith(typed),
      );
      t.check(
        `the history still names the earlier attachment, by its name (${name})`,
        !!hist && String(hist.message?.text ?? "").includes(`(${name})`),
        brief(hist?.message ?? "no earlier message in the history", 400),
      );
      const resaved = await until(
        () => {
          const m = savedMessage(project.id, next);
          return m && (m.response ?? []).length ? m : null;
        },
        15_000,
        200,
      );
      t.check("the chat was saved again with the new turn", !!resaved);
      const whole = tracesAnywhere(savedSession(project.id), t.sources);
      t.check(
        "saved again, the chat file names no folder of the file and not the account",
        whole.length === 0,
        said(whole),
      );
      copyFileSync(sessionFile(project.id), path.join(runDir, `saved-${t.result.name}-again.json`));
    },
  },
  {
    name: "still-importing",
    what: "A long file dropped on the chat (Send waits until it is in the library), and a long File > Import Media while a message is sent (the import note names it by its name)",
    async run(t) {
      const project = await t.project("importing");
      const long1 = path.join(FOLDER.videos, "long take.avi");
      const long2 = path.join(FOLDER.videos, "second long take.avi");
      for (const [file, pattern] of [
        [long1, "testsrc"],
        [long2, "testsrc2"],
      ]) {
        mkdirSync(path.dirname(file), { recursive: true });
        state.bigFiles.push(file);
        const r = spawnSync(
          FFMPEG,
          [
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            `${pattern}=size=960x540:rate=30`,
            "-t",
            "40",
            "-c:v",
            "rawvideo",
            "-pix_fmt",
            "yuv420p",
            file,
          ],
          { encoding: "utf8" },
        );
        if (r.status !== 0 || !existsSync(file))
          return t.notRun(`could not make ${lastPart(file)}: ${brief(r.stderr)}`);
      }
      t.sources.push(long1, long2);
      t.note(
        `long files: ${Math.round(statSync(long1).size / 1048576)} MB and ${Math.round(statSync(long2).size / 1048576)} MB`,
      );
      // (a) Dropped on the chat: Send waits for it.
      const drop = await dropOnChat(t, [long1]);
      t.note(`drag helper: ${drop.out ?? drop.why}`);
      if (!drop.ok) t.notRun(drop.why);
      else {
        const name1 = lastPart(long1);
        const busy = await t.d.waitFor(L("L.uploading()"), 10_000, 50).catch(() => null);
        t.check("while the dropped file comes in, the paperclip shows it is busy", !!busy);
        const from = t.standIn.rounds.length;
        const typed = "Use the long take for the intro.";
        await typeInComposer(t.d, typed);
        const stillComing = await t.d.eval(L("L.uploading()"));
        await t.d.key("Enter");
        await sleep(1500);
        t.check(
          "Enter while the file is still coming in sends nothing (Send waits)",
          !stillComing || t.standIn.rounds.length === from,
          stillComing
            ? `${t.standIn.rounds.length - from} round(s)`
            : "the file had already landed when Enter was pressed: not shown",
        );
        if (stillComing)
          t.check(
            "…and the message stays in the box",
            (await t.d.eval(L("L.composerValue()"))) === typed,
          );
        const chip = await chipLanded(t.d, name1, 180_000);
        t.check(
          `once it is in, a chip named ${name1}`,
          !!chip,
          chip ?? brief(await t.d.eval(L("L.chips()"))),
        );
        if (chip)
          t.time(wait("a long file dropped on the chat to its chip"), Date.now() - drop.released);
        const answer = "I'll use it for the intro.";
        const sent = await turn(t, "", say(answer), { act: () => enterInComposer(t.d), answer });
        const media = [{ name: name1, ref: rowNamed(project.id, name1)?.id }];
        judgeSent(t, "the message once the file is in", sent, { media });
      }
      // (b) File > Import Media of a long file, and a message while it comes in: the import note. The message is typed
      // first and Enter pressed the moment the import shows on screen (an 0.9 GB file comes in within seconds here).
      const name2 = lastPart(long2);
      const typed2 = "What can you do with my footage so far?";
      await typeInComposer(t.d, typed2);
      const answer = "Your second long take is still coming in.";
      t.standIn.script(say(answer));
      const from = t.standIn.rounds.length;
      const dialog = nativeDialogAsync(t.app.pid, [
        "-Kind",
        "save",
        "-Title",
        UI.importDialog,
        "-Path",
        long2,
        "-TimeoutMs",
        "60000",
      ]);
      await openMenu(t.d, "File", "Import Media…");
      const importing = await t.d
        .waitFor(
          L(`(L.importing() ?? '').includes(${JSON.stringify(name2)}) ? L.importing() : null`),
          60_000,
          20,
        )
        .catch(() => null);
      if (importing) await enterInComposer(t.d);
      const answered = await dialog;
      if (!answered.ok)
        return t.check(
          "File > Import Media's dialog was answered",
          false,
          answered.reason ?? brief(answered),
        );
      if (!importing)
        return t.notRun(
          `the import of ${name2} was not seen coming in (it may have landed at once)`,
        );
      const sent = await until(() => roundsSince(t.standIn, from)[0], 60_000);
      await t.d
        .waitFor(L(`L.paneText().includes(${JSON.stringify(answer)})`), 30_000)
        .catch(() => null);
      await waitIdle(t.d);
      const text = judgeSent(t, "a message sent while a file is imported", sent);
      const note = text.split("\n\n").find((b) => b.startsWith("[Imports in progress")) ?? "";
      if (
        !note &&
        rowNamed(project.id, name2) &&
        !sent?.body?.round_input?.user_text?.includes(name2)
      )
        return t.notRun(
          `${name2} was in the library before the message was put together: no import note to judge`,
        );
      t.check(
        `the import note says ${name2} is still coming in, by its name`,
        note.includes(name2),
        brief(note || text, 400),
      );
      const rows = await until(() => rowNamed(project.id, name2), 180_000, 500);
      t.note(`the imported file landed: ${rows ? rows.id : "not within 3 minutes"}`);
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------
// Running them.

function context(s, app, standIn) {
  const result = { name: s.name, what: s.what, checks: [], notes: [], timings: [], rounds: [] };
  const t = {
    app,
    d: app.d,
    standIn,
    result,
    sources: [],
    check(what, ok, detail = "") {
      result.checks.push({ what, ok: !!ok, ...(detail ? { detail: String(detail) } : {}) });
      console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? `  (${brief(detail, 220)})` : ""}`);
      return !!ok;
    },
    note(text) {
      result.notes.push(text);
      console.log(`  note ${brief(text, 240)}`);
    },
    time(name, ms, budgetMs) {
      record(name, ms);
      const entry = {
        scenario: name,
        ms: Math.round(ms),
        ...(budgetMs ? { budgetMs, within: ms <= budgetMs } : {}),
      };
      result.timings.push(entry);
      report.timings.push(entry);
    },
    notRun(why) {
      result.notRun = why;
      console.log(`  not run: ${why}`);
    },
    async project(key) {
      const p = await newProject(t.d, `${state.label} ${key}`);
      state.created.push(p.id);
      if (!OURS.test(p.id)) throw new Error(`the new project's id ${p.id} is not this lane's`);
      t.note(`project ${p.id}`);
      return p;
    },
  };
  return t;
}

async function runScenario(s, app, standIn) {
  const t = context(s, app, standIn);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    await t.d.key("Escape");
    await s.run(t);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
  }
  if (state.clipboard) {
    t.note(`clipboard put back after a failure: ${brief(await state.clipboard.restore())}`);
    state.clipboard = null;
  }
  const unused = standIn.drop();
  if (unused.replies || unused.wakeReplies)
    t.note(`scripted and never asked for: ${JSON.stringify(unused)}`);
  t.result.sources = t.sources.map((f) => ({
    name: lastPart(f),
    folders: telltaleFolders(f).length,
  }));
  if (t.result.error || t.result.checks.some((c) => !c.ok))
    await app.d?.screenshot(path.join(runDir, `${s.name}-end.png`)).catch(() => {});
  t.result.ms = Math.round(performance.now() - began);
  t.result.status =
    t.result.notRun && !t.result.checks.some((c) => !c.ok)
      ? "not run"
      : t.result.error || t.result.checks.some((c) => !c.ok)
        ? "fail"
        : "pass";
  report.scenarios.push(t.result);
  console.log(`  ${t.result.status.toUpperCase()} (${(t.result.ms / 1000).toFixed(1)} s)`);
}

/** What the server's prompt record of each message is made from: the round's `round_input.user_text` (the server keeps
 *  it whole, but for the text of attached documents), with the request fields it files the record under. Written for a
 *  reader with the server's own code to turn into its rows; this lane judges the text itself (judgeSent). */
function writePrompts() {
  const file = path.join(runDir, "prompts.json");
  writeFileSync(file, JSON.stringify(state.prompts, null, 2));
  return { file: path.relative(runDir, file), messages: state.prompts.length };
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");

  const shell = buildShell(path.join(runDir, "cargo.log"));
  if (buildOnly) {
    console.log(`built ${shell.exe} in ${shell.ms} ms (${shell.builtAt}) under ${IDENTIFIER}`);
    report.build = {
      exe: shell.exe,
      exeBuiltAt: shell.builtAt,
      shellBuildMs: shell.ms,
      buildOnly: true,
    };
    return;
  }
  report.othersAtStart = artdaddyProcesses();
  const status = git("status", "--short").split(/\r?\n/).filter(Boolean);
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: status.length === 0,
    status,
    appSourceChanged: status.some((line) => !/(e2e\/|reports\/)/.test(line.replaceAll("\\", "/"))),
    identifier: IDENTIFIER,
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
  };
  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const wanted = filter
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
  const chosen = scenarios.filter((s) => !wanted.length || wanted.some((f) => s.name.includes(f)));

  const standIn = await new AttachStandIn({ logFile: path.join(runDir, "stand-in.log") }).start(
    API_PORT,
  );
  const app = new App(runDir);
  /** Start the app on whatever page is served, name the build from the running process, and switch the AI on. */
  const launch = async (label, dev) => {
    // The first start after the page server came up can lose its page (its renderer swapped while the page server was
    // still compiling: "CDP connection closed"): that start is ended and the app started once more.
    let boot;
    // The connection a start makes can go to a page the web view then replaces while the page server is still compiling
    // (it hangs on "CDP connection closed" while the window shows the app): after a short wait the lane connects again
    // to the window's page as it is now (App.connect proves it is this copy's own), and waits for the menu bar there.
    try {
      boot = await app.launch(label, { menuMs: 45_000 });
    } catch (e) {
      const why = String(e?.message ?? e).slice(0, 200);
      if (!app.running()) throw e;
      const d = await app.connect(60_000);
      await d.waitFor(
        `[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === 'File')`,
        dev ? 360_000 : 120_000,
      );
      app.d = d;
      boot = { ms: Math.round(performance.now() - app.startedAt) };
      // Kept as App keeps a start, so the next start takes the next debugging port.
      app.launches.push({
        label,
        pid: app.pid,
        cdpPort: app.cdpPort,
        ms: boot.ms,
        lingeredMs: 0,
        at: new Date().toISOString(),
        reconnected: true,
      });
      (report.build.launchReconnects ??= []).push({ label, firstWait: why, menuAfterMs: boot.ms });
      console.log(
        `  the start "${label}" reached its menu bar on a new connection (${why.slice(0, 80)})`,
      );
    }
    record(
      `attachments lane: launch to the menu bar (${dev ? "dev page" : "production page"}) [real app]`,
      boot.ms,
    );
    const facts = {
      label,
      page: dev
        ? "vite dev server (this worktree's source)"
        : "vite build --mode e2e (production React)",
      version: await app.d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')"),
      identifierReported: await app.d.eval(
        "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
      ),
      commandLine: processCommandLine(app.pid),
      pid: app.pid,
      scripts: await app.d.eval(
        "[...document.scripts].map((s) => s.getAttribute('src') ?? '(inline)')",
      ),
      // React's development build keeps who rendered each fiber (_debugOwner); its production build has no such field,
      // and only the development build runs StrictMode's double effects.
      react: await app.d
        .eval(`(() => { const el = document.querySelector('#root *'); const k = el && Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
          return !k ? 'not found' : ('_debugOwner' in el[k] ? 'development' : 'production'); })()`),
    };
    if (facts.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${facts.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    if (!dev && facts.react !== "production")
      throw new Error(`the built page runs React's ${facts.react} build`);
    facts.ai = await aiOn(app.d, dev);
    (report.build.launches ??= []).push(facts);
    console.log(`launched (${facts.page}) v${facts.version} pid ${app.pid}; AI ${facts.ai}`);
    return facts;
  };
  let page = null;
  try {
    // 1. The start screen, on a page built for production.
    const bundled = chosen.filter((s) => s.bundle);
    if (bundled.length && noBundle)
      for (const s of bundled)
        report.scenarios.push({ name: s.name, status: "not run", notRun: "--no-bundle" });
    if (bundled.length && !noBundle) {
      const out = path.join(runDir, "bundle");
      const b = buildBundle(out, standIn.url, path.join(runDir, "bundle.log"));
      report.build.bundleMs = b.ms;
      page = await serveBundle(out);
      await launch("production page", false);
      for (const s of bundled) await runScenario(s, app, standIn);
      await app.stop();
      await page.close();
      page = null;
    }
    // 2. Everything else, on the dev page.
    const rest = chosen.filter((s) => !s.bundle);
    page = await startPage(standIn.url);
    // Have the page server compile the app's entry before the app asks for it (a cold start takes minutes).
    await fetch(`http://127.0.0.1:${PAGE_PORT}/`).catch(() => null);
    await fetch(`http://127.0.0.1:${PAGE_PORT}/src/main.tsx`).catch(() => null);
    await launch("dev page", true);
    report.build.pageApi = await app.d.eval(
      "import('/src/api/config.ts').then((m) => m.apiBase(), () => null)",
    );
    if (String(report.build.pageApi ?? "").replace(/\/+$/, "") !== standIn.url)
      throw new Error(
        `the page talks to ${report.build.pageApi}, not this run's stand-in: nothing run`,
      );
    const leftovers = (
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => { await useProjects.getState().refresh();
             return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id)); }, () => [])`,
        )
        .catch(() => [])) ?? []
    ).filter((id) => !state.created.includes(id));
    if (leftovers.length) report.leftoversRemoved = await removeProjects(app.d, leftovers);
    for (const s of rest) await runScenario(s, app, standIn);
  } finally {
    try {
      if (state.created.length && app.running()) {
        await app.d.key("Escape");
        if (await app.d.eval("location.pathname.startsWith('/p/')"))
          await closeProject(app.d).catch(() => {});
        report.projectsRemoved = await removeProjects(app.d, state.created);
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    report.launchesOfApp = app.launches;
    await page?.close();
    await standIn.close();
    for (const f of state.bigFiles) rmSync(f, { force: true });
    report.standIn = {
      requests: standIn.log,
      paidRefused: standIn.paid.length,
      requestsWithAToken: standIn.withToken,
      rounds: standIn.rounds.map((r) => ({
        index: r.index,
        wake: !!r.wake,
        bytes: r.bytes,
        end: r.end ?? null,
        unscripted: !!r.unscripted,
      })),
      feedback: standIn.feedback.length,
      unscripted: standIn.unscripted,
    };
    report.signInRoutes = standIn.log.filter((l) => / \/auth\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectsLeft = state.created.filter((id) => existsSync(projectDir(id)));
  }
  // The text each message's prompt record is made from, for a reader with the server's code.
  if (state.prompts.length) report.prompts = writePrompts();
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
const anyFail = failed || report.scenarios.some((s) => s.status === "fail");
report.verdict = anyFail ? "FAIL" : "PASS";
writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
if (process.env.QA_RUN_DIR && existsSync(process.env.QA_RUN_DIR))
  cpSync(runDir, path.join(process.env.QA_RUN_DIR, "agent-and-models", path.basename(runDir)), {
    recursive: true,
  });
console.log(
  `\n${report.scenarios.map((s) => `${s.status.toUpperCase().padEnd(8)} ${s.name}`).join("\n")}`,
);
console.log(`verdict ${report.verdict}; report ${path.join(runDir, "report.json")}`);
process.exit(anyFail ? 1 : 0);

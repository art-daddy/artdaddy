// The chat's context window in the REAL app (QA of art-daddy/backlog#229: read_file, attaching a document, compaction):
// the rows of the browser lane's scenario table (e2e/ui/context-window/README.md) that only the real app can judge.
//
//   typed-path            F1, F14, F24  a typed Windows path outside the project (spaces, an en dash, accents, Japanese,
//                                       Devanagari), read with read_file in place, without a question, in Ask mode
//   huge-file             F13           a 101 MiB text file: refused at once, the app's memory stays put, typing works
//   drop-on-chat          F21, F22      a PDF dragged from the shell onto the chat box: a chip, its words inlined in the
//                                       message, nothing imported
//   quit-mid-compaction   C14           File > Exit while a compaction is being written, start again, open the project:
//                                       the chat as it was, no half compaction, no second one; Compact now works once
//   mcp-read-file         F25           an outside agent calls read_file over MCP: page 2 only, no question in the app
//
// The in-app agent runs on pre-written replies (replies.mjs) from an in-process stand-in service (standIn.mjs) that also
// answers POST /inference/compact as each scenario scripts it. Each scenario judges what a person gets: the screen, the
// saved chat (the test builds' data folder, webdriver.mjs projectsRoot(): %APPDATA%\ArtDaddy-test\projects\<id>\
// internals\transcript.json, and library.json beside it) and what the stand-in saw (each model round, each compaction).
//
//   python <wiki>/scripts/dispatch.py slot heavy --item ctxw-qa -- node --experimental-websocket e2e/desktop/context-window/run.mjs --build-only
//   python <wiki>/scripts/dispatch.py slot real-app --item ctxw-qa -- node --experimental-websocket e2e/desktop/context-window/run.mjs [filter]
//
// The first builds the shell under this lane's own identity; the second runs the app inside the real-app slot (it builds
// again, in seconds when the first ran just before). `filter` picks scenarios by name, comma-separated.
//
// What a run needs and does (the qa skill's rules, as e2e/desktop/generation/busy.desktop.mjs keeps them):
//   - Its own identity (`com.artdaddy.qa.ctxw`, link scheme `artdaddy-qa-ctxw`, window "ArtDaddy QA (test): context
//     window") through TAURI_CONFIG, its own web view storage in the run folder, the page from a Vite server with hot
//     reload off, the e2e sign-in bypass, no Sentry, no model key in the app's environment (e2e/desktop/mcp/app.mjs).
//   - The API is this lane's in-process stand-in: every /auth/ route is answered 503, unread, and any request carrying a
//     token is refused unread, so the owner's saved sign-in is never cleared, rotated or overwritten; every paid route is
//     refused; nothing reaches a model, a vendor or a payment provider; only method, path and status are logged.
//   - With the stand-in refusing sign-in, the app stays "offline": its chat box is off and it takes no drop or
//     attachment (art-daddy/backlog#142). The lane turns the AI on in the page's own auth store (`useAuth.setState(
//     {status: "unlocked"})`, the state a reachable server would give): a test hook in the dev page, the one thing not
//     done the way a person does it. Everything after it is: typing in the chat box, Enter, the ring, Compact now, the
//     dialog's Compact, a drag from the shell, File > Exit, File > Open Project.
//   - MCP: only when Windows says this run's app holds port 19787 (checked before the scenario that talks MCP); only
//     free, local tools (e2e/desktop/mcp/client.mjs refuses the paid ones). If another program holds the port at the
//     start, mcp-read-file is "not run" and nothing is sent.
//   - Throwaway data only: projects named `sweep_qa-ctxw …`, removed through the app at the end (and any an interrupted
//     earlier run left). The projects folder is the owner's; no other project is opened. Every file the lane reads or
//     drops is in the run folder; the 101 MiB one is deleted after its scenario.
//   - The drag moves the PC's mouse and holds its button for about two seconds (e2e/desktop/media-library/
//     osDropFiles.ps1, which judges the drop point by this run's process id): run it only inside the real-app slot.
//
// Every selector and visible word the lane looks for is in UI below, every expected wording of an answer in WORDS:
// they follow the approved mockups (mockups-final.html, 11 Dec 2026), and the integration build may word them slightly
// differently. Output: reports/qa/context-window/run-<stamp>/report.json (and app logs, the stand-in's request log,
// screenshots on a failure). Exit code 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { record } from "../../lib/timing.mjs";
import {
  FIXTURES,
  hugeText,
  manifest,
  unicodePath,
} from "../../ui/context-window/fixtures/generate.mjs";
import { openMenu, removeProjects } from "../export/journey.mjs";
import { mcpClient } from "../mcp/client.mjs";
import { projectsRoot } from "../webdriver.mjs";
import {
  compacted,
  compactHold,
  compactOk,
  pctOf,
  readArgs,
  readsFile,
  say,
  stepAt,
} from "./replies.mjs";
import { CtxStandIn } from "./standIn.mjs";

// This lane's own page and debugging ports, set before the MCP lane's app module reads them. (8396, next to the
// generation lane's 8394, is the SVG and readout lanes' API port: this one takes 8397.)
process.env.ARTDADDY_QA_MCP_PAGE_PORT = process.env.ARTDADDY_QA_CTXW_PAGE_PORT || "5396";
process.env.ARTDADDY_QA_MCP_CDP_PORT = process.env.ARTDADDY_QA_CTXW_CDP_PORT || "9396";
const {
  App,
  artdaddyProcesses,
  cleanEnv,
  exePath,
  PAGE_PORT,
  portHolder,
  processCommandLine,
  root,
  signInLinkTarget,
  sleep,
  startPage,
} = await import("../mcp/app.mjs");

const IDENTIFIER = "com.artdaddy.qa.ctxw";
const LINK_SCHEME = "artdaddy-qa-ctxw";
const WINDOW_TITLE = "ArtDaddy QA (test): context window";
const API_PORT = Number(process.env.ARTDADDY_QA_CTXW_API_PORT || 8397);
const MCP_PORT = 19787;
const OURS = /^sweep_qa_ctxw_/;

/** Every selector and visible word the lane finds the screen by: roles and words, never class names. The words are the
 *  approved mockup's; CHECK THEM FIRST on a new integration build (a wrong one fails a check as "not on screen"). */
const UI = {
  pane: 'section[aria-label="Assistant"]',
  composer: 'textarea[placeholder="Message the editor…"]',
  /** The chat's drop zone (src/lib/osDrop.ts routes an OS drop to the `data-artdaddy-drop` under the cursor). */
  chatDropZone: '[data-artdaddy-drop="chat"]',
  removeAttachment: 'button[aria-label="remove attachment"]',
  /** The Attach button's accessible name starts with this. */
  attachPrefix: "Attach",
  /** The permission mode under the box: its button reads one of these. */
  modeNames: ["Ask", "Auto"],
  /** The ring: a button whose accessible name starts with this ("Context window: 61K of 272K used (22%)"). */
  ringPrefix: "Context window",
  /** Its details: a dialog with this name, holding the two buttons below. */
  popoverName: "Context window",
  compactNow: "Compact now",
  newChat: "Start a new chat",
  /** The compaction dialog: its name, its one text box (the optional focus) and its two buttons. */
  compactDialogName: "Compact the conversation",
  compactConfirm: "Compact",
  compactCancel: "Cancel",
  /** The pane's status while a summary is written ("Compacting the conversation…"). */
  compacting: "Compacting the conversation",
  /** The dim line a compaction folds into ("▸ Conversation compacted · 231K → 47K · 2 credits"), a button. */
  folded: "Conversation compacted",
  tooLong: "Too long for this chat",
  compactAndRetry: "Compact and retry",
  /** The approval bar's button (a question the person must answer) starts with this. */
  allowPrefix: "Allow",
  stop: "⏹ Stop",
  projectName: 'input[placeholder="Project name…"]',
};

/** The words an answer must carry (the browser lane's patterns, e2e/ui/context-window/readFile.spec.ts). */
const WORDS = {
  /** read_file's refusal of a text file past its cap ("the file is 101.0 MB; the most read_file reads of a text file
   *  is 32.0 MB.", src/tools/read/limits.ts on the integration). */
  tooBig: /\d+(\.\d+)? MB/,
};

/** The limits a scenario is judged against. The refusal's is the browser lane's starting budget for the same wait
 *  (e2e/ui/context-window/README.md, "read_file: a 101 MB file refused"). */
const BUDGET = {
  hugeRefusalMs: Number(process.env.ARTDADDY_QA_CTXW_HUGE_BUDGET_MS || 1500),
  memoryJumpMb: 150,
  /** "Compact (by hand) to the folded line, stand-in answering at once" in the browser lane's table. */
  foldMs: 1500,
};

const argv = process.argv.slice(2);
const buildOnly = argv.includes("--build-only");
const filter = argv.find((a) => !a.startsWith("--")) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "context-window", `run-${stamp}`);
const filesDir = path.join(runDir, "files");
mkdirSync(runDir, { recursive: true });

const DROP_HELPER = path.join(root, "e2e", "desktop", "media-library", "osDropFiles.ps1");
const MEM_SAMPLER = path.join(root, "e2e", "desktop", "preview", "memSampler.ps1");

/** The 3-page brief (fixtures/documents/brief-3p.pdf) and the needle on each of its pages (manifest.json). */
const BRIEF = path.join(FIXTURES, "brief-3p.pdf");
const BRIEF_BYTES = statSync(BRIEF).size;
const briefFacts = manifest().files.find((f) => f.name === "brief-3p.pdf");
if (!briefFacts) throw new Error("brief-3p.pdf is not in the fixtures' manifest");
/** NEEDLE[1] is "NEEDLE-BRIEF-P1", on page 1; and so on. */
const NEEDLE = Object.fromEntries(briefFacts.needles.map((n) => [n.page, n.text]));
const NEEDLES = briefFacts.needles.map((n) => n.text);

/** The person's two messages in the compaction scenario (the browser lane's, compaction.spec.ts). */
const FIRST =
  "make a 45 sec vertical promo from the interview for reels, keep the bit about the smoky notes";
const SECOND = "use the warm b-roll between her lines, nothing from the parking lot";

const report = {
  lane: "e2e/desktop/context-window/run.mjs",
  started: new Date().toISOString(),
  filter,
  machine: {
    host: os.hostname(),
    cpus: os.cpus().length,
    totalMemoryGb: Math.round(os.totalmem() / 1e9),
  },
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
/** A wait's name in the shared timing file. */
const wait = (what) => `context-window: ${what} [real app]`;

// ---------------------------------------------------------------------------------------------------------------
// The shell, under this lane's own identity.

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

const linkKeyExists = () =>
  spawnSync("reg", ["query", `HKCU\\Software\\Classes\\${LINK_SCHEME}`], { encoding: "utf8" })
    .status === 0;
const removeLinkKey = () =>
  spawnSync("reg", ["delete", `HKCU\\Software\\Classes\\${LINK_SCHEME}`, "/f"], {
    encoding: "utf8",
  });

/** The `activeProjectId` of the project list, so a run can say whether it left it as it found it (never which). */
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

function powershell(command) {
  return (
    spawnSync("powershell", ["-NoProfile", "-Command", command], {
      encoding: "utf8",
    }).stdout?.trim() ?? ""
  );
}

/** The working set of one process, in MB (Get-Process), or null. */
function workingSetMb(pid) {
  const bytes = Number(
    powershell(`(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).WorkingSet64`),
  );
  return Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / 1048576) : null;
}

/** The preview lane's sampler (e2e/desktop/preview/memSampler.ps1): the app and every process under it (its web view's
 *  browser, renderers and GPU process), one JSON line per sample. `stop()` ends it and returns the samples. */
function startTreeSampler(pid, out, intervalMs = 250) {
  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      MEM_SAMPLER,
      "-RootPid",
      String(pid),
      "-Out",
      out,
      "-IntervalMs",
      String(intervalMs),
    ],
    { stdio: "ignore", windowsHide: true },
  );
  return {
    /** The samples written so far. */
    samples() {
      if (!existsSync(out)) return [];
      return readFileSync(out, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter((s) => s && Number.isFinite(s.t) && Number.isFinite(s.wsMB));
    },
    stop() {
      spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8" });
      return this.samples();
    },
  };
}

/** Delete a file the lane made; false (and why) when Windows refuses (the app may still hold it open). */
function removeFile(file) {
  try {
    rmSync(file, { force: true });
  } catch (e) {
    return String(e?.code ?? e?.message ?? e);
  }
  return existsSync(file) ? "still there" : "";
}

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
/** The saved chat's messages (`internals/transcript.json`), each with the parts of its answer in `response`. */
const savedRequests = (id) =>
  readJson(path.join(projectDir(id), "internals", "transcript.json"), {}).requests ?? [];
const savedCompactions = (id) =>
  savedRequests(id).flatMap((r) => (r.response ?? []).filter((p) => p?.kind === "compaction"));
const savedMessage = (id, words) =>
  savedRequests(id).find((r) => String(r.message?.text ?? "").includes(words)) ?? null;

/** Every file under `dir`, with its size (relative paths). */
function filesUnder(dir, rel = "") {
  let entries = [];
  try {
    entries = readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...filesUnder(dir, r));
    else if (e.isFile()) out.push({ rel: r, bytes: statSync(path.join(dir, r)).size });
  }
  return out;
}

/** What a project holds now, to tell afterwards whether a document was copied or imported into it. */
const projectSnapshot = (id) => ({
  files: filesUnder(projectDir(id)),
  rows: libraryRows(id).map((r) => r.id),
});

/** What reading or attaching the brief must never leave in a project: a new file of its size or kind, a new library
 *  row, a row that names it. */
function copiesOf(id, before, names) {
  const known = new Set(before.files.map((f) => f.rel));
  const copies = filesUnder(projectDir(id))
    .filter((f) => !known.has(f.rel))
    .filter(
      (f) =>
        f.bytes === BRIEF_BYTES || /\.pdf$/i.test(f.rel) || names.some((n) => f.rel.includes(n)),
    )
    .map((f) => f.rel);
  const rows = libraryRows(id);
  const newRows = rows.filter((r) => !before.rows.includes(r.id)).map((r) => r.id);
  const naming = rows
    .filter((r) => names.some((n) => JSON.stringify(r).includes(n)))
    .map((r) => r.id);
  return { copies, newRows, naming };
}

/** Poll `fn` (a reading of the disk or the stand-in) every `every` ms until it is truthy; its value, or null at `ms`. */
async function until(fn, ms, every = 50) {
  const end = performance.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() > end) return null;
    await sleep(every);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What a person does in the window (CDP: real pointer and keyboard input), and what the screen shows.

/** The page side of every look at the screen. It runs in the app's page (serialised with toString), so it reads
 *  nothing from this process but `ui`; installed once per page, so a restart brings a new copy. */
function pageLib(ui) {
  if (window.__ctxwQa) return window.__ctxwQa;
  const visible = (e) => {
    if (!e || !e.getBoundingClientRect) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const nameOf = (e) => {
    if (!e) return "";
    const label = e.getAttribute("aria-label");
    if (label) return label.trim();
    const by = e.getAttribute("aria-labelledby");
    if (by)
      return by
        .split(" ")
        .map((id) => document.getElementById(id)?.innerText ?? "")
        .join(" ")
        .trim();
    return (e.innerText ?? e.textContent ?? "").trim() || (e.getAttribute("title") ?? "").trim();
  };
  const pane = () => document.querySelector(ui.pane) ?? document;
  const buttons = (root) =>
    [...(root ?? document).querySelectorAll('button,[role="button"]')].filter(visible);
  const dialogs = () =>
    [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open]')].filter(
      visible,
    );
  const dialogNamed = (name) => dialogs().find((d) => nameOf(d) === name) ?? null;
  const modeWord = new RegExp(`^(${ui.modeNames.join("|")})\\b`);
  const lib = {
    /** The centre of `e` on screen (scrolled into view), and whether it is disabled; null when there is no `e`. */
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
    ringEl: () =>
      buttons(pane()).find((b) => (b.getAttribute("aria-label") ?? "").startsWith(ui.ringPrefix)) ??
      null,
    /** What the ring says: its accessible name, its text and the whole percent in it. */
    ring() {
      const b = lib.ringEl();
      if (!b) return null;
      const label = b.getAttribute("aria-label") ?? "";
      const text = (b.innerText ?? "").trim();
      const m = /(\d+)\s*%/.exec(text) ?? /(\d+)\s*%/.exec(label);
      return { label, text, pct: m ? Number(m[1]) : null };
    },
    dialogNamed,
    /** The names of the dialogs on screen. */
    dialogNames: () => dialogs().map((d) => nameOf(d).slice(0, 80) || "(a dialog with no name)"),
    /** The button named `buttonName` in the dialog named `dialogName`. */
    inDialog(dialogName, buttonName) {
      const d = dialogNamed(dialogName);
      return d ? (buttons(d).find((b) => nameOf(b) === buttonName) ?? null) : null;
    },
    compactField: () =>
      dialogNamed(ui.compactDialogName)?.querySelector(
        'textarea,input[type="text"],input:not([type]),[role="textbox"]',
      ) ?? null,
    compacting: () =>
      [...pane().querySelectorAll('[role="status"]')].some((s) =>
        (s.innerText ?? "").includes(ui.compacting),
      ),
    /** The names of the folded compaction lines in the pane. */
    folded: () =>
      buttons(pane())
        .map(nameOf)
        .filter((n) => n.includes(ui.folded)),
    tooLong: () =>
      [...pane().querySelectorAll('[role="alert"]')].some((a) =>
        (a.innerText ?? "").includes(ui.tooLong),
      ),
    modeEl: () => buttons(pane()).find((b) => modeWord.test((b.innerText ?? "").trim())) ?? null,
    mode() {
      const b = lib.modeEl();
      return b ? ((b.innerText ?? "").trim().match(modeWord)?.[1] ?? null) : null;
    },
    attachEl: () => buttons(pane()).find((b) => nameOf(b).startsWith(ui.attachPrefix)) ?? null,
    /** The smallest thing in the chat box (not the text box, not a button) that shows `name`: an attachment's chip. */
    chip(name) {
      const zone = [...document.querySelectorAll(ui.chatDropZone)].find(visible);
      if (!zone) return null;
      const hits = [...zone.querySelectorAll("*")]
        .filter(
          (e) =>
            !/^(TEXTAREA|INPUT|BUTTON)$/.test(e.tagName) &&
            visible(e) &&
            (e.innerText ?? "").includes(name),
        )
        .sort((a, b) => (a.innerText ?? "").length - (b.innerText ?? "").length);
      return hits.length ? hits[0].innerText.trim() : null;
    },
    zoneText: () =>
      [...document.querySelectorAll(ui.chatDropZone)].find(visible)?.innerText ?? null,
    /** Where to let go of a file on the chat box (the text box's centre, inside the zone), and which drop zone the
     *  page itself finds there (src/lib/osDrop.ts hit-tests the same way). */
    dropPoint() {
      const zone = [...document.querySelectorAll(ui.chatDropZone)].find(visible);
      if (!zone) return null;
      const box = zone.querySelector(ui.composer);
      const target = box && visible(box) ? box : zone;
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
    composerValue: () => document.querySelector(ui.composer)?.value ?? null,
    /** From now on, note every question the window shows, however briefly: an approval bar's Allow, any dialog but the
     *  ring's own details (a pointer resting on the ring opens them). What already showed when it started is not new. */
    watch() {
      window.__ctxwObserver?.disconnect();
      const allowNow = () =>
        buttons(document)
          .map((b) => nameOf(b).slice(0, 80))
          .filter((n) => n.startsWith(ui.allowPrefix));
      const dialogsNow = () =>
        dialogs()
          .map((d) => nameOf(d).slice(0, 80) || "(a dialog with no name)")
          .filter((n) => n !== ui.popoverName);
      const before = { allow: new Set(allowNow()), dialogs: new Set(dialogsNow()) };
      const seen = { allow: [], dialogs: [], since: Date.now() };
      window.__ctxwSeen = seen;
      const look = () => {
        for (const n of allowNow())
          if (!before.allow.has(n) && !seen.allow.includes(n)) seen.allow.push(n);
        for (const n of dialogsNow())
          if (!before.dialogs.has(n) && !seen.dialogs.includes(n)) seen.dialogs.push(n);
      };
      const o = new MutationObserver(look);
      o.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      window.__ctxwObserver = o;
      look();
      return true;
    },
    seen: () => window.__ctxwSeen ?? null,
  };
  window.__ctxwQa = lib;
  return lib;
}
const PAGE_LIB = `(${pageLib.toString()})(${JSON.stringify(UI)})`;
/** A page expression that may use the helpers above as `L`. */
const L = (body) => `((L) => (${body}))(${PAGE_LIB})`;

/** Click what `expr` (an element, through L) finds, the way a person does; throws when it is missing or disabled. */
async function press(d, expr, what, ms = 10_000) {
  const c = await d.waitFor(L(`L.at(${expr})`), ms).catch(() => null);
  if (!c) throw new Error(`${what} is not on screen`);
  if (c.disabled) throw new Error(`${what} is disabled`);
  await d.clickAtPoint(c.x, c.y);
}

const paneText = (d) => d.eval(L("L.paneText()"));
const stopShown = `[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === ${JSON.stringify(UI.stop)})`;
const waitIdle = (d, ms = 30_000) => d.waitFor(`!(${stopShown})`, ms);
const seenQuestions = async (d) =>
  (await d.eval(L("L.seen()")).catch(() => null)) ?? { allow: [], dialogs: [] };
const askedNothing = (seen) => !seen.allow.length && !seen.dialogs.length;

/** Wait until the pane shows `answer`, or the window asks a question (the watcher's); which, or null at `ms`. A
 *  question nobody here answers would hold the turn, so it is stopped (the person's Stop) before going on. */
async function answerOrQuestion(d, answer, ms = 60_000) {
  const v = await d
    .waitFor(
      L(
        `L.paneText().includes(${JSON.stringify(answer)}) ? 'answer' : (L.seen() && (L.seen().allow.length || L.seen().dialogs.length) ? 'question' : null)`,
      ),
      ms,
    )
    .catch(() => null);
  if (v === "question") await d.clickText(UI.stop, { sel: "button", ms: 3_000 }).catch(() => {});
  return v;
}

/** Type a message in the chat box and press Enter. */
async function send(d, text) {
  await d.waitFor(
    `(() => { const b = document.querySelector(${JSON.stringify(UI.composer)}); return !!b && !b.disabled; })()`,
    30_000,
  );
  await d.click(UI.composer);
  await d.type(text);
  await d.key("Enter");
}

async function clearComposer(d) {
  const n = String((await d.eval(L("L.composerValue()"))) ?? "").length;
  await d.click(UI.composer);
  await d.key("End");
  for (let i = 0; i < n; i += 1) await d.key("Backspace");
}

/** The AI switched on as a reachable server would leave it (see the header: the one test hook). */
async function unlockAi(d) {
  const before = await d.waitFor(
    `import('/src/store/auth.ts').then(({ useAuth }) => { const s = useAuth.getState().status; return s === 'checking' ? null : s; })`,
    90_000,
  );
  const after = await d.eval(
    `import('/src/store/auth.ts').then(({ useAuth }) => { useAuth.setState({ status: 'unlocked' }); return useAuth.getState().status; })`,
  );
  await d.eval(
    `import('/src/api/usage.ts').then((m) => m.refreshUsage()).then(() => true, () => false)`,
  );
  return { before, after };
}

/** File > New Project, named `sweep_qa-ctxw <label>`. */
async function newProject(d, label) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(d, "File", "Close Project");
    await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
    await sleep(400);
  }
  const name = `sweep_qa-ctxw ${label}`;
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
  return { id, name };
}

/** File > Open Project…, then this run's project by its own name (no other project is ever clicked). */
async function openProjectByName(d, project) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(d, "File", "Close Project");
    await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
    await sleep(400);
  }
  await openMenu(d, "File", "Open Project…");
  await d.clickText(project.name, { sel: "button", ms: 20_000 });
  await d.waitFor(
    `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(project.id)}`,
    60_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
}

/** Compact now from the ring's details, an optional focus, and the dialog's Compact. When Compact was pressed. */
async function compactByHand(t, focus = "") {
  await t.d.key("Escape");
  await press(t.d, "L.ringEl()", "the context ring");
  await t.d.waitFor(L(`!!L.dialogNamed(${JSON.stringify(UI.popoverName)})`), 5_000);
  await press(
    t.d,
    `L.inDialog(${JSON.stringify(UI.popoverName)}, ${JSON.stringify(UI.compactNow)})`,
    `"${UI.compactNow}"`,
  );
  await t.d.waitFor(L(`!!L.dialogNamed(${JSON.stringify(UI.compactDialogName)})`), 5_000);
  if (focus) {
    await press(t.d, "L.compactField()", "the compaction dialog's text box");
    await t.d.type(focus);
  }
  const pressedAt = performance.now();
  await press(
    t.d,
    `L.inDialog(${JSON.stringify(UI.compactDialogName)}, ${JSON.stringify(UI.compactConfirm)})`,
    `"${UI.compactConfirm}"`,
  );
  return pressedAt;
}

/** One turn that runs a free tool (get_timeline) and answers, leaving the window at `input` tokens. */
async function turnWithTool(t, typed, input, answer) {
  t.standIn.script(
    stepAt([{ name: "get_timeline", arguments: {} }], Math.max(1_000, input - 2_000)),
    say(answer, { input, credits: 0.5 }),
  );
  await send(t.d, typed);
  const v = await answerOrQuestion(t.d, answer, 60_000);
  if (v !== "answer")
    throw new Error(`the turn "${typed.slice(0, 30)}…" did not end in its answer (${v})`);
  await waitIdle(t.d);
}

/** A real drag from the shell (osDropFiles.ps1: an OLE drag from a helper window, the drop point judged by this run's
 *  process id before the drag and again before the button is released). */
function dropHelper(args) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", DROP_HELPER, ...args],
    // Not hidden: Windows turns a hidden process's first window show into a hide, and the drag source is a window.
    { encoding: "utf8", windowsHide: false, timeout: 60_000 },
  );
  return `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
}

/** Drop `files` from the shell onto the chat box. `why` says what stopped it when it is not `ok`. */
async function dropOnChat(t, files) {
  const raised = dropHelper(["-ProcessId", String(t.app.pid), "-Raise"]);
  const [ox, oy, fg] = raised.split(",");
  if (!Number.isFinite(Number(ox)) || fg === "noapp" || fg === "nowindow")
    return { ok: false, out: raised, why: `could not raise the app's window: ${raised}` };
  await sleep(1200);
  const at = await t.d.eval(L("L.dropPoint()"));
  if (!at) return { ok: false, out: raised, why: "no chat drop zone on screen" };
  if (at.zone !== "chat")
    return {
      ok: false,
      out: raised,
      why: `the page finds the drop zone "${at.zone}" at the chat box's centre, not "chat"`,
    };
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

// ---------------------------------------------------------------------------------------------------------------
// Scenarios. They run in order, each in the project it names (made on first use); each judges the screen, the saved
// chat and what the stand-in saw.

const state = {
  label: stamp.slice(11, 19).replace(/-/g, ""),
  projects: {},
  created: [],
  files: {},
  bigFiles: [],
  mcp: { possible: false, why: "" },
};

/** This run's project for `key`, made on first use and opened when another is open. */
async function projectFor(t, key) {
  const known = state.projects[key];
  if (known) {
    const open = await t.d.eval(
      "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
    );
    if (open !== known.id) await openProjectByName(t.d, known);
    return known;
  }
  const p = await newProject(t.d, `${state.label} ${key}`);
  state.created.push(p.id);
  if (!OURS.test(p.id)) throw new Error(`the new project's id ${p.id} is not this lane's`);
  state.projects[key] = p;
  t.note(`project ${p.id}`);
  return p;
}

/** The rounds since `from` that the person's message started (no wake rounds). */
const roundsSince = (standIn, from) => standIn.rounds.slice(from).filter((r) => !r.wake);
const readResult = (round) => round?.toolResults.find((r) => r.name === "read_file") ?? null;

const scenarios = [
  {
    name: "typed-path",
    what: "The person names a PDF outside the project by its full Windows path (spaces, an en dash, accents, Japanese, Devanagari); the model reads it with read_file: in place, without a question, in Ask mode",
    async run(t) {
      const { standIn } = t;
      const project = await projectFor(t, "read");
      const target = unicodePath(path.join(filesDir, "Documents"), BRIEF);
      t.note(`the file: <run>\\${path.relative(runDir, target)}`);
      let mode = await t.d.eval(L("L.mode()"));
      if (mode && mode !== UI.modeNames[0]) {
        await press(t.d, "L.modeEl()", "the permission mode");
        await t.d
          .clickText(UI.modeNames[0], {
            sel: "[role=menuitemradio],[role=menuitem],[role=option],button",
            ms: 5_000,
          })
          .catch(() => {});
        await t.d.key("Escape");
        mode = await t.d.eval(L("L.mode()"));
      }
      t.check(`the chat is in ${UI.modeNames[0]} mode`, mode === UI.modeNames[0], String(mode));

      const before = projectSnapshot(project.id);
      const answer = "The brief asks for a 45-second cut for Reels.";
      standIn.script(
        readsFile(target, {}, "I'll read the brief.", { input: 31_000, credits: 0.5 }),
        say(answer, { input: 46_000, credits: 0.5 }),
      );
      const from = standIn.rounds.length;
      await t.d.eval(L("L.watch()"));
      const typed = `Read ${target} and tell me what the brief asks for`;
      await send(t.d, typed);
      const outcome = await answerOrQuestion(t.d, answer);
      await waitIdle(t.d).catch(() => null);
      const seen = await seenQuestions(t.d);
      t.check(
        "no approval bar and no dialog appeared (Ask mode)",
        askedNothing(seen),
        `Allow: ${seen.allow.join(" | ") || "none"}; dialogs: ${seen.dialogs.join(" | ") || "none"}`,
      );
      t.check("the answer is on screen", outcome === "answer", String(outcome));

      const rounds = roundsSince(standIn, from);
      t.check(
        "two model rounds: the one that called read_file, the one that carried its result",
        rounds.length === 2,
        `${rounds.length} round(s)`,
      );
      const [asked, carried] = rounds;
      t.check(
        "the message reached the model with the path whole",
        !!asked && asked.userText.includes(target),
        asked ? `${asked.userText.length} characters` : "no round",
      );
      const read = readResult(carried);
      const text = JSON.stringify(read?.result ?? null);
      t.check(
        "the round after carries read_file's result",
        !!read,
        carried
          ? carried.toolResults.map((r) => r.name).join(", ") || "no tool result"
          : "no round",
      );
      for (const n of NEEDLES) t.check(`…with ${n}`, text.includes(n), brief(text, 200));
      if (asked?.endedAt !== undefined && carried) {
        const ms = Math.round(carried.at - asked.endedAt);
        t.note(`read_file's round trip in the app: ${ms} ms`);
        t.time(wait("read_file a typed Windows path, call to the result sent"), ms);
      }

      const after = copiesOf(project.id, before, ["brief-3p", "Script final"]);
      t.check(
        "the project's folder gained no copy of it",
        after.copies.length === 0,
        after.copies.join(", ") || "none",
      );
      t.check(
        "the library gained no row for it",
        after.newRows.length === 0 && after.naming.length === 0,
        `new rows: ${after.newRows.join(", ") || "none"}; naming it: ${after.naming.join(", ") || "none"}`,
      );
      const saved = await until(() => savedMessage(project.id, target), 10_000, 200);
      t.check("the saved chat holds the message with the path whole", !!saved);
      t.check(
        "…and the read in its answer",
        JSON.stringify(saved?.response ?? []).includes("read_file"),
        brief(saved?.response?.map((p) => p?.kind)),
      );
    },
  },
  {
    name: "huge-file",
    what: "The model reads a 101 MiB text file: refused at once with a size reason; the app's memory stays put and the chat box still takes typing",
    async run(t) {
      const { standIn } = t;
      const project = await projectFor(t, "read");
      state.bigFiles.push(path.join(filesDir, "big", "huge.txt"));
      const big = hugeText(path.join(filesDir, "big"), 101);
      try {
        const pid = t.app.pid;
        const wsBefore = workingSetMb(pid);
        const sampler = startTreeSampler(pid, path.join(runDir, "huge-file-memory.jsonl"));
        // The sampler starts PowerShell and walks the process tree: wait for its first look, then one more.
        const first = await until(() => sampler.samples().length > 0, 15_000, 200);
        if (!first) t.note("the memory sampler wrote nothing in 15 s");
        await sleep(1500);
        const answer = "That file is too big for me to read here.";
        standIn.script(
          readsFile(big.path, {}, "I'll read the notes.", { input: 52_000, credits: 0.5 }),
          say(answer, { input: 53_000, credits: 0.5 }),
        );
        const from = standIn.rounds.length;
        await t.d.eval(L("L.watch()"));
        const sentAt = Date.now();
        await send(t.d, `Read ${big.path}`);
        const outcome = await answerOrQuestion(t.d, answer);
        await waitIdle(t.d).catch(() => null);
        await sleep(1500);
        const samples = sampler.stop();
        const wsAfter = workingSetMb(pid);

        const [asked, carried] = roundsSince(standIn, from);
        const read = readResult(carried);
        const text = JSON.stringify(read?.result ?? null);
        t.check("read_file was answered", !!read, carried ? "" : "no round carried it");
        t.check(
          "…refused, with a size reason, and none of its lines",
          WORDS.tooBig.test(text) && !text.includes("huge line 000000001"),
          brief(text, 300),
        );
        t.check(
          "nothing of the file went to the model (the round is small)",
          !!carried && carried.bytes < 256 * 1024,
          carried ? `${Math.round(carried.bytes / 1024)} KB` : "no round",
        );
        const ms =
          carried && asked?.endedAt !== undefined ? Math.round(carried.at - asked.endedAt) : null;
        t.check(
          `the refusal reached the model within ${BUDGET.hugeRefusalMs} ms`,
          ms !== null && ms <= BUDGET.hugeRefusalMs,
          ms === null ? "no round carried it" : `${ms} ms`,
        );
        if (ms !== null)
          t.time(wait("read_file 101 MB refused"), ms, { budgetMs: BUDGET.hugeRefusalMs });
        t.check(
          `the app process's working set did not jump by more than ${BUDGET.memoryJumpMb} MB`,
          wsBefore !== null && wsAfter !== null && wsAfter - wsBefore <= BUDGET.memoryJumpMb,
          `${wsBefore} MB before, ${wsAfter} MB after (Get-Process, pid ${pid})`,
        );
        const base = samples.filter((s) => s.t < sentAt);
        const during = samples.filter((s) => s.t >= sentAt);
        const baseMb = base.length ? Math.max(...base.map((s) => s.wsMB)) : null;
        const peakMb = during.length ? Math.max(...during.map((s) => s.wsMB)) : null;
        t.check(
          `…nor the app with its web view processes, at their peak during the read (at most ${BUDGET.memoryJumpMb} MB above before)`,
          baseMb !== null && peakMb !== null && peakMb - baseMb <= BUDGET.memoryJumpMb,
          `${baseMb} MB before, peak ${peakMb} MB (${samples.length} samples)`,
        );

        await t.d.click(UI.composer);
        const t0 = performance.now();
        await t.d.type("still typing");
        const echoed = await t.d.waitFor(L(`L.composerValue() === 'still typing'`), 5_000).then(
          () => true,
          () => false,
        );
        t.check(
          "the chat box still takes typing",
          echoed,
          echoed
            ? `${Math.round(performance.now() - t0)} ms`
            : await t.d.eval(L("L.composerValue()")),
        );
        await clearComposer(t.d);
        const seen = await seenQuestions(t.d);
        t.check(
          "the answer is on screen, and no question was asked",
          outcome === "answer" && askedNothing(seen),
          `${outcome}; Allow: ${seen.allow.join(" | ") || "none"}; dialogs: ${seen.dialogs.join(" | ") || "none"}`,
        );
        const saved = await until(() => savedMessage(project.id, big.path), 10_000, 200);
        t.check(
          "the saved chat holds the message and the refused read",
          !!saved && JSON.stringify(saved.response ?? []).includes("read_file"),
          brief(saved?.response?.map((p) => p?.kind)),
        );
      } finally {
        const why = removeFile(big.path);
        t.check("the 101 MiB file is deleted", !why, why || "deleted");
      }
    },
  },
  {
    name: "drop-on-chat",
    what: "brief-3p.pdf dragged from the shell onto the chat box (a real OLE drop): a chip in the box; sending inlines its words; nothing is imported",
    async run(t) {
      const { standIn } = t;
      // A chat of its own: no earlier read of the brief may ride along in what is sent.
      const project = await projectFor(t, "drop");
      const file = path.join(filesDir, "drop", "brief-3p.pdf");
      mkdirSync(path.dirname(file), { recursive: true });
      copyFileSync(BRIEF, file);
      const before = projectSnapshot(project.id);
      const roundsBefore = standIn.rounds.length;
      const drop = await dropOnChat(t, [file]);
      t.note(`drag helper: ${drop.out}`);
      if (!drop.ok) return t.notRun(drop.why);
      const chip = await t.d
        .waitFor(L(`L.chip(${JSON.stringify("brief-3p.pdf")})`), 30_000, 150)
        .catch(() => null);
      t.check(
        "a chip with the file's name shows in the chat box",
        !!chip,
        chip ?? brief(await t.d.eval(L("L.zoneText()"))),
      );
      if (chip)
        t.time(wait("a PDF dropped from the shell to its chip"), Date.now() - drop.released);
      await sleep(500);
      t.check(
        "the drop sent nothing to the model by itself",
        standIn.rounds.length === roundsBefore,
        `${standIn.rounds.length - roundsBefore} round(s)`,
      );

      const answer = "I read the brief.";
      standIn.script(say(answer, { input: 33_000, credits: 0.5 }));
      const from = standIn.rounds.length;
      await t.d.eval(L("L.watch()"));
      await send(t.d, "what does the brief say?");
      const outcome = await answerOrQuestion(t.d, answer);
      await waitIdle(t.d).catch(() => null);
      const rounds = roundsSince(standIn, from);
      const round = rounds[0];
      t.check(
        `the message's round carries the document's words (${NEEDLE[1]})`,
        !!round?.hits.includes(NEEDLE[1]),
        round ? `carried: ${round.hits.join(", ") || "none"}` : "no round",
      );
      t.check(
        "…all three pages, in one round, with no tool needed",
        !!round &&
          NEEDLES.every((n) => round.hits.includes(n)) &&
          rounds.length === 1 &&
          round.toolResults.length === 0,
        round
          ? `${rounds.length} round(s); tools: ${round.toolResults.map((r) => r.name).join(", ") || "none"}`
          : "no round",
      );
      t.note(
        `in the round's own input: ${round?.inputHits.join(", ") || "none"}; the round is ${Math.round((round?.bytes ?? 0) / 1024)} KB`,
      );
      const after = copiesOf(project.id, before, ["brief-3p"]);
      t.check(
        "nothing was imported into the library",
        after.newRows.length === 0 && after.naming.length === 0,
        `new rows: ${after.newRows.join(", ") || "none"}; naming it: ${after.naming.join(", ") || "none"}`,
      );
      t.check(
        "no copy of it in the project's folder",
        after.copies.length === 0,
        after.copies.join(", ") || "none",
      );
      const saved = await until(
        () => savedMessage(project.id, "what does the brief say?"),
        10_000,
        200,
      );
      t.check("the saved chat holds the message", !!saved);
      const seen = await seenQuestions(t.d);
      t.check(
        "the answer is on screen, and no question was asked",
        outcome === "answer" && askedNothing(seen),
        `${outcome}; Allow: ${seen.allow.join(" | ") || "none"}; dialogs: ${seen.dialogs.join(" | ") || "none"}`,
      );
      // Leave the box empty for what follows.
      await t.d.eval(
        `[...document.querySelectorAll(${JSON.stringify(UI.removeAttachment)})].forEach((b) => b.click()); true`,
      );
    },
  },
  {
    name: "quit-mid-compaction",
    what: "Compact now, then File > Exit while the summary is being written (the stand-in holds it); start the app and open the project: the chat as it was, no half compaction, no second one; Compact now works once",
    async run(t) {
      const { standIn } = t;
      const project = await projectFor(t, "compact");
      await turnWithTool(t, FIRST, 40_000, "First cut is on v1.");
      await turnWithTool(t, SECOND, 61_000, "The b-roll is on v2.");
      const want = pctOf(61_000);
      const ringBefore =
        (await t.d
          .waitFor(
            L(`(() => { const r = L.ring(); return r && r.pct === ${want} ? r : null; })()`),
            10_000,
          )
          .catch(() => null)) ?? (await t.d.eval(L("L.ring()")));
      t.check(
        `the ring follows the server: ${want}% after the second turn`,
        ringBefore?.pct === want,
        ringBefore ? `"${ringBefore.label}"` : "no ring on screen",
      );

      standIn.compact(compactHold(compactOk(compacted([FIRST, SECOND]))));
      const at = standIn.compactions.length;
      await compactByHand(t, "the brand colours and the caption style");
      const running = await t.d.waitFor(L("L.compacting()"), 10_000).catch(() => false);
      t.check(`"${UI.compacting}…" shows while the summary is written`, !!running);
      const held = await until(() => standIn.compactions[at], 10_000);
      t.check(
        "one compaction request reached the stand-in, and is held",
        !!held && held.status === "held",
        held ? String(held.status) : "none came",
      );
      // The app keeps the chat's last turn whole and summarizes the turns before it, so the request carries the
      // earlier message(s) with the person's `typed` words; the exact words are the browser lane's (C2) to judge.
      t.check(
        "…asked for by hand, with the focus, carrying the person's typed words",
        held?.trigger === "manual" && held?.focus === true && held?.typed.messages >= 1,
        held
          ? `trigger ${held.trigger}, focus ${held.focus}, ${held.requests} message(s), ${held.typed.messages} typed`
          : "none",
      );
      const roundsAtQuit = standIn.rounds.length;
      const quit = await t.app.quit();
      t.check("File > Exit ended the app while the compaction was held", quit === true);
      if (!quit) {
        // What kept it open (a question on quitting?), for the report, before ending it.
        const d = await t.app.page(10_000).catch(() => null);
        if (d) {
          t.note(
            `still open after File > Exit; dialogs: ${JSON.stringify(await d.eval(L("L.dialogNames()")).catch(() => null))}`,
          );
          await d
            .screenshot(path.join(runDir, "quit-mid-compaction-still-open.png"))
            .catch(() => {});
        }
        t.app.kill();
        for (let i = 0; i < 75 && t.app.running(); i += 1) await sleep(200);
      }
      const left = await until(() => held?.left === true, 30_000, 100);
      t.check(
        "the stand-in saw the app hang up on the held compaction, never answered",
        !!left && held?.answeredAt === undefined,
        held ? String(held.status) : "none",
      );
      t.check(
        "the closed app saved no compaction",
        savedCompactions(project.id).length === 0,
        `${savedCompactions(project.id).length} compaction part(s) in transcript.json`,
      );

      const relaunch = await t.app.launch("after quitting mid-compaction");
      t.time("context-window lane: launch to the menu bar, again [real app]", relaunch.ms);
      t.d = t.app.d;
      t.note(`AI switched on again: ${JSON.stringify(await unlockAi(t.d))}`);
      t.note(
        (await t.d.eval("location.pathname.startsWith('/p/')"))
          ? "the app started inside a project"
          : "the app started on the start screen",
      );
      const t0 = performance.now();
      await openProjectByName(t.d, project);
      // The wait a person feels: from opening the project to the chat as it was, its ring showing the saved figure.
      const ringAgain = await t.d
        .waitFor(
          L(
            `(() => { const r = L.ring(); return r && r.pct === ${ringBefore?.pct ?? -1} ? r : null; })()`,
          ),
          30_000,
        )
        .catch(() => null);
      const reopenMs = Math.round(performance.now() - t0);
      if (ringAgain) t.time(wait("reopen after quitting mid-compaction"), reopenMs);
      const ringNow = ringAgain ?? (await t.d.eval(L("L.ring()")));
      t.check(
        "the ring shows the figure from before the compaction",
        !!ringAgain,
        `"${ringNow?.label}" (before: "${ringBefore?.label}")${ringAgain ? `, ${reopenMs} ms after File > Open Project` : ""}`,
      );
      const folded = await t.d.eval(L("L.folded()"));
      t.check(
        "no folded line: no half compaction",
        folded.length === 0,
        folded.join(" | ") || "none",
      );
      t.check(`no "${UI.compacting}…" left running`, !(await t.d.eval(L("L.compacting()"))));
      t.check(
        "the saved chat holds no compaction",
        savedCompactions(project.id).length === 0,
        `${savedCompactions(project.id).length}`,
      );
      const text = await paneText(t.d);
      t.check(
        "both turns are on screen and saved, as they were",
        text.includes("First cut is on v1.") &&
          text.includes("The b-roll is on v2.") &&
          !!savedMessage(project.id, FIRST) &&
          !!savedMessage(project.id, SECOND),
      );
      await sleep(5000);
      t.check(
        "no second compaction was sent after the restart (nothing sent again, nothing charged twice)",
        standIn.compactions.length === at + 1,
        `${standIn.compactions.length - at} compaction request(s)`,
      );
      t.check(
        "opening the project sent no model round",
        roundsSince(standIn, roundsAtQuit).length === 0,
        `${roundsSince(standIn, roundsAtQuit).length} round(s)`,
      );

      // Compact now works, once.
      standIn.compact(compactOk(compacted([FIRST, SECOND])));
      const pressedAt = await compactByHand(t);
      const line = await t.d.waitFor(L("L.folded()[0] ?? null"), 30_000).catch(() => null);
      const foldMs = line ? Math.round(performance.now() - pressedAt) : null;
      t.check(
        "Compact now works after the restart: the folded line shows",
        !!line,
        line ?? brief((await paneText(t.d)).slice(-300)),
      );
      if (foldMs !== null)
        t.time(wait("manual compaction to the folded line"), foldMs, { budgetMs: BUDGET.foldMs });
      const second = standIn.compactions[at + 1];
      t.check(
        "…with one new compaction request, by hand, answered",
        standIn.compactions.length === at + 2 &&
          second?.status === 200 &&
          second?.trigger === "manual",
        second ? `${second.trigger}, ${second.status}` : "none came",
      );
      const saved = await until(() => savedCompactions(project.id).length === 1, 10_000, 200);
      t.check(
        "the saved chat now holds exactly one compaction",
        !!saved,
        `${savedCompactions(project.id).length}`,
      );
      t.note(
        `the folded line: "${line}"; the ring after it: "${(await t.d.eval(L("L.ring()")))?.label}"`,
      );
    },
  },
  {
    name: "mcp-read-file",
    mcp: true,
    what: "An outside agent calls read_file over MCP on a PDF outside the project, page 2 only: that page's words, no question in the app",
    async run(t) {
      if (!state.mcp.possible) return t.notRun(state.mcp.why);
      // One of this run's projects is open before anything is sent (the rule below checks it).
      const project = await projectFor(t, "read");
      const chatBefore = savedRequests(project.id).length;
      const client = t.mcp();
      const init = await client.initialize();
      t.check("initialize answered", init.status === 200, `HTTP ${init.status}`);
      const tools = new Set((await client.listTools()).tools.map((x) => x.name));
      t.check("tools/list offers read_file", tools.has("read_file"));
      if (!tools.has("read_file")) return;
      const cur = await client.call("manage_project", { action: "current" });
      if (!state.created.includes(cur.payload?.active_id))
        return t.notRun("the open project is not this run's: nothing else sent");
      const roundsBefore = t.standIn.rounds.length;
      await t.d.eval(L("L.watch()"));
      const t0 = performance.now();
      const out = await client.call("read_file", readArgs(state.files.brief, { pages: "2" }));
      const ms = Math.round(performance.now() - t0);
      const text = String(out.text ?? "");
      t.check(
        "read_file answered, not as an error",
        out.status === 200 && !out.isError && !out.timedOut,
        `HTTP ${out.status}${out.isError ? ", isError" : ""}${out.timedOut ? ", no answer" : ""}`,
      );
      t.check(
        `the reply carries page 2 (${NEEDLE[2]})`,
        text.includes(NEEDLE[2]),
        brief(text, 300),
      );
      t.check("…and not pages 1 or 3", !text.includes(NEEDLE[1]) && !text.includes(NEEDLE[3]));
      if (out.status === 200) t.time(wait("read_file over MCP, one page of a PDF"), ms);
      await sleep(1000);
      const seen = await seenQuestions(t.d);
      t.check(
        "the app showed no question (no approval bar, no dialog)",
        askedNothing(seen),
        `Allow: ${seen.allow.join(" | ") || "none"}; dialogs: ${seen.dialogs.join(" | ") || "none"}`,
      );
      t.check(
        "nothing was sent to the model",
        t.standIn.rounds.length === roundsBefore,
        `${t.standIn.rounds.length - roundsBefore} round(s)`,
      );
      t.check(
        "the open project's saved chat gained nothing",
        savedRequests(project.id).length === chatBefore,
        `${savedRequests(project.id).length - chatBefore} message(s)`,
      );
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------

function context(s, app, standIn) {
  const result = { name: s.name, what: s.what, checks: [], notes: [], timings: [] };
  const t = {
    app,
    d: app.d,
    standIn,
    result,
    check(what, ok, detail = "") {
      result.checks.push({ what, ok: !!ok, ...(detail ? { detail: String(detail) } : {}) });
      console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? `  (${brief(detail, 200)})` : ""}`);
      return !!ok;
    },
    note(text) {
      result.notes.push(text);
      console.log(`  note ${brief(text, 240)}`);
    },
    /** Record a wait in the shared timing file (its whole name: wait() builds the usual one). */
    time(name, ms, { budgetMs } = {}) {
      record(name, ms);
      const entry = { scenario: name, ms: Math.round(ms), ...(budgetMs ? { budgetMs } : {}) };
      result.timings.push(entry);
      report.timings.push(entry);
    },
    notRun(why) {
      result.notRun = why;
      console.log(`  not run: ${why}`);
    },
    mcp() {
      return mcpClient({
        name: "artdaddy-qa-ctxw",
        version: "1.0.0",
        guard: () => state.mcp.verifiedFor === app.pid,
      });
    },
  };
  return t;
}

async function runScenario(s, app, standIn) {
  const t = context(s, app, standIn);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    if (!app.running()) {
      // An earlier scenario left the app closed (a failure mid-quit): start it again for this one.
      await app.launch(`before ${s.name}`);
      t.d = app.d;
      t.note("the app was not running: started again");
    }
    if (s.mcp) {
      const holder = portHolder();
      state.mcp.verifiedFor = holder !== null && holder === app.pid ? app.pid : null;
      if (state.mcp.possible && state.mcp.verifiedFor === null)
        state.mcp = {
          possible: false,
          why: `port ${MCP_PORT} is held by ${holder ?? "nobody"}, not this run's app (pid ${app.pid}): nothing sent`,
        };
    }
    const auth = await t.d.eval(
      "import('/src/store/auth.ts').then(({ useAuth }) => useAuth.getState().status, () => null)",
    );
    if (auth !== "unlocked")
      t.note(`the AI was ${auth}: switched on again (${JSON.stringify(await unlockAi(t.d))})`);
    await t.d.key("Escape");
    await s.run(t);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
  }
  const unused = standIn.drop();
  if (unused.replies || unused.wakeReplies || unused.compactions) {
    t.result.unused = unused;
    t.note(`scripted and never asked for: ${JSON.stringify(unused)}`);
  }
  if (t.result.error || t.result.checks.some((c) => !c.ok))
    await app.d?.screenshot(path.join(runDir, `${s.name}-end.png`)).catch(() => {});
  t.result.ms = Math.round(performance.now() - began);
  t.result.status = t.result.notRun
    ? "not run"
    : t.result.error || t.result.checks.some((c) => !c.ok)
      ? "fail"
      : "pass";
  report.scenarios.push(t.result);
  console.log(`  ${t.result.status.toUpperCase()} (${(t.result.ms / 1000).toFixed(1)} s)`);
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
  const holderAtStart = portHolder();
  report.portHolderAtStart = holderAtStart;
  state.mcp =
    holderAtStart === null
      ? { possible: true, why: "" }
      : {
          possible: false,
          why: `port ${MCP_PORT} was held by pid ${holderAtStart} when the run started: no MCP request sent`,
        };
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
  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registryActive();

  // The files the scenarios read or drop, all in the run folder.
  mkdirSync(filesDir, { recursive: true });
  state.files.brief = path.join(filesDir, "brief-3p.pdf");
  copyFileSync(BRIEF, state.files.brief);

  const standIn = await new CtxStandIn({ logFile: path.join(runDir, "stand-in.log") }).start(
    API_PORT,
  );
  standIn.watch = [...NEEDLES];
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  try {
    const boot = await app.launch("first launch");
    record("context-window lane: launch to the menu bar [real app]", boot.ms);
    report.build.version = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version')",
    );
    report.build.identifierReported = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.commandLine = processCommandLine(app.pid);
    report.build.pid = app.pid;
    report.build.pageApi = await app.d.eval(
      "import('/src/api/config.ts').then((m) => m.apiBase(), () => null)",
    );
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    if (String(report.build.pageApi ?? "").replace(/\/+$/, "") !== standIn.url)
      throw new Error(
        `the page talks to ${report.build.pageApi}, not this run's stand-in: nothing run`,
      );
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : report.build.appSourceChanged ? " (app source changed!)" : " (only test files are new)"} · v${report.build.version} · ${shell.exe} · pid ${app.pid}`,
    );
    report.auth = await unlockAi(app.d);
    console.log(`AI switched on in the page: ${JSON.stringify(report.auth)}; run folder ${runDir}`);

    // What an interrupted earlier run of this lane left: its own projects only, removed through the app.
    const leftovers =
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => { await useProjects.getState().refresh();
             return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id)); }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) report.leftoversRemoved = await removeProjects(app.d, leftovers);

    const wanted = filter
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    for (const s of scenarios)
      if (!wanted.length || wanted.some((f) => s.name.includes(f)))
        await runScenario(s, app, standIn);
  } finally {
    try {
      if (state.created.length) {
        if (app.running() && !(await app.pageAlive())) {
          app.kill();
          for (let i = 0; i < 50 && app.running(); i += 1) await sleep(200);
        }
        if (!app.running()) {
          await app.launch("clean-up");
          await unlockAi(app.d).catch(() => null);
        }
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
    await standIn.close();
    for (const f of state.bigFiles) removeFile(f);
    report.bigFilesLeft = state.bigFiles.filter((f) => existsSync(f));
    report.standIn = {
      requests: standIn.log,
      paidRefused: standIn.paid.map((c) => ({ method: c.method, proxy: c.proxy })),
      rounds: standIn.rounds.map((r) => ({
        index: r.index,
        reply: r.reply ?? null,
        wake: !!r.wake,
        bytes: r.bytes,
        end: r.end ?? null,
        toolResults: r.toolResults.map((x) => x.name),
        needles: r.hits,
        needlesInInput: r.inputHits,
        unscripted: !!r.unscripted,
      })),
      compactions: standIn.compactions.map((c) => ({
        index: c.index,
        trigger: c.trigger,
        focus: c.focus,
        requests: c.requests,
        typedMessages: c.typed.messages,
        typedWords: c.typed.words,
        needles: c.hits,
        status: c.status,
        left: !!c.left,
        unscripted: !!c.unscripted,
        answeredAfterMs: c.answeredAt === undefined ? null : Math.round(c.answeredAt - c.at),
        leftAfterMs: c.endedAt === undefined ? null : Math.round(c.endedAt - c.at),
      })),
      unscripted: standIn.unscripted,
      requestsWithAToken: standIn.withToken,
      unusedReplies: standIn.unusedReplies,
      unusedCompactions: standIn.unusedCompactions,
    };
    report.signInRoutes = standIn.log.filter((l) => / \/auth\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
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
if (!buildOnly) {
  const counts = {};
  for (const s of report.scenarios) counts[s.status] = (counts[s.status] ?? 0) + 1;
  console.log(
    `\n${
      Object.entries(counts)
        .map(([k, v]) => `${v} ${k}`)
        .join(", ") || "no scenarios ran"
    }`,
  );
  if (report.standIn?.paidRefused?.length) {
    console.error(`the app tried ${report.standIn.paidRefused.length} paid call(s) (refused)`);
    failed = true;
  }
  if (report.standIn?.unscripted?.rounds) {
    console.error(
      `the app sent ${report.standIn.unscripted.rounds} model round(s) no reply was scripted for`,
    );
    failed = true;
  }
  if (report.standIn?.unscripted?.compactions) {
    console.error(
      `the app asked for ${report.standIn.unscripted.compactions} compaction(s) no answer was scripted for`,
    );
    failed = true;
  }
  if (report.standIn?.requestsWithAToken) {
    console.error(
      `${report.standIn.requestsWithAToken} request(s) carried a token (refused unread)`,
    );
    failed = true;
  }
  if (report.signInRoutes?.some((l) => !/ 503$/.test(l))) {
    console.error(`a sign-in route was answered other than 503: ${report.signInRoutes.join("; ")}`);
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
  if (report.bigFilesLeft?.length) {
    console.error(`generated big files left behind: ${report.bigFilesLeft.join(", ")}`);
    failed = true;
  }
  if (report.scenarios.some((s) => s.status === "fail")) failed = true;
}
console.log(`report: ${path.join(runDir, "report.json")}`);
process.exit(failed ? 1 : 0);

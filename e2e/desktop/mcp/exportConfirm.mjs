// An export an outside agent asks for over MCP, when the app's pre-export check must ask the person first (QA of
// art-daddy/artdaddy#93, art-daddy/backlog#320 and the first half of #100), in the REAL app.
//
// An outside agent asked for an export, the app asked its question (free memory, free space or a heads-up) in its own
// window, nobody saw it, the outside program gave up on its call after three minutes and cancelled it, and the question
// went with the call. The agreed fix (2 Dec 2026): the export call answers AT ONCE with its job id
// and "Waiting for your confirmation in the ArtDaddy window"; the question stays open with no time limit, whatever the
// outside program does with its call; the taskbar flashes; `manage_exports` follows it (`list` shows the wait, `cancel`
// ends it); Continue renders under the same job id; Cancel or Escape ends it `declined`. Nothing else changes.
//
// This lane is that journey, the way an outside agent and a person meet it: an MCP client speaking JSON-RPC over HTTP to
// the app's own door on port 19787 (initialize, tools/call, notifications/cancelled, its own give-up timer), and a person
// at the window (the question's buttons, Escape, the window's X, the chat's Stop). It judges what they get: the replies
// on the wire, the question on screen, Windows' own taskbar flash (a shell hook, taskbarFlash.ps1), the delivered file
// (ffprobe: its length; every frame decodes), the destination left alone, and what the next launch shows.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/exportConfirm.mjs [filter] [--label L]
//
// `filter` picks scenarios by name, comma-separated (a scenario that needs another runs it first). `--label` names the
// run's folder (for example `green`, or `red-b5eee9e9` for a run with the sources before the fix put back).
// ARTDADDY_QA_CONFIRM_GIVE_UP_S (default 180) is when the outside program of `client-gives-up` gives up on its call (the
// reported one gave up after three minutes, as Copilot does); ARTDADDY_QA_CONFIRM_LONG_S (default 0: off) keeps that
// question open that long before Continue (660 goes past the app's own 600 s bound on an MCP call).
//
// What a run needs and does (the qa skill's rules):
//   - Its own identity (`com.artdaddy.qa.mcpconfirm`, link scheme `artdaddy-qa-mcpconfirm`, window "ArtDaddy QA (test):
//     MCP export confirm") through TAURI_CONFIG, its web view storage in the run folder, the page from a Vite server with
//     hot reload off, the e2e sign-in bypass, no Sentry, no model key in the app's environment (app.mjs).
//   - The API is an in-process stand-in (../generation/standIn.mjs): every /auth/ route 503 and unread, any request with
//     a token refused unread (the owner's saved sign-in is never cleared, rotated or overwritten), the in-app agent's
//     replies pre-written (one export call), nothing reaching a model, a vendor or a payment provider. The AI is switched
//     on in the page's own auth store (the one test hook, as the generation lane does).
//   - The PC's free memory is made to read short for a while by rewriting the one native answer that carries it
//     (`jobs_export_resources`, ../export/journey.mjs pcSays): the app's own check, question, answers and export run
//     unchanged. That is how the check is made to ask; "the person frees memory" is the rewrite being taken away.
//   - MCP requests go out only while Windows says this run's app holds port 19787, and only to `export` and
//     `manage_exports` (free, local tools; anything else is refused here).
//   - Throwaway data only: one project `sweep_qa-mcpconfirm …`, removed through the app at the end (and any an
//     interrupted run left); every export goes into the run folder.
//
// Output: reports/qa/mcp/confirm-<label>-<stamp>/report.json (every check, reply and time), screenshots, app logs and the
// stand-in's request log. Waits go to the shared timing file (e2e/lib/timing.mjs), named `mcp: … [real app]`. Exit code
// 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { record } from "../../lib/timing.mjs";
import {
  cardState,
  dialogState,
  exportProcesses,
  importFiles,
  lockFile,
  nativeDialog,
  openExportDialog,
  openMenu,
  pcSays,
  place,
  pressInDialog,
  removeProjects,
  startExport,
  waitForEnd,
} from "../export/journey.mjs";
import {
  colourClip,
  decodesCleanly,
  endCardSeconds,
  partialsIn,
  probe,
  sha256,
} from "../export/media.mjs";
import { callTools, GenStandIn, say } from "../generation/standIn.mjs";
import { projectsRoot } from "../webdriver.mjs";

// This lane's own page and debugging ports, set before the MCP lane's app module reads them.
process.env.ARTDADDY_QA_MCP_PAGE_PORT = process.env.ARTDADDY_QA_CONFIRM_PAGE_PORT || "5739";
process.env.ARTDADDY_QA_MCP_CDP_PORT = process.env.ARTDADDY_QA_CONFIRM_CDP_PORT || "9739";
const {
  App,
  artdaddyProcesses,
  CDP_PORT,
  cleanEnv,
  exePath,
  PAGE_PORT,
  portHolder,
  processCommandLine,
  root,
  signInLinkTarget,
  sleep,
  startPage,
} = await import("./app.mjs");

const here = path.dirname(fileURLToPath(import.meta.url));
const IDENTIFIER = "com.artdaddy.qa.mcpconfirm";
const LINK_SCHEME = "artdaddy-qa-mcpconfirm";
const WINDOW_TITLE = "ArtDaddy QA (test): MCP export confirm";
const API_PORT = Number(process.env.ARTDADDY_QA_CONFIRM_API_PORT || 8739);
const MCP_URL = "http://127.0.0.1:19787/mcp";
const MCP_PORT = 19787;
const OURS = /^sweep_qa_mcpconfirm_/;
const QUESTION = "[data-export-question] [role=dialog]";
const PANE = 'section[aria-label="Assistant"]';
const COMPOSER = 'textarea[placeholder="Message the editor…"]';
const STOP = "⏹ Stop";
/** The figure that makes the check ask "Not enough free memory" (07-prompts.mjs does the same for the menu's export). */
const SHORT = { available_memory_bytes: 50_000_000 };
const MEMORY_QUESTION = "Not enough free memory";
/** What the caller is told first, in the words the owner agreed. */
const WAITING_WORDS = "Waiting for your confirmation in the ArtDaddy window.";
/** "At once": far inside any outside program's patience (Copilot's is 180 s), and the time the person cannot see. */
const AT_ONCE_MS = 10_000;
const GIVE_UP_MS = Number(process.env.ARTDADDY_QA_CONFIRM_GIVE_UP_S || 180) * 1000;
const LONG_MS = Number(process.env.ARTDADDY_QA_CONFIRM_LONG_S || 0) * 1000;
/** The timeline: one 30 s clip (long enough that its export is not "slow" against its length once this PC has made one). */
const CLIP_SECONDS = 30;

const argv = process.argv.slice(2);
const flagValue = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const label = (flagValue("--label") || "run").replace(/[^A-Za-z0-9_.-]/g, "-");
const filter = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--label") ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "mcp", `confirm-${label}-${stamp}`);
mkdirSync(runDir, { recursive: true });

const report = {
  lane: "e2e/desktop/mcp/exportConfirm.mjs",
  label,
  started: new Date().toISOString(),
  filter,
  machine: {
    host: os.hostname(),
    cpus: os.cpus().length,
    totalMemoryGb: Math.round(os.totalmem() / 1e9),
  },
  settings: { giveUpMs: GIVE_UP_MS, longMs: LONG_MS, atOnceMs: AT_ONCE_MS },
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
const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;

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

/** The project list's `activeProjectId`, so a run can say whether it left it as it found it (never which). */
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

/** The app keeps a delivery record per export it started, in this identity's own data folder. */
const intentsDir = () =>
  path.join(process.env.LOCALAPPDATA ?? os.homedir(), IDENTIFIER, "exports", "intents-v1");

/** Exports of an earlier run of this lane whose project went before their follow-ups ended (a run that removed its
 *  project while an export was still being delivered, as a RED run did). The app takes such an export over again at
 *  every launch and teaches its estimate the whole time since the export was asked for, so every later export of this
 *  edit reads as slow or long and an assistant's export asks first: a premise the rows here rely on. They are moved
 *  into this run's folder before the app starts, and reported. */
function setAsideLeftoverExports() {
  const dir = intentsDir();
  if (!existsSync(dir)) return [];
  const moved = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const file = path.join(dir, name);
    const intent = readJson(file, null);
    const project = String(intent?.project_dir ?? "");
    if (
      intent?.followups_done !== false ||
      !OURS.test(path.basename(project)) ||
      existsSync(project)
    )
      continue;
    const aside = path.join(runDir, "leftover-exports");
    mkdirSync(aside, { recursive: true });
    renameSync(file, path.join(aside, name));
    moved.push({
      id: intent.id ?? name,
      state: intent.state ?? null,
      project: path.basename(project),
    });
  }
  return moved;
}

const projectDir = (id) => path.join(projectsRoot(), id);
function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
const ledgerRows = (id) =>
  readJson(path.join(projectDir(id), "internals", "jobs.json"), {}).jobs ?? [];

// ---------------------------------------------------------------------------------------------------------------
// An outside agent: JSON-RPC over HTTP to the app's door, with its own request ids, its own give-up timer, and its
// Stop (`notifications/cancelled`). Nothing is sent unless `guard()` says this run's app holds the port (qa rule 7).

const ALLOWED_TOOLS = new Set(["export", "manage_exports"]);

class NotOurPort extends Error {}

class OutsideAgent {
  constructor(guard, name = "artdaddy-qa-mcpconfirm") {
    this.guard = guard;
    this.info = { name, version: "1.0.0" };
    this.id = 0;
    this.session = null;
    /** Every request and what came back, for the report (no paths beyond the run folder are ever sent). */
    this.wire = [];
  }

  async post(body, { timeoutMs = 60_000 } = {}) {
    if (!this.guard())
      throw new NotOurPort("port 19787 is not held by this run's app: nothing sent");
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.session) headers["mcp-session-id"] = this.session;
    const gaveUp = new AbortController();
    const timer = setTimeout(() => gaveUp.abort(), timeoutMs);
    const t0 = performance.now();
    const entry = { method: body.method, id: body.id ?? null, sentAt: new Date().toISOString() };
    this.wire.push(entry);
    try {
      const res = await fetch(MCP_URL, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: gaveUp.signal,
      });
      this.session = res.headers.get("mcp-session-id") ?? this.session;
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { unparsed: text.slice(0, 400) };
      }
      entry.status = res.status;
      entry.ms = Math.round(performance.now() - t0);
      return { status: res.status, json, ms: entry.ms };
    } catch (e) {
      entry.ms = Math.round(performance.now() - t0);
      if (gaveUp.signal.aborted) {
        entry.gaveUp = true;
        return { status: 0, json: null, ms: entry.ms, gaveUp: true };
      }
      entry.error = String(e?.message ?? e);
      return { status: 0, json: null, ms: entry.ms, error: entry.error };
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize() {
    const out = await this.post({
      jsonrpc: "2.0",
      id: ++this.id,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: this.info },
    });
    if (out.status === 200)
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    return out;
  }

  /** Start a tool call. Returns its request id at once (for a Stop) and its reply, which resolves with what came back:
   *  the parsed payload, or `gaveUp` when the agent stopped waiting at `timeoutMs`. */
  start(tool, args = {}, { timeoutMs = 60_000 } = {}) {
    if (!ALLOWED_TOOLS.has(tool))
      throw new Error(`refusing ${tool}: this lane calls only export and manage_exports`);
    const id = ++this.id;
    const startedAt = performance.now();
    const reply = this.post(
      { jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } },
      { timeoutMs },
    ).then((out) => {
      const result = out.json?.result;
      const text =
        result?.content?.find?.((c) => c.type === "text")?.text ?? out.json?.error?.message ?? "";
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
      return {
        ...out,
        id,
        isError: result?.isError === true,
        text,
        payload,
        at: performance.now(),
      };
    });
    return { id, startedAt, reply };
  }

  call(tool, args = {}, opts = {}) {
    return this.start(tool, args, opts).reply;
  }

  /** The agent's Stop for one of its calls (what a client sends when it cancels or times out a request). */
  cancel(requestId, reason) {
    return this.post(
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason } },
      { timeoutMs: 10_000 },
    );
  }
}

/** The rows `manage_exports list` gives for one job id (or every row), and the reply itself. */
async function listed(agent, jobId, waitSeconds = 0, timeoutMs = 90_000) {
  const r = await agent.call(
    "manage_exports",
    {
      action: "list",
      ...(jobId ? { job_id: jobId } : {}),
      ...(waitSeconds ? { wait_seconds: waitSeconds } : {}),
    },
    { timeoutMs },
  );
  const rows = Array.isArray(r.payload?.exports) ? r.payload.exports : [];
  return { reply: r, rows, row: jobId ? (rows.find((x) => x.job_id === jobId) ?? null) : null };
}

/** Follow one export with manage_exports until it ends (as an agent that waits with wait_seconds does). */
async function followToEnd(agent, jobId, ms = 300_000) {
  if (!jobId) return null;
  const end = performance.now() + ms;
  let last = null;
  while (performance.now() < end) {
    last = await listed(agent, jobId, 30, 60_000);
    if (last.row && ["done", "failed", "cancelled", "declined"].includes(last.row.state))
      return last;
    if (!last.row && last.reply.payload?.ok === false) return last;
  }
  return last;
}

// ---------------------------------------------------------------------------------------------------------------
// What the person sees and does.

const questionNow = (d) =>
  d.eval(`(() => {
    const q = document.querySelector(${JSON.stringify(QUESTION)});
    if (!q) return null;
    return {
      title: q.getAttribute('aria-label'),
      text: q.innerText.replace(/\\s+/g, ' ').trim(),
      buttons: [...q.querySelectorAll('button')].map((b) => b.innerText.trim()).filter(Boolean),
    };
  })()`);

/** The question the app holds open, whether or not it is on screen (put away, a minimized window), and when it appeared
 *  (the page's wall clock). */
const questionOpen = (d) =>
  d.eval(`import('/src/store/exportQuestionHost.ts').then(({ useExportQuestions }) => {
    const o = useExportQuestions.getState().open;
    return o ? { id: o.id, title: o.question.title, hidden: o.hidden, shownAt: o.shownAt } : null;
  })`);

async function waitQuestion(d, ms = 15_000, { title, notId } = {}) {
  const end = performance.now() + ms;
  for (;;) {
    const open = await questionOpen(d).catch(() => null);
    if (open && (!title || open.title === title) && open.id !== notId) return open;
    if (performance.now() > end) return null;
    await sleep(100);
  }
}

async function waitNoQuestion(d, ms = 5_000) {
  const end = performance.now() + ms;
  for (;;) {
    if (!(await questionOpen(d).catch(() => null))) return true;
    if (performance.now() > end) return false;
    await sleep(100);
  }
}

/** Press one of the question's buttons, as a person does (a real click on the dialog's button). */
async function answer(d, labelText) {
  await d.clickText(labelText, { sel: "[data-export-question] button" });
}

/** After Continue the app looks again, and may ask a second time (a heads-up about the time, say): a person reads it and
 *  goes on. Returns the titles of the questions answered after the first. */
async function answerFollowUps(d, firstId, ms = 4_000) {
  const more = [];
  let lastId = firstId;
  for (let i = 0; i < 4; i += 1) {
    const next = await waitQuestion(d, ms, { notId: lastId });
    if (!next) break;
    more.push(next.title);
    lastId = next.id;
    await sleep(500); // the dialog ignores an answer within 400 ms of the last one from the same place
    const on = await questionNow(d);
    const go = on?.buttons.find((b) => /^Continue/.test(b)) ?? "Continue";
    await answer(d, go);
  }
  return more;
}

/** Wait until no export encode is running (the app's ffmpeg writing to its export broker), up to `ms`. */
async function noEncode(ms = 10_000) {
  const end = performance.now() + ms;
  for (;;) {
    if ((await encodesNow()) === 0) return true;
    if (performance.now() > end) return false;
    await sleep(500);
  }
}

/** How many export encodes run now (exportProcesses' rule), asked without blocking: a timed wait must not stall on it. */
function encodesNow() {
  return new Promise((resolve) => {
    const child = spawn(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='artdaddy-ffmpeg.exe'\" | ForEach-Object { $_.CommandLine }",
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("close", () =>
      resolve(
        new Set(
          out
            .split(/\r?\n/)
            .map((l) => /ftp:\/\/export:[^@\s"]+@[\d.]+:\d+/.exec(l)?.[0])
            .filter(Boolean),
        ).size,
      ),
    );
    child.on("error", () => resolve(0));
  });
}

/** Hold the PC's figures on their way to the page (the check is still measuring) until `release()`. */
async function holdResources(d) {
  const { cdp } = d;
  const held = [];
  let seen;
  const seenOnce = new Promise((resolve) => (seen = resolve));
  d.onEvent = (m) => {
    if (m.method !== "Fetch.requestPaused") return;
    held.push(m.params.requestId);
    seen();
  };
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "*ipc.localhost/jobs_export_resources*", requestStage: "Response" }],
  });
  return {
    seen: seenOnce,
    async release() {
      for (const requestId of held.splice(0))
        await cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
      await cdp.send("Fetch.disable").catch(() => {});
      d.onEvent = null;
    },
  };
}

/** More than one listener for the page's CDP events: journey.mjs's helpers (pcSays) take the driver's one `onEvent` slot
 *  by assignment, so the slot becomes an accessor that keeps theirs and calls ours beside it. */
function eventHub(d) {
  if (d.qaHub) return d.qaHub;
  let slot = d.onEvent ?? null;
  const extra = new Set();
  Object.defineProperty(d, "onEvent", {
    configurable: true,
    get: () => (m) => {
      try {
        slot?.(m);
      } catch {
        /* theirs */
      }
      for (const f of extra) {
        try {
          f(m);
        } catch {
          /* ours: a listener never breaks the driver */
        }
      }
    },
    set: (f) => {
      slot = f;
    },
  });
  d.qaHub = { add: (f) => (extra.add(f), () => extra.delete(f)) };
  return d.qaHub;
}

/** The page's calls to the native side whose command matches `pattern`, read passively from CDP's Network events (the
 *  IPC is a request to ipc.localhost), with what each answered and how long it took: no hook in the page, nothing changed
 *  on the way. `bodies: false` keeps only the command and its times. */
async function watchIpc(d, pattern, { bodies = true } = {}) {
  const calls = [];
  const byRequest = new Map();
  const remove = eventHub(d).add((m) => {
    if (m.method === "Network.requestWillBeSent") {
      let url = m.params.request?.url ?? "";
      try {
        url = decodeURIComponent(url);
      } catch {
        /* as sent */
      }
      if (!/ipc\.localhost/.test(url) || !pattern.test(url)) return;
      const rec = {
        cmd: url.replace(/^.*ipc\.localhost\//, ""),
        at: Date.now(),
        started: m.params.timestamp,
      };
      calls.push(rec);
      byRequest.set(m.params.requestId, rec);
    } else if (m.method === "Network.loadingFinished" && byRequest.has(m.params.requestId)) {
      const rec = byRequest.get(m.params.requestId);
      rec.ms = Math.round((m.params.timestamp - rec.started) * 1000);
      if (bodies)
        d.cdp
          .send("Network.getResponseBody", { requestId: m.params.requestId })
          .then(
            (b) =>
              (rec.answer = (
                b.base64Encoded ? Buffer.from(b.body, "base64").toString("utf8") : b.body
              ).slice(0, 120)),
          )
          .catch(() => {});
    }
  });
  await d.cdp.send("Network.enable").catch(() => {});
  return {
    calls,
    async stop() {
      remove();
      await d.cdp.send("Network.disable").catch(() => {});
    },
  };
}

/** What the app's own window says about its focus right now (the check askForAttention makes before it flashes). */
const windowFocused = (d) =>
  d.eval(`(() => { const i = window.__TAURI_INTERNALS__;
    const label = i?.metadata?.currentWindow?.label ?? 'main';
    return i.invoke('plugin:window|is_focused', { label }).then((v) => v, (e) => 'error: ' + String(e)); })()`);

/** Watch Windows' taskbar for a flash of this app's windows (taskbarFlash.ps1). */
function flashWatcher(pid, seconds = 300) {
  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(here, "taskbarFlash.ps1"),
      "-ProcessId",
      String(pid),
      "-Seconds",
      String(seconds),
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  const events = [];
  let buffer = "";
  let readyResolve;
  const ready = new Promise((resolve) => (readyResolve = resolve));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const ev = JSON.parse(line);
        if (ev.ready) readyResolve(true);
        else if (ev.flash) events.push({ ...ev.flash, seenAt: performance.now() });
      } catch {
        /* not a line of ours */
      }
    }
  });
  child.on("exit", () => readyResolve(false));
  return {
    ready: Promise.race([ready, sleep(20_000).then(() => false)]),
    events,
    async firstAfter(t0, ms) {
      const end = performance.now() + ms;
      for (;;) {
        const hit = events.find((e) => e.seenAt >= t0);
        if (hit) return hit;
        if (performance.now() > end) return null;
        await sleep(100);
      }
    },
    stop() {
      try {
        child.kill();
      } catch {
        /* gone */
      }
    },
  };
}

/** The app's window: minimize it (the person is in another program), restore it (they click its taskbar button). */
function appWindow(pid, action) {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(here, "window.ps1"),
      "-ProcessId",
      String(pid),
      "-Title",
      WINDOW_TITLE,
      "-Action",
      action,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  try {
    return JSON.parse((r.stdout || "").trim().split(/\r?\n/).pop());
  } catch {
    return { ok: false, reason: `window.ps1 printed: ${(r.stdout + r.stderr).slice(0, 300)}` };
  }
}

/** The export reports the app is keeping to send (a run with the stand-in sends none): only their outcome fields. */
const outbox = (d) =>
  d.eval(`(() => { try {
      const s = JSON.parse(localStorage.getItem('artdaddy.exportReports.v1') ?? 'null');
      return (s?.reports ?? []).map((r) => ({ status: r.body?.status ?? null, reason_code: r.body?.reason_code ?? null }));
    } catch (e) { return String(e); } })()`);

const paneText = (d) => d.eval(`document.querySelector(${JSON.stringify(PANE)})?.innerText ?? ''`);
const stopShown = `[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === ${JSON.stringify(STOP)})`;

/** Type a message in the chat box and press Enter. */
async function send(d, text) {
  await d.waitFor(
    `(() => { const b = document.querySelector(${JSON.stringify(COMPOSER)}); return !!b && !b.disabled; })()`,
    30_000,
  );
  await d.click(COMPOSER);
  await d.type(text);
  await d.key("Enter");
}

/** The AI switched on as a reachable server would leave it (the one test hook; the generation lane does the same). */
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

/** File > New Project, named `sweep_qa-mcpconfirm <label>`. */
async function newProject(d, name) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(d, "File", "Close Project");
    await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
    await sleep(400);
  }
  await openMenu(d, "File", "New Project…");
  const nameBox = 'input[placeholder="Project name…"]';
  await d.waitFor(`!!document.querySelector(${JSON.stringify(nameBox)})`);
  await d.click(nameBox);
  await d.type(name);
  await d.clickText("Create", { sel: "button" });
  const id = await d.waitFor(
    "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
    120_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  return { id, name, dir: projectDir(id) };
}

/** File > Open Project…, then this run's project by its own name (no other project is ever clicked). */
async function openProjectByName(d, project) {
  await openMenu(d, "File", "Open Project…");
  await d.clickText(project.name, { sel: "button", ms: 20_000 });
  await d.waitFor(
    `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(project.id)}`,
    60_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
}

/** A delivered export: there, the timeline's length plus the end card, every frame decodable. */
function whole(file) {
  if (!existsSync(file)) return { ok: false, detail: "no file" };
  const info = probe(file);
  const decoded = decodesCleanly(file);
  const want = CLIP_SECONDS + endCardSeconds(1920, 1080);
  return {
    ok: near(info.duration, want, 0.25) && decoded.ok,
    detail: `${info.duration} s (want ${want}); ${decoded.ok ? "every frame decodes" : decoded.errors}`,
  };
}

/** The reply with what differs from run to run taken out, so two builds' replies can be compared word for word. */
function normalised(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === "job_id") out[k] = typeof v === "string" && v ? "<job id>" : v;
    else if (k === "saved_to" && typeof v === "string")
      out[k] = `<…>${path.basename(v.replaceAll("\\", "/"))}`;
    else if (k === "elapsed_s" || k === "time_left_s") out[k] = typeof v;
    else out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Scenarios. They share one project, in order; each judges the wire, the screen and the disk.

const state = {
  project: null,
  mcpFor: null,
  agent: null,
  fixtures: path.join(root, "reports", "qa", "mcp", "fixtures"),
};

/** An export over MCP while the check asks about memory: the reply, how long it took, and the question it raised. */
async function exportThatAsks(
  t,
  file,
  { timeoutMs = GIVE_UP_MS, waitForReplyMs = AT_ONCE_MS * 2 } = {},
) {
  const call = t.agent.start("export", { output_path: file }, { timeoutMs });
  const first = await Promise.race([call.reply, sleep(waitForReplyMs).then(() => null)]);
  const ms = first ? first.at - call.startedAt : null;
  const p = first?.payload ?? null;
  t.note(
    `the export call answered ${first ? `in ${Math.round(ms)} ms: ${brief(first.text, 700)}` : `nothing within ${waitForReplyMs / 1000} s`}`,
  );
  if (first) t.time("mcp: export answered while it waits on the person [real app]", ms);
  t.check(
    "the export call is answered at once (it does not wait for the person)",
    !!first && ms <= AT_ONCE_MS && first.status === 200,
    first
      ? `${Math.round(ms)} ms, HTTP ${first.status}`
      : `no answer within ${waitForReplyMs / 1000} s`,
  );
  t.check(
    "the answer says it waits on the person, with a job id, the file and the question",
    p?.ok === true &&
      p?.status === "awaiting_confirmation" &&
      typeof p?.job_id === "string" &&
      p.job_id.length > 0 &&
      typeof p?.saved_to === "string" &&
      path.basename(p.saved_to.replaceAll("\\", "/")) === path.basename(file) &&
      p?.question === MEMORY_QUESTION,
    brief(p, 400),
  );
  t.check(
    `its note opens with "${WAITING_WORDS}" and tells the agent not to export again and to follow it with manage_exports`,
    typeof p?.note === "string" &&
      p.note.startsWith(WAITING_WORDS) &&
      /Do not call export again/.test(p.note) &&
      /manage_exports/.test(p.note),
    brief(p?.note, 300),
  );
  return { call, first, payload: p, jobId: typeof p?.job_id === "string" ? p.job_id : null };
}

const scenarios = [
  {
    name: "calibrate",
    needsMcp: false,
    what: "the person exports once from File > Export Video, so this PC knows how long this edit takes (setup)",
    async run(t) {
      const file = path.join(t.out, "from the menu.mp4");
      await openExportDialog(t.d);
      const { savedAt } = await startExport(t.d, t.app.pid, file);
      const end = await waitForEnd(t.d, { ms: 300_000 });
      t.time(
        "mcp lane: menu export of the 30 s edit, Save to done [real app]",
        performance.now() - savedAt,
      );
      await pressInDialog(t.d, "Close").catch(() => {});
      t.check(
        "the menu's export is delivered",
        end.status === "Done" && whole(file).ok,
        `${end.status}; ${whole(file).detail}`,
      );
    },
  },
  {
    name: "no-question",
    needs: "calibrate",
    what: "J5: an outside agent exports when nothing needs asking: answered as before, the file delivered",
    async run(t) {
      const file = path.join(t.out, "no question.mp4");
      let asked = null;
      let watching = true;
      // A question here means the premise failed (the PC's estimate called the export slow): it is recorded and
      // answered Cancel, so the call and the run do not wait on it.
      const watcher = (async () => {
        while (watching) {
          const q = await questionOpen(t.d).catch(() => null);
          if (q && !asked) {
            asked = q.title;
            await sleep(800);
            await answer(t.d, "Cancel").catch(() => {});
          }
          await sleep(100);
        }
      })();
      const ipc = await watchIpc(t.d, /./, { bodies: false });
      const r = await t.agent.call("export", { output_path: file }, { timeoutMs: GIVE_UP_MS });
      await sleep(300);
      await ipc.stop();
      t.time("mcp: export answered when nothing is asked [real app]", r.ms);
      // What the page asked the native side while the call was answered: which step a slow answer spent its time in.
      const slow = ipc.calls
        .filter((c) => (c.ms ?? 0) >= 200)
        .map((c) => `${c.cmd.slice(0, 60)} ${c.ms} ms`);
      t.result.nativeCallsDuringReply = { count: ipc.calls.length, slowest: slow.slice(0, 12) };
      t.note(
        `native calls while answering: ${ipc.calls.length}; 200 ms or more: ${slow.length ? slow.join("; ") : "none"}`,
      );
      t.note(`reply: ${brief(r.text, 600)}`);
      t.result.reply = normalised(r.payload);
      t.result.replyKeys = r.payload ? Object.keys(r.payload).sort() : null;
      const p = r.payload;
      t.check(
        "answered with the export started (exporting or queued), its job id and the file",
        p?.ok === true &&
          ["exporting", "queued"].includes(p?.status) &&
          typeof p?.job_id === "string",
        brief(p, 300),
      );
      t.check(
        "nothing in the answer about a question",
        p && !("question" in p) && !/Waiting for your confirmation/.test(String(p.note ?? "")),
        brief(p, 300),
      );
      const end = await followToEnd(t.agent, p?.job_id, 300_000);
      t.check(
        "manage_exports says done under the same job id",
        end?.row?.state === "done",
        brief(end?.row, 300),
      );
      const w = whole(file);
      t.check("the file is delivered whole", w.ok, w.detail);
      t.note(`answered in ${Math.round(r.ms)} ms`);
      // The same again: what a first call costs (modules, caches) shows apart from the steady answer.
      const file2 = path.join(t.out, "no question again.mp4");
      const r2 = await t.agent.call("export", { output_path: file2 }, { timeoutMs: GIVE_UP_MS });
      t.time("mcp: export answered when nothing is asked, a second time [real app]", r2.ms);
      t.result.replyAgain = normalised(r2.payload);
      t.note(`the second answered in ${Math.round(r2.ms)} ms`);
      t.check(
        "a second export is answered the same way",
        r2.payload?.ok === true && ["exporting", "queued"].includes(r2.payload?.status),
        brief(r2.payload, 200),
      );
      const end2 = await followToEnd(t.agent, r2.payload?.job_id, 300_000);
      t.check("and delivered", end2?.row?.state === "done" && whole(file2).ok, whole(file2).detail);
      watching = false;
      await watcher;
      t.check("no question was asked", asked === null, asked ?? "");
    },
  },
  {
    name: "cancel-during-check",
    what: "J5 (unchanged): the agent stops its call while the check is still measuring: the export is cancelled, nothing is asked or written",
    async run(t) {
      const file = path.join(t.out, "stopped while checking.mp4");
      const hold = await holdResources(t.d);
      let reply = null;
      try {
        const call = t.agent.start("export", { output_path: file }, { timeoutMs: 60_000 });
        const seen = await Promise.race([
          hold.seen.then(() => true),
          sleep(30_000).then(() => false),
        ]);
        t.check("the check is measuring the PC (its answer held)", seen);
        await t.agent.cancel(call.id, "QA: the person stopped it in their agent");
        reply = await Promise.race([call.reply, sleep(15_000).then(() => null)]);
        t.note(`the call then answered: ${reply ? brief(reply.text, 300) : "nothing within 15 s"}`);
        t.check(
          "the call is answered as cancelled",
          !!reply && (reply.isError || reply.payload?.ok === false),
          reply ? brief(reply.text, 200) : "no answer",
        );
      } finally {
        await hold.release();
      }
      const asked = await waitQuestion(t.d, 6_000);
      t.check("no question is asked once the check finishes", asked === null, asked?.title ?? "");
      if (asked) {
        await sleep(500);
        await answer(t.d, "Cancel").catch(() => {});
      }
      t.check("nothing is encoded", await noEncode(5_000));
      t.check(
        "nothing is written",
        !existsSync(file) && partialsIn(t.out).length === 0,
        partialsIn(t.out).join(", "),
      );
      const all = await listed(t.agent);
      const mine = all.rows.filter(
        (r) => path.basename(String(r.filename ?? "")) === path.basename(file),
      );
      t.note(`manage_exports list has for it: ${brief(mine, 300)}`);
      t.check(
        "manage_exports lists nothing running, queued or waiting for it",
        mine.every((r) => !["running", "queued", "awaiting_confirmation"].includes(r.state)),
        brief(mine, 300),
      );
    },
  },
  {
    name: "continue",
    what: "J1: the check asks; the call is answered at once; the taskbar flashes; list shows the wait; the person frees memory and presses Continue; the same job id delivers the file",
    async run(t) {
      const file = path.join(t.out, "after continue.mp4");
      const undo = await pcSays(t.d, SHORT);
      let flash = null;
      let ipc = null;
      let restored = false;
      try {
        ipc = await watchIpc(t.d, /plugin:window\|(request_user_attention|is_focused)/);
        const min = appWindow(t.app.pid, "minimize");
        const focused = await windowFocused(t.d).catch((e) => `error: ${e.message}`);
        t.note(`after minimizing, the window says focused: ${focused}`);
        t.check(
          "the app's window is minimized and has lost the focus (the person is in another program)",
          min.ok && min.minimized && focused === false,
          `${brief(min)}; focused ${focused}`,
        );
        flash = flashWatcher(t.app.pid, 600);
        t.check("the taskbar watcher is listening", await flash.ready);
        const asked = await exportThatAsks(t, file);
        const q = await waitQuestion(t.d, 15_000, { title: MEMORY_QUESTION });
        t.check("the question is open in the app's window", !!q, q ? q.title : "none");
        if (asked.first && q?.shownAt) {
          const replyWall = Date.now() - (performance.now() - asked.first.at);
          t.note(
            `the reply reached the agent ${Math.round(replyWall - q.shownAt)} ms after the question appeared (wall clocks)`,
          );
        }
        const flashed = await flash.firstAfter(asked.call.startedAt, 15_000);
        t.check(
          "Windows flashes the app's taskbar button (HSHELL_FLASH for its window)",
          !!flashed,
          flashed ? `${flashed.title} at ${flashed.at}` : "no flash within 15 s of the call",
        );
        if (flashed && q?.shownAt)
          t.time(
            "mcp: the question to the taskbar flash [real app]",
            Math.max(0, Date.parse(flashed.at) - q.shownAt),
          );
        const calls = ipc.calls
          .filter((c) => !q?.shownAt || c.at >= q.shownAt - 1_000)
          .map((c) => ({ ...c, at: new Date(c.at).toISOString() }));
        t.note(`the page's window calls around the question: ${brief(calls, 500)}`);
        t.check(
          "the app asked Windows for the person's attention when the question appeared",
          calls.some((c) => /request_user_attention/.test(c.cmd)),
          brief(calls, 300),
        );
        t.check(
          "nothing is encoded or written while it waits",
          (await encodesNow()) === 0 && !existsSync(file),
        );
        if (asked.jobId) {
          const l = await listed(t.agent, asked.jobId);
          t.note(`manage_exports list while it waits: ${brief(l.reply.text, 500)}`);
          t.check(
            "manage_exports lists it as awaiting_confirmation, with the question and how long it has waited",
            l.row?.state === "awaiting_confirmation" &&
              l.row?.question === MEMORY_QUESTION &&
              typeof l.row?.elapsed_s === "number",
            brief(l.row, 300),
          );
        }
        // The person sees the flashing button and comes back to the window.
        const back = appWindow(t.app.pid, "restore");
        restored = true;
        t.check("the window is back on screen", back.ok && !back.minimized, brief(back));
        const shown = await questionNow(t.d);
        t.note(`the question on screen: ${brief(shown, 500)}`);
        await t.d.screenshot(path.join(t.out, "question-on-screen.png")).catch(() => {});
        t.check(
          "the question on screen offers Cancel and Continue",
          !!shown && ["Cancel", "Continue"].every((b) => shown.buttons.includes(b)),
          brief(shown?.buttons),
        );
        // The agent waits on it, as its note told it to; the person frees memory and presses Continue.
        const waiting = asked.jobId
          ? t.agent.start(
              "manage_exports",
              { action: "list", job_id: asked.jobId, wait_seconds: 60 },
              { timeoutMs: 90_000 },
            )
          : null;
        await undo();
        await sleep(1_500);
        const c0 = performance.now();
        await answer(t.d, "Continue");
        let encodeAt = null;
        const encodeWatch = (async () => {
          const until = performance.now() + 120_000;
          while (encodeAt === null && performance.now() < until) {
            if ((await encodesNow()) > 0) encodeAt = performance.now();
            else await sleep(250);
          }
        })();
        const more = await answerFollowUps(t.d, q?.id);
        if (more.length) t.note(`after Continue it asked again: ${more.join("; ")}`);
        if (waiting) {
          const w = await waiting.reply;
          t.note(
            `the agent's wait (wait_seconds 60) answered after ${Math.round(w.at - c0)} ms from Continue: ${brief(w.text, 400)}`,
          );
        }
        // A build that holds the call until the person answers gives its job id only now.
        const late = asked.first
          ? null
          : await Promise.race([asked.call.reply, sleep(30_000).then(() => null)]);
        if (late)
          t.note(
            `the call answered only after Continue, ${Math.round(late.at - c0)} ms later: ${brief(late.text, 300)}`,
          );
        const jobId = asked.jobId ?? late?.payload?.job_id ?? null;
        const end = await followToEnd(t.agent, jobId);
        t.time("mcp: Continue to the file delivered [real app]", performance.now() - c0);
        await encodeWatch;
        if (encodeAt !== null)
          t.time("mcp: Continue to the encode running [real app]", encodeAt - c0);
        t.note(
          `the encode started ${encodeAt === null ? "(not seen)" : `${Math.round(encodeAt - c0)} ms`} after Continue`,
        );
        t.check(
          "manage_exports says done under the job id the call was answered with",
          !!asked.jobId && end?.row?.state === "done" && end.row.job_id === asked.jobId,
          brief(end?.row, 300),
        );
        const w = whole(file);
        t.check("the file is delivered whole", w.ok, w.detail);
        t.check(
          "no partial file is left",
          partialsIn(t.out).length === 0,
          partialsIn(t.out).join(", "),
        );
        const ledger = jobId ? ledgerRows(t.project.id).find((j) => j.id === jobId) : null;
        t.note(`the project's job ledger row for it: ${brief(ledger, 300)}`);
        t.check(
          "the project's job ledger keeps the export under the id the agent holds",
          !!ledger,
          brief(ledger, 200),
        );
      } finally {
        await undo();
        flash?.stop();
        await ipc?.stop();
        if (!restored) appWindow(t.app.pid, "restore");
        // The call may still be open on a build where it waits for the person: answer it so nothing is left behind.
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "decline-cancel",
    what: "J2: the person presses Cancel: declined; nothing written; the file already there untouched; the agent's wait answers at once",
    async run(t) {
      const file = path.join(t.out, "keep me.mp4");
      copyFileSync(colourClip(state.fixtures, { colour: "red", seconds: 3 }), file);
      const before = await sha256(file);
      const undo = await pcSays(t.d, SHORT);
      try {
        const asked = await exportThatAsks(t, file);
        const q = await waitQuestion(t.d, 15_000, { title: MEMORY_QUESTION });
        t.check("the question is open", !!q);
        const waiting = asked.jobId
          ? t.agent.start(
              "manage_exports",
              { action: "list", job_id: asked.jobId, wait_seconds: 60 },
              { timeoutMs: 90_000 },
            )
          : null;
        await sleep(1_500);
        const c0 = performance.now();
        await answer(t.d, "Cancel");
        t.check("the question goes away", await waitNoQuestion(t.d, 3_000));
        if (waiting) {
          const w = await waiting.reply;
          const ms = w.at - c0;
          const row = (w.payload?.exports ?? []).find((x) => x.job_id === asked.jobId);
          t.time("mcp: Cancel to the agent's wait answered declined [real app]", ms);
          t.check(
            "the agent's wait answers on the person's answer, with declined",
            row?.state === "declined" && ms < 5_000,
            `${Math.round(ms)} ms; ${brief(row, 300)}`,
          );
        }
        if (asked.jobId) {
          const c = await t.agent.call("manage_exports", { action: "cancel", job_id: asked.jobId });
          t.note(`manage_exports cancel after it: ${brief(c.text, 300)}`);
          t.check(
            "a cancel after it says it was declined and that there is nothing to cancel",
            c.payload?.cancelled === false && c.payload?.state === "declined",
            brief(c.payload, 300),
          );
        }
        t.check("nothing is encoded", await noEncode(3_000));
        t.check(
          "the file already at the destination is untouched",
          (await sha256(file)) === before,
        );
        t.check(
          "no partial file is left",
          partialsIn(t.out).length === 0,
          partialsIn(t.out).join(", "),
        );
        t.note(`reports kept to send: ${brief(await outbox(t.d), 400)}`);
      } finally {
        await undo();
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "decline-escape",
    what: "J2: the person presses Escape: declined, nothing written",
    async run(t) {
      const file = path.join(t.out, "escape.mp4");
      const undo = await pcSays(t.d, SHORT);
      try {
        const asked = await exportThatAsks(t, file);
        const q = await waitQuestion(t.d, 15_000, { title: MEMORY_QUESTION });
        t.check("the question is open", !!q);
        await sleep(800);
        await t.d.key("Escape");
        t.check("Escape puts the question away", await waitNoQuestion(t.d, 3_000));
        if (asked.jobId) {
          const l = await listed(t.agent, asked.jobId);
          t.check(
            "manage_exports lists it as declined",
            l.row?.state === "declined",
            brief(l.row, 300),
          );
        }
        t.check(
          "nothing is encoded or written",
          (await noEncode(3_000)) && !existsSync(file) && partialsIn(t.out).length === 0,
        );
      } finally {
        await undo();
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "manage-cancel",
    what: "J4: while it waits, the agent cancels it with manage_exports: the question goes away and nothing is written",
    async run(t) {
      const file = path.join(t.out, "cancelled by the agent.mp4");
      const undo = await pcSays(t.d, SHORT);
      try {
        const asked = await exportThatAsks(t, file);
        const q = await waitQuestion(t.d, 15_000, { title: MEMORY_QUESTION });
        t.check("the question is open", !!q);
        if (!asked.jobId) {
          t.check("the agent has a job id to cancel", false, "the call gave none");
          return;
        }
        const c0 = performance.now();
        const c = await t.agent.call("manage_exports", { action: "cancel", job_id: asked.jobId });
        t.note(`manage_exports cancel: ${brief(c.text, 300)}`);
        t.check(
          "manage_exports cancel answers cancelled",
          c.payload?.ok === true && c.payload?.cancelled === true,
          brief(c.payload, 300),
        );
        const gone = await waitNoQuestion(t.d, 3_000);
        t.time(
          "mcp: manage_exports cancel to the question gone [real app]",
          performance.now() - c0,
        );
        t.check("the question goes away", gone);
        const l = await listed(t.agent, asked.jobId);
        t.check(
          "manage_exports lists it as cancelled",
          l.row?.state === "cancelled",
          brief(l.row, 300),
        );
        const again = await t.agent.call("manage_exports", {
          action: "cancel",
          job_id: asked.jobId,
        });
        t.check(
          "a second cancel says it was already cancelled",
          again.payload?.cancelled === false && again.payload?.state === "cancelled",
          brief(again.payload, 300),
        );
        t.check(
          "nothing is encoded or written",
          (await noEncode(3_000)) && !existsSync(file) && partialsIn(t.out).length === 0,
        );
      } finally {
        await undo();
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "separate-files",
    what: "J1 for separate files (clip_ids into a folder): answered at once with `exports`, each with the job id it starts under; Continue delivers it",
    async run(t) {
      const doc = readJson(path.join(projectDir(t.project.id), "internals", "timeline.json"), {});
      const clipIds = (doc.tracks ?? [])
        .flatMap((track) => (track.clips ?? []).map((c) => c.id))
        .filter(Boolean);
      t.check("the timeline has a clip to export on its own", clipIds.length >= 1, brief(clipIds));
      if (!clipIds.length) return;
      const folder = path.join(t.out, "clips");
      const undo = await pcSays(t.d, SHORT);
      try {
        const call = t.agent.start(
          "export",
          { clip_ids: [clipIds[0]], output_dir: folder },
          { timeoutMs: GIVE_UP_MS },
        );
        const first = await Promise.race([call.reply, sleep(AT_ONCE_MS * 2).then(() => null)]);
        const p = first?.payload ?? null;
        t.note(
          `the call answered ${first ? `in ${Math.round(first.at - call.startedAt)} ms: ${brief(first.text, 500)}` : "nothing within 20 s"}`,
        );
        t.check("answered at once", !!first && first.at - call.startedAt <= AT_ONCE_MS);
        const rows = Array.isArray(p?.exports) ? p.exports : [];
        t.check(
          "the answer lists the file under `exports`, with its job id, and waits on the person",
          p?.ok === true &&
            p?.status === "awaiting_confirmation" &&
            rows.length === 1 &&
            typeof rows[0]?.job_id === "string" &&
            !("job_id" in p) &&
            typeof p?.note === "string" &&
            p.note.startsWith(WAITING_WORDS),
          brief(p, 400),
        );
        const q = await waitQuestion(t.d, 15_000, { title: MEMORY_QUESTION });
        t.check("the question is open", !!q);
        const jobId = rows[0]?.job_id ?? null;
        if (jobId) {
          const l = await listed(t.agent, jobId);
          t.check(
            "manage_exports lists that job id as awaiting_confirmation",
            l.row?.state === "awaiting_confirmation",
            brief(l.row, 300),
          );
        }
        await undo();
        await sleep(1_000);
        await answer(t.d, "Continue");
        await answerFollowUps(t.d, q?.id);
        const late = first
          ? null
          : await Promise.race([call.reply, sleep(30_000).then(() => null)]);
        const id =
          jobId ?? (Array.isArray(late?.payload?.exports) ? late.payload.exports[0]?.job_id : null);
        const end = await followToEnd(t.agent, id);
        t.check(
          "it is done under the job id the call was answered with",
          !!jobId && end?.row?.state === "done" && end.row.job_id === jobId,
          brief(end?.row, 300),
        );
        const files = existsSync(folder)
          ? readdirSync(folder).filter((f) => f.endsWith(".mp4"))
          : [];
        const info = files.length === 1 ? probe(path.join(folder, files[0])) : null;
        t.check(
          "one file is delivered in the folder, the clip's length (no end card)",
          !!info && near(info.duration, CLIP_SECONDS, 0.25),
          info ? `${files[0]}: ${info.duration} s` : brief(files),
        );
      } finally {
        await undo();
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "second-export-while-waiting",
    what: "an agent that exports again while the first waits (its note says not to): both answered at once; the person answers one question after the other; both delivered",
    async run(t) {
      const fileA = path.join(t.out, "first.mp4");
      const fileB = path.join(t.out, "second.mp4");
      const undo = await pcSays(t.d, SHORT);
      try {
        const a = await exportThatAsks(t, fileA);
        const qa = await waitQuestion(t.d, 15_000, { title: MEMORY_QUESTION });
        const callB = t.agent.start("export", { output_path: fileB }, { timeoutMs: GIVE_UP_MS });
        const b = await Promise.race([callB.reply, sleep(AT_ONCE_MS * 2).then(() => null)]);
        t.note(
          `the second call answered ${b ? `in ${Math.round(b.at - callB.startedAt)} ms: ${brief(b.text, 400)}` : "nothing within 20 s"}`,
        );
        t.check(
          "the second call is answered at once too, waiting on the person",
          !!b && b.payload?.status === "awaiting_confirmation" && b.payload?.job_id !== a.jobId,
          brief(b?.payload, 300),
        );
        const both = await listed(t.agent);
        const waitingNow = both.rows
          .filter((r) => r.state === "awaiting_confirmation")
          .map((r) => r.job_id);
        t.check(
          "manage_exports lists both as awaiting_confirmation",
          !!a.jobId && waitingNow.includes(a.jobId) && waitingNow.includes(b?.payload?.job_id),
          brief(waitingNow),
        );
        const shown = await questionNow(t.d);
        t.check(
          "one question is on screen at a time",
          !!shown && !!qa && (await questionOpen(t.d))?.id === qa.id,
          brief(shown?.title),
        );
        await undo();
        await sleep(1_000);
        await answer(t.d, "Continue");
        const more = await answerFollowUps(t.d, qa?.id, 8_000);
        t.note(
          `after the first Continue the person was asked: ${more.length ? more.join("; ") : "nothing more"}`,
        );
        t.check(
          "the second question comes once the first is answered",
          more.length >= 1,
          brief(more),
        );
        const endA = await followToEnd(t.agent, a.jobId);
        const endB = await followToEnd(t.agent, b?.payload?.job_id);
        t.check(
          "both are done under their own job ids",
          endA?.row?.state === "done" && endB?.row?.state === "done",
          `${brief(endA?.row, 150)} / ${brief(endB?.row, 150)}`,
        );
        t.check(
          "both files are delivered whole",
          whole(fileA).ok && whole(fileB).ok,
          `${whole(fileA).detail} / ${whole(fileB).detail}`,
        );
      } finally {
        await undo();
        for (let i = 0; i < 3; i += 1)
          if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "client-gives-up",
    what: `J3: the outside program stops its call (at once, and again when its own ${GIVE_UP_MS / 1000} s run out, as the reported one did): the question stays; Continue renders`,
    async run(t) {
      const file = path.join(t.out, "after the client gave up.mp4");
      const undo = await pcSays(t.d, SHORT);
      try {
        const asked = await exportThatAsks(t, file, { timeoutMs: GIVE_UP_MS });
        const q = await waitQuestion(t.d, 15_000, { title: MEMORY_QUESTION });
        t.check("the question is open", !!q);
        if (asked.first) {
          // A client that cancels the call it just had answered (its own Stop, a clean-up of finished requests).
          await t.agent.cancel(asked.call.id, "QA: the client stopped its call");
          await sleep(3_000);
          t.check(
            "the question stays after the client cancels its answered call",
            !!(await questionOpen(t.d)),
          );
        }
        // The reported client: when its own time runs out it gives up on its call and cancels it, whatever it has heard.
        const wait = asked.call.startedAt + GIVE_UP_MS - performance.now();
        if (wait > 0) await sleep(wait);
        await t.agent.cancel(asked.call.id, `QA: timed out after ${GIVE_UP_MS / 1000} s`);
        const after = asked.first ? null : await asked.call.reply;
        if (after)
          t.note(
            `the call, given up at ${GIVE_UP_MS / 1000} s: ${after.gaveUp ? "no answer by then" : brief(after.text, 200)}`,
          );
        await sleep(3_000);
        const still = await questionOpen(t.d);
        t.check(
          `the question is still open ${GIVE_UP_MS / 1000} s after the call, after the client gave up and cancelled it`,
          !!still,
          still?.title ?? "gone",
        );
        if (asked.jobId) {
          const l = await listed(t.agent, asked.jobId);
          t.check(
            "manage_exports still lists it as awaiting_confirmation",
            l.row?.state === "awaiting_confirmation",
            brief(l.row, 300),
          );
          t.note(`elapsed_s then: ${l.row?.elapsed_s}`);
        }
        if (LONG_MS > GIVE_UP_MS && still) {
          const more = asked.call.startedAt + LONG_MS - performance.now();
          if (more > 0) await sleep(more);
          const later = await questionOpen(t.d);
          t.check(
            `the question is still open ${LONG_MS / 1000} s after the call (no time limit)`,
            !!later,
            later?.title ?? "gone",
          );
        }
        if (!still) {
          t.check("Continue renders it", false, "no question left to answer");
          return;
        }
        await undo();
        await sleep(1_000);
        const c0 = performance.now();
        await answer(t.d, "Continue");
        const more = await answerFollowUps(t.d, still.id);
        if (more.length) t.note(`after Continue it asked again: ${more.join("; ")}`);
        const end = asked.jobId ? await followToEnd(t.agent, asked.jobId) : null;
        t.time(
          "mcp: Continue to the file delivered, after the client gave up [real app]",
          performance.now() - c0,
        );
        t.check(
          "Continue renders it under the same job id",
          end?.row?.state === "done" && end.row.job_id === asked.jobId,
          brief(end?.row, 300),
        );
        const w = whole(file);
        t.check("the file is delivered whole", w.ok, w.detail);
      } finally {
        await undo();
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "in-app-stop",
    needsMcp: false,
    what: "J6 (unchanged): the in-app assistant's export asks; its turn waits; the person puts the question in the chat and presses Stop: the question goes, nothing is written",
    async run(t) {
      const file = path.join(t.out, "in app.mp4");
      const roundsBefore = t.standIn.rounds.length;
      t.standIn.script(
        callTools([{ name: "export", arguments: { output_path: file } }], "I'll export it now."),
        say("Stopped."),
      );
      const undo = await pcSays(t.d, SHORT);
      try {
        await send(t.d, "Export the video");
        const q = await waitQuestion(t.d, 60_000, { title: MEMORY_QUESTION });
        t.check(
          "the assistant's export asks the person",
          !!q,
          q?.title ?? "no question within 60 s",
        );
        if (!q) return;
        await sleep(3_000);
        t.check(
          "its turn is still running while the question is open (Stop is shown)",
          !!(await t.d.eval(stopShown)),
        );
        t.check(
          "no reply went back to the model while it waits",
          t.standIn.rounds.length === roundsBefore + 1,
          `${t.standIn.rounds.length - roundsBefore} round(s)`,
        );
        // The question covers the window: the person puts it in the chat to reach Stop.
        const putAway = (await questionNow(t.d))?.buttons.includes("Answer in chat");
        t.check("the question can be put in the chat", !!putAway);
        if (putAway) {
          await answer(t.d, "Answer in chat");
          await t.d
            .waitFor(`!document.querySelector(${JSON.stringify(QUESTION)})`, 5_000)
            .catch(() => {});
          const card = await t.d.eval(
            `document.querySelector('[aria-label="export question"]')?.innerText?.replace(/\\s+/g, ' ') ?? null`,
          );
          t.check(
            "the card above the chat box carries the question",
            !!card && card.includes(MEMORY_QUESTION),
            brief(card, 200),
          );
          await t.d.screenshot(path.join(t.out, "question-in-chat.png")).catch(() => {});
        }
        const s0 = performance.now();
        await t.d.clickText(STOP, { sel: "button" });
        const gone = await waitNoQuestion(t.d, 5_000);
        t.time("in-app: Stop to the export question gone [real app]", performance.now() - s0);
        t.check("Stop puts the question away", gone);
        await t.d.waitFor(`!(${stopShown})`, 30_000).catch(() => {});
        t.check("the turn ends", !(await t.d.eval(stopShown)));
        t.check(
          "nothing is encoded or written",
          (await noEncode(3_000)) && !existsSync(file) && partialsIn(t.out).length === 0,
        );
        const pane = await paneText(t.d);
        t.note(`the chat's last words: ${brief(pane.slice(-400), 400)}`);
      } finally {
        await undo();
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "menu-asks",
    needsMcp: false,
    what: "J6 (unchanged): the Export menu's export asks about memory; the person frees memory and presses Continue; the file is delivered",
    async run(t) {
      const file = path.join(t.out, "menu asks.mp4");
      await openExportDialog(t.d);
      const undo = await pcSays(t.d, SHORT);
      try {
        const { savedAt } = await startExport(t.d, t.app.pid, file);
        const q = await waitQuestion(t.d, 20_000, { title: MEMORY_QUESTION });
        t.check(
          "the menu's export asks the person before it starts",
          !!q,
          q?.title ?? "no question",
        );
        if (q)
          t.time(
            "export menu: Save to the memory question [real app]",
            performance.now() - savedAt,
          );
        if (!q) return;
        t.check(
          "nothing is encoded or written while it asks",
          (await encodesNow()) === 0 && !existsSync(file),
        );
        await undo();
        await sleep(800);
        const c0 = performance.now();
        await answer(t.d, "Continue");
        await answerFollowUps(t.d, q.id);
        const end = await waitForEnd(t.d, { ms: 300_000 });
        t.time("export menu: Continue to Done [real app]", performance.now() - c0);
        const w = whole(file);
        t.check(
          "Continue exports it: the dialog says Done and the file is whole",
          end.status === "Done" && w.ok,
          `${end.status}; ${w.detail}`,
        );
        await pressInDialog(t.d, "Close").catch(() => {});
      } finally {
        await undo();
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
        const s = await dialogState(t.d);
        if (s.open) {
          // An export the dialog is still running (one that asked nothing) ends before the next row starts.
          if (s.status && !["Done", "Failed", "Cancelled"].includes(s.status))
            await waitForEnd(t.d, { ms: 120_000 }).catch(() => {});
          await pressInDialog(t.d, "Close").catch(() => {});
        }
      }
    },
  },
  {
    name: "try-again",
    needs: "calibrate",
    what: "J6 (unchanged): an MCP export fails (its file held open by another program); the card's Try again asks the person in the window as before, and delivers it",
    async run(t) {
      const name = "try again.mp4";
      const file = path.join(t.out, name);
      copyFileSync(colourClip(state.fixtures, { colour: "red", seconds: 3 }), file);
      const r = await t.agent.call("export", { output_path: file }, { timeoutMs: GIVE_UP_MS });
      t.check(
        "the agent's export starts",
        r.payload?.ok === true && ["exporting", "queued"].includes(r.payload?.status),
        brief(r.payload, 200),
      );
      // Another program opens the old video while it renders and will not share it (a player, a sync client).
      const lock = await lockFile(file);
      let end;
      try {
        end = await followToEnd(t.agent, r.payload?.job_id, 180_000);
      } finally {
        lock.release();
      }
      t.check(
        "with its file held open, it fails",
        end?.row?.state === "failed",
        brief(end?.row, 300),
      );
      const card = await cardState(t.d);
      t.check(
        "the card above the chat offers Try again for it",
        !!card?.tryAgain.includes(`try again ${name}`),
        card?.text ?? "no card",
      );
      if (!card?.tryAgain.includes(`try again ${name}`)) return;
      const undo = await pcSays(t.d, SHORT);
      try {
        const r0 = performance.now();
        await t.d.click(`button[aria-label="try again ${name}"]`);
        const q = await waitQuestion(t.d, 20_000, { title: MEMORY_QUESTION });
        t.check(
          "Try again asks the person in the window, as before",
          !!q,
          q?.title ?? "no question",
        );
        if (!q) return;
        await undo();
        await sleep(800);
        await answer(t.d, "Continue");
        await answerFollowUps(t.d, q.id);
        const until = performance.now() + 180_000;
        let said = "";
        // The card's own line for this file ("Exported “try again.mp4”"): another export's good news can share the card.
        while (performance.now() < until) {
          said = (await cardState(t.d))?.text ?? "";
          if (said.includes(`Exported “${name}”`)) break;
          await sleep(300);
        }
        t.time("export card: Try again to the file delivered [real app]", performance.now() - r0);
        const w = whole(file);
        t.check("Try again delivers the file", w.ok, `${w.detail}; the card: ${brief(said, 200)}`);
        const all = await listed(t.agent);
        t.note(
          `manage_exports list then: ${brief(
            all.rows.filter((x) => x.filename === name),
            400,
          )}`,
        );
      } finally {
        await undo();
        if (await waitQuestion(t.d, 500)) await answer(t.d, "Cancel").catch(() => {});
      }
    },
  },
  {
    name: "restart-while-waiting",
    what: "J7: the person closes the app with its X while the question waits, and starts it again: what it shows, and what manage_exports says of the job",
    async run(t) {
      const file = path.join(t.out, "closed while waiting.mp4");
      const undo = await pcSays(t.d, SHORT);
      let asked;
      try {
        asked = await exportThatAsks(t, file);
        const q = await waitQuestion(t.d, 15_000, { title: MEMORY_QUESTION });
        t.check("the question is open", !!q);
      } finally {
        await undo();
      }
      const oldPid = t.app.pid;
      const q0 = performance.now();
      const closed = nativeDialog(oldPid, ["-Kind", "close"]);
      t.note(`the window's X: ${brief(closed)}`);
      // Most closes end on their own; only one that is still up after a moment is looked at for a question.
      let end = performance.now() + 4_000;
      while (t.app.running() && performance.now() < end) await sleep(100);
      if (t.app.running()) {
        const quitQuestion = nativeDialog(oldPid, [
          "-Kind",
          "message",
          "-Title",
          "ArtDaddy",
          "-Button",
          "OK",
          "-TimeoutMs",
          "6000",
        ]);
        t.note(
          `a quit question: ${quitQuestion.ok ? `"${quitQuestion.text}", answered OK` : "none"}`,
        );
      } else t.note("no quit question: the app closed by itself");
      end = performance.now() + 30_000;
      while (t.app.running() && performance.now() < end) await sleep(100);
      const exited = !t.app.running();
      t.check("the app closes", exited, exited ? "" : "still running 30 s after the X");
      if (exited)
        t.time(
          "app: close with an MCP export waiting on the person, to exit [real app]",
          performance.now() - q0,
        );
      if (!exited) t.app.kill();
      if (asked && !asked.first) {
        const r = await Promise.race([asked.call.reply, sleep(5_000).then(() => null)]);
        t.note(
          `the waiting call, after the close: ${r ? (r.error ?? brief(r.text, 200)) : "still nothing"}`,
        );
      }
      t.check(
        "nothing was encoded or written",
        (await noEncode(3_000)) && !existsSync(file) && partialsIn(t.out).length === 0,
      );

      const start = await t.app.launch("after closing with an MCP export waiting");
      t.time("app: launch to the menu after closing with an export waiting [real app]", start.ms);
      state.mcpFor = portHolder() === t.app.pid ? t.app.pid : null;
      t.check(
        "the new copy holds the MCP port",
        state.mcpFor === t.app.pid,
        `holder ${portHolder()}, app ${t.app.pid}`,
      );
      await unlockAi(t.d).catch(() => null);
      await sleep(2_000);
      const atStart = await questionOpen(t.d).catch(() => null);
      t.note(
        `at the next start the window shows: path ${await t.d.eval("location.pathname")}; question ${brief(atStart)}`,
      );
      t.check("no question is left open at the next start", !atStart, brief(atStart));
      await openProjectByName(t.d, t.project);
      await sleep(2_000);
      const inProject = await questionOpen(t.d).catch(() => null);
      t.check("none either once the project is open again", !inProject, brief(inProject));
      if (state.mcpFor === null) return;
      // The same outside agent carries on, with the session and the job id it had.
      const all = await listed(t.agent);
      t.note(`manage_exports list after the restart: ${brief(all.reply.text, 600)}`);
      const one = asked?.jobId ? await listed(t.agent, asked.jobId) : null;
      if (one)
        t.note(`manage_exports list job_id after the restart: ${brief(one.reply.text, 400)}`);
      const phantom = all.rows.filter((r) =>
        ["running", "queued", "awaiting_confirmation"].includes(r.state),
      );
      t.check(
        "no export is listed as running, queued or waiting after the restart",
        phantom.length === 0,
        brief(phantom, 300),
      );
      if (asked?.jobId) {
        const c = await t.agent.call("manage_exports", { action: "cancel", job_id: asked.jobId });
        t.note(`manage_exports cancel of the old job id after the restart: ${brief(c.text, 300)}`);
        t.check(
          "the old job id is not in the project's job ledger",
          !ledgerRows(t.project.id).some((j) => j.id === asked.jobId),
        );
      }
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------

function context(s, app, standIn) {
  const result = { name: s.name, what: s.what, checks: [], notes: [], timings: [] };
  const out = path.join(runDir, s.name);
  mkdirSync(out, { recursive: true });
  const t = {
    app,
    get d() {
      return app.d;
    },
    get agent() {
      return state.agent;
    },
    standIn,
    project: state.project,
    out,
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
    time(scenario, ms) {
      record(scenario, ms);
      const entry = { scenario, ms: Math.round(ms) };
      result.timings.push(entry);
      report.timings.push({ ...entry, from: s.name });
    },
    notRun(why) {
      result.notRun = why;
      console.log(`  not run: ${why}`);
    },
  };
  return t;
}

async function runScenario(s, app, standIn) {
  const t = context(s, app, standIn);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    if (!app.running()) throw new Error("the app is not running");
    if (s.needsMcp !== false && state.mcpFor !== app.pid) {
      // Another program holds the door (an eval batch's host, the owner's app): nothing is sent, and the row waits.
      t.result.waitingForPort = true;
      t.notRun(
        `waiting for the port: ${MCP_PORT} is held by ${portHolder() ?? "nobody"}, not this run's app (pid ${app.pid}); nothing sent`,
      );
    } else await s.run(t);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
  }
  if (t.result.error || t.result.checks.some((c) => !c.ok))
    await app.d?.screenshot(path.join(runDir, `${s.name}-end.png`)).catch(() => {});
  // A native dialog left open would hold the app for every later scenario.
  if (app.running()) {
    const swept = nativeDialog(app.pid, ["-Kind", "sweep"]);
    if (swept.closed?.length) t.note(`closed a dialog left open: ${swept.closed.join(", ")}`);
  }
  t.result.ms = Math.round(performance.now() - began);
  t.result.status = t.result.waitingForPort
    ? "waiting for the port"
    : t.result.notRun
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

  const holderAtStart = portHolder();
  report.portHolderAtStart = holderAtStart;
  report.othersAtStart = artdaddyProcesses();
  // Another program on the MCP door (an eval batch's host, the owner's app) gets nothing from this run: the rows that
  // need the door wait for it (qa rule 7), and the others run on an app that comes up without its door.
  if (holderAtStart !== null)
    console.log(
      `port ${MCP_PORT} is held by pid ${holderAtStart}: only the rows that need no MCP run; the others wait for the port`,
    );
  // This lane's own ports must be free too: another worker's server on one of them would answer for this run's page.
  const taken = [PAGE_PORT, API_PORT, CDP_PORT, CDP_PORT + 1, CDP_PORT + 2]
    .map((port) => ({ port, pid: portHolder(port) }))
    .filter((p) => p.pid !== null);
  if (taken.length)
    throw new Error(
      `ports in use: ${taken.map((p) => `${p.port} (pid ${p.pid})`).join(", ")}; pick others with ARTDADDY_QA_CONFIRM_PAGE_PORT, _CDP_PORT, _API_PORT`,
    );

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
  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registryActive();
  report.leftoverExportsSetAside = setAsideLeftoverExports();
  if (report.leftoverExportsSetAside.length)
    console.log(
      `set aside ${report.leftoverExportsSetAside.length} export(s) an earlier run left with its project gone: ${report.leftoverExportsSetAside.map((x) => String(x.id).slice(0, 8)).join(", ")}`,
    );

  const standIn = await new GenStandIn({ logFile: path.join(runDir, "stand-in.log") }).start(
    API_PORT,
  );
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  const created = [];
  try {
    const boot = await app.launch("first launch");
    record("mcp export-confirm lane: launch to the menu bar [real app]", boot.ms);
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
    // Which export door the page serves: the fix's, or the one before it (a RED run puts the old sources back).
    report.build.pageHasFix = await app.d.eval(
      "import('/src/timeline/exportItems.ts').then((m) => typeof m.exportToolCall === 'function', () => null)",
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
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : report.build.appSourceChanged ? " (app source changed!)" : " (only test files are new)"} · v${report.build.version} · page has the fix: ${report.build.pageHasFix} · pid ${app.pid}`,
    );
    report.auth = await unlockAi(app.d);

    const leftovers =
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => { await useProjects.getState().refresh();
             return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id)); }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) report.leftoversRemoved = await removeProjects(app.d, leftovers);

    state.project = await newProject(
      app.d,
      `sweep_qa-mcpconfirm ${label} ${stamp.slice(11, 19).replace(/-/g, "")}`,
    );
    created.push(state.project.id);
    if (!OURS.test(state.project.id))
      throw new Error(`the new project's id ${state.project.id} is not this lane's`);
    const clip = colourClip(state.fixtures, { colour: "blue", seconds: CLIP_SECONDS, tone: 660 });
    const lib = await importFiles(app.d, state.project, [clip]);
    await place(app.d, state.project, lib[path.basename(clip)], "v1", 0);
    console.log(
      `project ${state.project.id} open, one ${CLIP_SECONDS} s clip on v1; run folder ${runDir}`,
    );

    const holder = portHolder();
    state.mcpFor = holder === app.pid ? app.pid : null;
    report.mcpPortHolder = holder;
    state.agent = new OutsideAgent(
      () => state.mcpFor !== null && state.mcpFor === app.pid && app.running(),
    );
    if (state.mcpFor !== null) {
      const init = await state.agent.initialize();
      report.mcpInitialize = {
        status: init.status,
        ms: init.ms,
        server: init.json?.result?.serverInfo ?? null,
      };
    }

    const wanted = filter
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    const picked = new Set(
      scenarios
        .filter((s) => !wanted.length || wanted.some((f) => s.name.includes(f)))
        .map((s) => s.name),
    );
    for (const s of scenarios) if (picked.has(s.name) && s.needs) picked.add(s.needs);
    for (const s of scenarios) if (picked.has(s.name)) await runScenario(s, app, standIn);
  } finally {
    try {
      if (created.length) {
        if (app.running() && !(await app.pageAlive())) {
          app.kill();
          for (let i = 0; i < 50 && app.running(); i += 1) await sleep(200);
        }
        if (!app.running()) await app.launch("clean-up");
        if (await questionOpen(app.d).catch(() => null))
          await answer(app.d, "Cancel").catch(() => {});
        await app.d.key("Escape");
        // An export still being delivered when its project is removed never ends its follow-ups, and the app takes it
        // over at every later launch (setAsideLeftoverExports): let every export end first, a minute at most.
        for (let i = 0; i < 3; i += 1)
          await app.d
            .eval(
              "import('/src/timeline/exportQueue.ts').then((m) => m.waitForExports(null, 20000))",
            )
            .catch(() => {});
        if (await app.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(app.d, "File", "Close Project");
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        report.projectsRemoved = await removeProjects(app.d, created);
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    report.launches = app.launches;
    await page.close();
    await standIn.close();
    report.mcpWire = state.agent?.wire ?? [];
    report.standIn = {
      requests: standIn.log,
      paid: standIn.paid.map((c) => ({ proxy: c.proxy, status: c.status })),
      rounds: standIn.rounds.map((r) => ({
        index: r.index,
        reply: r.reply ?? null,
        toolResults: r.toolResults.map((x) => x.name),
        unscripted: !!r.unscripted,
      })),
      unscripted: standIn.unscripted,
      requestsWithAToken: standIn.withToken,
      unusedReplies: standIn.unusedReplies,
    };
    report.signInRoutes = standIn.log.filter((l) => / \/auth\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectListActiveUnchanged = registryActive() === activeBefore;
    report.projectsLeft = created.filter((id) => existsSync(projectDir(id)));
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
if (report.standIn?.paid?.length) {
  console.error(`the app made ${report.standIn.paid.length} paid call(s): none was expected`);
  failed = true;
}
if (report.signInLink && report.signInLink.before !== report.signInLink.after) {
  console.error(
    `the artdaddy:// link changed during the run: ${report.signInLink.before} -> ${report.signInLink.after}`,
  );
  failed = true;
}
if (report.projectsLeft?.length) {
  console.error(`projects left behind: ${report.projectsLeft.join(", ")}`);
  failed = true;
}
console.log(`report: ${path.join(runDir, "report.json")}`);
process.exit(failed || report.scenarios.some((s) => s.status === "fail") ? 1 : 0);

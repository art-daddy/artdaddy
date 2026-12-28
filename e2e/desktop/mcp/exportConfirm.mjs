// An export an outside agent asks for over MCP, and the app's pre-export check (QA of art-daddy/artdaddy#93,
// art-daddy/backlog#320 and the first half of #100), in the REAL app.
//
// An outside agent asked for an export, the app asked its question (free memory, free space or a heads-up) in its own
// window, nobody saw it, the outside program gave up on its call after three minutes and cancelled it, and the question
// went with the call. The agreed fix (2 Dec 2026): the export call answers AT ONCE with its job id
// and "Waiting for your confirmation in the ArtDaddy window"; the question stays open with no time limit, whatever the
// outside program does with its call; the taskbar flashes; `manage_exports` follows it (`list` shows the wait, `cancel`
// ends it); Continue renders under the same job id; Cancel or Escape ends it `declined`. Nothing else changes.
//
// Since art-daddy/artdaddy#217 (the owner, 16 Dec 2026) the app never asks about, stops or refuses an export for the PC's
// free memory, and short free memory was this lane's one way to make the check ask: a space question then needed a learned
// temporary-space figure this PC does not have. So the lane now checks the other side: `short-memory` (J1 turned around)
// exports with the PC short of memory, and nothing may ask.
// Retired (art-daddy/backlog#795, 16 Dec 2026), each because it needs the check to ask and nothing could make it ask then
// (since art-daddy/backlog#86 a space question needs only an earlier export of the same edit and a drive that reads full,
// as ../export/scenarios/07-prompts.mjs does it, so they could come back that way):
//   - decline-cancel, decline-escape (J2), manage-cancel (J4), client-gives-up (J3), second-export-while-waiting,
//     in-app-stop (J6), restart-while-waiting (J7): what becomes of a question that waits (with them went the taskbar
//     and window helpers, taskbarFlash.ps1 and window.ps1).
//   - separate-files, try-again, menu-asks: the same journey for clip_ids, the card's Try again and the menu's export;
//     without the question they are ../export/scenarios/16-slices.mjs s8-section (clip_ids over MCP), 03-failure.mjs
//     (Try again) and 07-prompts.mjs short-memory-exports-without-asking (the menu's export with the PC short).
//
// The lane meets the app the way an outside agent does: an MCP client speaking JSON-RPC over HTTP to the app's own door
// on port 19787 (initialize, tools/call, notifications/cancelled, its own give-up timer). It judges what the agent gets:
// the replies on the wire, whether a question opens in the window, and the delivered file (ffprobe: its length; every
// frame decodes).
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/exportConfirm.mjs [filter] [--label L]
//
// `filter` picks scenarios by name, comma-separated (a scenario that needs another runs it first). `--label` names the
// run's folder (for example `green`, or `red-b5eee9e9` for a run with the sources before the fix put back).
// ARTDADDY_QA_CONFIRM_GIVE_UP_S (default 180) is how long the outside program waits for an export call's answer (the
// reported one gave up after three minutes, as Copilot does).
//
// What a run needs and does (the qa skill's rules):
//   - Its own identity (`com.artdaddy.qa.mcpconfirm`, link scheme `artdaddy-qa-mcpconfirm`, window "ArtDaddy QA (test):
//     MCP export confirm") through TAURI_CONFIG, its web view storage in the run folder, the page from a Vite server with
//     hot reload off, the e2e sign-in bypass, no Sentry, no model key in the app's environment (app.mjs).
//   - The API is an in-process stand-in (../generation/standIn.mjs): every /auth/ route 503 and unread, any request with
//     a token refused unread (the owner's saved sign-in is never cleared, rotated or overwritten), no in-app agent turn,
//     nothing reaching a model, a vendor or a payment provider. The AI is switched on in the page's own auth store (the
//     one test hook, as the generation lane does).
//   - The PC's free memory is made to read short for a while by rewriting the one native answer that carries it
//     (`jobs_export_resources`, ../export/journey.mjs pcSays): the app's own check and export run unchanged.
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

import { record } from "../../lib/timing.mjs";
import {
  exportProcesses,
  importFiles,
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
import { colourClip, decodesCleanly, endCardSeconds, partialsIn, probe } from "../export/media.mjs";
import { GenStandIn } from "../generation/standIn.mjs";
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

const IDENTIFIER = "com.artdaddy.qa.mcpconfirm";
const LINK_SCHEME = "artdaddy-qa-mcpconfirm";
const WINDOW_TITLE = "ArtDaddy QA (test): MCP export confirm";
const API_PORT = Number(process.env.ARTDADDY_QA_CONFIRM_API_PORT || 8739);
const MCP_URL = "http://127.0.0.1:19787/mcp";
const MCP_PORT = 19787;
const OURS = /^sweep_qa_mcpconfirm_/;
/** The figure that made the check ask "Not enough free memory" until art-daddy/artdaddy#217 (07-prompts.mjs does the same
 *  for the menu's export): now nothing may be asked for it. */
const SHORT = { available_memory_bytes: 50_000_000 };
const GIVE_UP_MS = Number(process.env.ARTDADDY_QA_CONFIRM_GIVE_UP_S || 180) * 1000;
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
  settings: { giveUpMs: GIVE_UP_MS },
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
 *  project while an export was still being delivered, as a RED run did). A build before the fix of
 *  art-daddy/backlog#365 takes such an export over again at every launch and teaches its estimate the whole time since
 *  the export was asked for, so every later export of this edit reads as slow or long and an assistant's export asks
 *  first: a premise the rows here rely on. They are moved into this run's folder before the app starts, and reported. */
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

/** Press one of the question's buttons, as a person does (a real click on the dialog's button). */
async function answer(d, labelText) {
  await d.clickText(labelText, { sel: "[data-export-question] button" });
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
    name: "short-memory",
    needs: "calibrate",
    what: "J1 turned around (art-daddy/artdaddy#217): the agent exports while the PC reads 50 MB free: nothing is asked, the call is answered as when nothing needs asking, the file is delivered",
    async run(t) {
      const file = path.join(t.out, "short memory.mp4");
      const before = t.d.rewritten ?? 0;
      const undo = await pcSays(t.d, SHORT);
      try {
        const r = await t.agent.call("export", { output_path: file }, { timeoutMs: GIVE_UP_MS });
        t.time("mcp: export answered with the PC short of memory [real app]", r.ms);
        t.note(`reply: ${brief(r.text, 600)}`);
        t.check(
          "the page was told the PC has 50 MB free",
          (t.d.rewritten ?? 0) > before,
          `figures rewritten ${(t.d.rewritten ?? 0) - before} times`,
        );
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
        const asked = await waitQuestion(t.d, 3_000);
        t.check("no question is open in the app's window", asked === null, asked?.title ?? "");
        if (asked) {
          await sleep(500);
          await answer(t.d, "Cancel").catch(() => {});
          return;
        }
        const end = await followToEnd(t.agent, p?.job_id, 300_000);
        t.check(
          "manage_exports says done under the same job id",
          end?.row?.state === "done",
          brief(end?.row, 300),
        );
        const w = whole(file);
        t.check("the file is delivered whole", w.ok, w.detail);
      } finally {
        await undo();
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
        // On an older build an export still being delivered when its project is removed never ends its follow-ups
        // (setAsideLeftoverExports): let every export end first, a minute at most.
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

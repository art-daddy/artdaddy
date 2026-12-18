// What the two top-level MCP lanes (mcpAllTools, mcpBehaviour) share: asking the app's page a question, a run's account
// of what it made, so that it removes that and nothing else, and the one door every tool call of a lane goes through.
//
// The app under test is a test build: it keeps its projects in the test builds' data folder (webdriver.mjs
// projectsRoot(); art-daddy/backlog#465), which every test build on the PC shares (the qa skill, rule 6: never open,
// change or delete another project). So a run removes only the projects the app's replies said it created for this run
// and that were in neither the project list nor the projects folder before the run, whatever any other project is called.
// After the clean-up it checks, in every mode, that each of them is gone from the folder and from the project list, and
// the lane fails when one is not. It never writes the project list (projects.json) and never opens a project, so a run
// reports the list's active project before and after, and warns when it changed.
//
// Started by the lane, the app is the only program the lane speaks MCP to: nothing may hold the MCP port before the lane
// starts it, the lane starts it as its own child (startOwnApp), and every request goes through the run's one link
// (McpLink), bound to that child process's lifetime, not to a pid number. Before each request the link checks that the
// child is still running and that the port's one listener is that child; the moment it is not (the app exited, the
// installed app took the port, whatever pid it has), nothing more is sent and the run fails. Another app there (the
// installed one) would make and change the run's projects in its own folder, which the clean-up check never reads.
//
// Every MCP tool runs on whatever project the app has open, and attached to a running app that can be the owner's. So
// no tool call reaches the app unless the run has a project of its own (the id the app's reply to its creation named,
// absent before the run) and the app says, right before the call, that this is its current project; a call that names a
// project must name one of the run's. Otherwise the run stops for good: the call is not made, nor is any later one, the
// lane runs its clean-up and fails (LaneRun.door).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";

import { MCP_PORT, attachSession, launchForAttach, root, sleep, waitFor } from "./webdriver.mjs";

/** Run an async function body in the app's page (WebDriver's sync execute cannot wait) and return its value.
 *  The body sees `args`. */
export async function inPage(s, body, args = [], timeout = 60_000) {
  const key = `__mcpLane${Math.random().toString(36).slice(2)}`;
  await s.exec(
    `const args = arguments[0];
     window[${JSON.stringify(key)}] = { pending: true };
     (async () => { ${body} })().then(
       (value) => { window[${JSON.stringify(key)}] = { value }; },
       (error) => { window[${JSON.stringify(key)}] = { error: String(error) }; },
     );
     return true;`,
    [args],
  );
  let answer;
  await waitFor(
    async () => {
      answer = await s.exec(`return window[${JSON.stringify(key)}] ?? null;`);
      return answer && !answer.pending;
    },
    { timeout, label: "the page's answer" },
  );
  if (answer.error) throw new Error(answer.error);
  return answer.value;
}

const MENU_BAR =
  "return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'File');";

/** Whether the app holds a signed-in session, asked of the page: only with one does the MCP bridge fetch the shared
 *  system prompt (src/mcp/instructions.ts). `{ ok: true, value }` only for a boolean the page gave; a probe that failed,
 *  or an answer that is not a boolean, is `{ ok: false, error }`, never a guess. */
export async function probeSession(s) {
  try {
    const value = await inPage(s, "return (await import('/src/api/auth.ts')).hasSession();");
    if (typeof value === "boolean") return { ok: true, value };
    return {
      ok: false,
      error: `the page answered ${JSON.stringify(value) ?? "nothing"}, not true or false`,
    };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

/** How the shared system prompt (the in-app agent's) opens. */
const SHARED_PROMPT = "You are ArtDaddy";

/** The instructions checks that apply, chosen only from what is known. Driving the app over WebDriver, the page has to
 *  answer whether the app holds a session: a probe that failed is a failed check and selects neither branch, and only a
 *  verified `false` selects the checks for a session-less app. Attached to an app the lane did not start there is no
 *  page to ask, so the shared prompt is required. Returns `{ checks: [{ label, pass, detail }], note }`. */
export function instructionsChecks({ webdriver, probe, instructions }) {
  const shared = instructions.includes(SHARED_PROMPT);
  const carried = `${instructions.length} chars, ${shared ? "with" : "without"} the shared prompt`;
  const carriesShared = {
    label: "instructions carry the shared system prompt, not a local summary",
    pass: shared && instructions.length > 2000,
    detail: carried,
  };
  if (!webdriver)
    return {
      checks: [
        {
          ...carriesShared,
          detail: `${carried}; attached, so there is no page to ask whether the app holds a session`,
        },
      ],
    };
  const asked = "the page answers whether the app holds a session";
  if (!probe?.ok)
    return {
      checks: [
        {
          label: asked,
          pass: false,
          detail: `${probe?.error ?? "no answer"} (the instructions are ${carried}: without that answer neither is known to be right)`,
        },
      ],
    };
  const answered = { label: asked, pass: true, detail: probe.value ? "it does" : "it does not" };
  if (probe.value) return { checks: [answered, carriesShared] };
  return {
    note: "skip the shared system prompt: this app holds no signed-in session, so its instructions are its own sections only",
    checks: [
      answered,
      {
        label: "a session-less app sends its own sections, not a piece of the shared prompt",
        pass: !shared && instructions.startsWith("# Projects"),
        detail: `${instructions.length} chars: ${instructions.slice(0, 60)}`,
      },
    ],
  };
}

/** Remove projects through the app's own removal, which takes the folder and the project-list entry together. The app
 *  never removes the project it has open, so the page goes to the start screen first (that opens nothing). Each id is
 *  removed on its own, so one that fails does not keep the others: the answer says, per id, what the app threw. */
export async function removeThroughApp(s, ids) {
  await s.exec("location.assign('/'); return true;");
  await sleep(2500);
  await waitFor(() => s.exec(MENU_BAR), { label: "the start screen" });
  return inPage(
    s,
    `const { useProjects } = await import('/src/store/projects.ts');
     const answers = [];
     for (const id of args[0]) {
       try {
         await useProjects.getState().removePermanently(id);
         answers.push({ id });
       } catch (e) {
         answers.push({ id, error: String((e && e.message) || e) });
       }
     }
     return answers;`,
    [ids],
  );
}

/** The processes listening on a TCP port, from the OS's own table (Windows `netstat -ano`, a few tens of ms; a listening
 *  socket is the one whose foreign port is 0, whatever language the state is printed in). */
export function listenersOn(port = MCP_PORT) {
  if (process.platform !== "win32")
    throw new Error("the MCP port's holder is read on Windows only, so no request is sent here");
  const r = spawnSync("netstat", ["-ano"], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`the listeners of port ${port} could not be read`);
  const pids = new Set();
  for (const line of String(r.stdout).split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S*:(\d+)\s+\S*:(\d+)\s+.*\s(\d+)\s*$/i.exec(line);
    if (m && Number(m[1]) === Number(port) && m[2] === "0" && Number(m[3]) > 0)
      pids.add(Number(m[3]));
  }
  return [...pids].sort((a, b) => a - b);
}

/** The processes listening on a TCP port with who they are (Windows, about two seconds): `[{ pid, path, ancestors,
 *  started }]`, `path` the program file (empty when it cannot be read), `ancestors` its parent, its parent's parent and
 *  so on, `started` when the process was created (UTC, empty when unknown): a pid given to another process has another. */
export function holdersOf(port = MCP_PORT) {
  if (process.platform !== "win32")
    throw new Error("the MCP port's holder is read on Windows only, so no request is sent here");
  const script = [
    `$ids = @(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)`,
    "$all = @{}",
    "Get-CimInstance Win32_Process | ForEach-Object { $all[[int]$_.ProcessId] = $_ }",
    "ConvertTo-Json -Compress -Depth 3 -InputObject @(foreach ($id in $ids) { $chain = @(); $p = $all[[int]$id]; for ($n = 0; $p -and $n -lt 64 -and [int]$p.ParentProcessId -ne [int]$p.ProcessId; $n++) { $chain += [int]$p.ParentProcessId; $p = $all[[int]$p.ParentProcessId] }; $made = $all[[int]$id].CreationDate; [pscustomobject]@{ pid = [int]$id; path = [string]$all[[int]$id].ExecutablePath; ancestors = $chain; started = $(if ($made) { ([datetime]$made).ToUniversalTime().ToString('o') } else { '' }) } })",
  ].join("; ");
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error(`the holders of port ${port} could not be read: ${r.stderr}`);
  return [JSON.parse(r.stdout.trim() || "[]")]
    .flat()
    .filter((h) => Number.isInteger(h?.pid))
    .map((h) => ({
      pid: h.pid,
      path: String(h.path ?? ""),
      ancestors: [h.ancestors ?? []].flat().map(Number),
      started: String(h.started ?? ""),
    }));
}

/** Whether the process `child` (a ChildProcess this process started) still runs, asked of the OS. On Windows
 *  `process.kill(pid, 0)` opens the pid and reads its exit code; while this process holds the child's handle (below), that
 *  pid is the child's and nobody else's. ChildProcess.kill(0) is not used: it would mark the child as killed. */
export function childRuns(child) {
  try {
    process.kill(child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A free TCP port on this machine (the OS's choice), for the app's debugging port: checked again once the app holds it. */
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Start the build `binary` as this lane's own child and attach a WebDriver session to its page (art-daddy/artdaddy#134,
 *  round 4). The lane then holds the app's process (`session.app`, a ChildProcess), so the run's MCP link binds to that
 *  process's lifetime, not to a pid number (McpLink). The page is driven only through the app's own web view: once the app
 *  is up, the one process listening on its debugging port must have been started by the app, or the app is ended and
 *  nothing is driven. `quit()` detaches and ends the app. */
export async function startOwnApp(binary, { port, holders = holdersOf } = {}) {
  const debugPort = port ?? (await freePort());
  const launched = await launchForAttach(binary, debugPort);
  try {
    const found = holders(debugPort);
    if (found.length !== 1 || !found[0].ancestors.includes(launched.app.pid))
      throw new Error(
        `the debugging port ${debugPort} is held by ${found.length ? found.map((h) => `pid ${h.pid} (${h.path || "unknown"})`).join(", ") : "nobody"}, not by the web view of the app this lane started (pid ${launched.app.pid}): its page is not driven`,
      );
  } catch (e) {
    await launched.stop();
    throw e;
  }
  return attachSession(launched, debugPort);
}

const realFile = (file) => {
  try {
    return realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
};
const samePath = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** How long a lane waits for the app (webdriver.mjs waitFor's default). */
const E2E_TIMEOUT = Number(process.env.ARTDADDY_E2E_TIMEOUT_MS || 40_000);

/** What a request is, for the run's output. */
const requestName = (body) =>
  body?.method === "tools/call"
    ? `${body.params?.name}${body.params?.name === "manage_project" && body.params?.arguments?.action ? `/${body.params.arguments.action}` : ""}`
    : String(body?.method ?? "a request");

/** The run's link to the app on the MCP port (art-daddy/artdaddy#134, the confirmations of rounds 3 and 4: "MCP
 *  ownership is checked only once"; "a recycled PID can keep MCP commands flowing to the installed app"). Every request
 *  of a lane goes through post(), and only to the app the link is bound to.
 *
 *  Started by the lane ("started"), the app is the lane's own child (startOwnApp), and the link is bound to that child
 *  process's lifetime, not to its pid number:
 *  - bind() takes the child, waits until one process listens on the port, and binds only when that process is the child
 *    itself, running the build the lane started (the child's program and the listener's file, followed through every
 *    link). Anything else stops the link with nothing sent.
 *  - post(), before every request, checks it all again: the child still runs (no exit code or signal, not killed, no
 *    exit, close or error event, and the OS says its pid runs) and the port's one listener is the child's pid. While the
 *    child runs, this process holds the handle its spawn returned (Node closes it only after recording the exit code), so
 *    Windows gives that pid to no other process: a listener with it is the child. An answer renews nothing.
 *  Attached ("attach"), the link binds to the one app holding the port, whatever it runs, and before every request reads
 *  the holder again in full: its pid, program file and start time (a pid given to another process has another start
 *  time), about two seconds each.
 *
 *  The moment a check fails (the app exited, another program holds the port, whatever pid it has), the link stops for
 *  good: that request and every later one are not sent, and LaneStopped is thrown, so the lane cleans up and fails.
 *  Never reconnected to whatever holds the port. */
export class McpLink {
  constructor({
    mode,
    port = MCP_PORT,
    lanePid = process.pid,
    listeners = listenersOn,
    holders = holdersOf,
    runs = childRuns,
    send = (url, init) => fetch(url, init),
    now = Date.now,
    log = console.log,
  }) {
    if (mode !== "started" && mode !== "attach")
      throw new Error(
        `an MCP link is "started" (the lane started its app) or "attach", not ${mode}`,
      );
    Object.assign(this, { mode, port, lanePid, listeners, holders, runs, send, now, log });
    /** The app this link sends to: `{ pid, path, started }`, set once by bind(). */
    this.bound = null;
    /** Mode "started": the app's process (the ChildProcess the lane started), and why it ended, from its events. */
    this.app = null;
    this.appEnded = null;
    /** Set when the link stopped (`{ request, why }`): nothing is sent after it, and the run fails. */
    this.stopped = null;
    /** Requests sent, each after the check; full reads of the holder (program file, ancestry, start time). */
    this.checked = 0;
    this.identityChecks = 0;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  #stop(request, why) {
    this.stopped = { request, why };
    this.log(
      `  STOP before ${request}: ${why}. No request reaches the MCP port after this; the clean-up runs and the run fails.`,
    );
    throw new LaneStopped(`stopped before ${request}: ${why}`);
  }

  #read(request, reader) {
    try {
      return reader(this.port);
    } catch (e) {
      return this.#stop(request, String(e?.message ?? e));
    }
  }

  /** Mode "started": why the app's process is no longer running, or null while it runs. */
  #appGone() {
    const app = this.app;
    if (this.appEnded) return this.appEnded;
    if (app.exitCode !== null && app.exitCode !== undefined)
      return `exited with code ${app.exitCode}`;
    if (app.signalCode) return `was ended by ${app.signalCode}`;
    if (app.killed) return "was killed";
    if (!this.runs(app)) return "no longer runs, the OS says";
    return null;
  }

  #checkApp(request) {
    if (this.mode !== "started") return;
    const gone = this.#appGone();
    if (gone) this.#stop(request, `the app this lane started (pid ${this.app.pid}) ${gone}`);
  }

  /** Why holder `h` is not this link's app, or null when it is (see the class). */
  #notOurs(h, build) {
    if (!h.path) return `port ${this.port} is held by pid ${h.pid}, whose program cannot be read`;
    if (this.mode !== "started")
      return h.started
        ? null
        : `the start of pid ${h.pid}, which holds port ${this.port}, cannot be read`;
    if (h.pid !== this.app.pid)
      return `port ${this.port} is held by pid ${h.pid} (${h.path}), not by the app this lane started (pid ${this.app.pid})`;
    if (
      !samePath(realFile(h.path), realFile(build)) ||
      !samePath(realFile(String(this.app.spawnfile ?? "")), realFile(build))
    )
      return `port ${this.port} is held by pid ${h.pid} (${h.path}), not by the build this lane started (${build})`;
    if (!h.ancestors.includes(this.lanePid))
      return `port ${this.port} is held by pid ${h.pid} (${h.path}), which this lane's process (${this.lanePid}) did not start`;
    return null;
  }

  /** Bind to the app on the port. Mode "started": `build` is the program the lane started and `app` its process (the
   *  ChildProcess); attached, neither. Resolves `{ pid, path }`. */
  async bind({ build = null, app = null, timeout = E2E_TIMEOUT, interval = 300 } = {}) {
    if (this.stopped)
      throw new LaneStopped(`the link stopped before ${this.stopped.request}: ${this.stopped.why}`);
    if (this.bound) throw new Error("a link is bound once");
    if (this.mode === "started") {
      if (!build) throw new Error("a lane that started its app binds only to the build it started");
      if (!app || !Number.isInteger(app.pid) || typeof app.on !== "function")
        throw new Error(
          "a lane that started its app binds to that app's process (its ChildProcess), not to a pid",
        );
      this.app = app;
      const ended = (why) => {
        this.appEnded ??= why;
      };
      app.on("exit", (code, signal) => ended(`exited (${signal ?? `code ${code}`})`));
      app.on("close", (code, signal) => ended(`exited (${signal ?? `code ${code}`})`));
      app.on("error", (e) => ended(`failed: ${e?.message ?? e}`));
    }
    const end = this.now() + timeout;
    for (;;) {
      this.#checkApp("binding to the app");
      const pids = this.#read("binding to the app", this.listeners);
      if (pids.length === 1) break;
      if (pids.length > 1)
        this.#stop(
          "binding to the app",
          `port ${this.port} is held by ${pids.length} programs (pids ${pids.join(", ")})`,
        );
      if (this.now() > end)
        this.#stop("binding to the app", `nothing listened on port ${this.port} in ${timeout} ms`);
      await sleep(interval);
    }
    const found = this.#read("binding to the app", this.holders);
    if (found.length !== 1)
      this.#stop(
        "binding to the app",
        `port ${this.port} is held by ${found.length ? `pids ${found.map((h) => h.pid).join(", ")}` : "nobody"}, not by one app`,
      );
    const why = this.#notOurs(found[0], build);
    if (why) this.#stop("binding to the app", why);
    this.#checkApp("binding to the app");
    this.bound = { pid: found[0].pid, path: found[0].path, started: found[0].started ?? "" };
    this.identityChecks += 1;
    this.log(
      this.mode === "started"
        ? `  note the MCP port is held by the app this lane started (pid ${this.bound.pid}): every request goes only to it, while that process runs`
        : `  note the MCP port is held by the app this lane is attached to (pid ${this.bound.pid}): every request goes only to it, read again in full before each`,
    );
    return { pid: this.bound.pid, path: this.bound.path };
  }

  /** Send one JSON-RPC `body` (with `headers`) to the bound app, as the class says; resolves the fetch Response. */
  async post(body, headers = {}) {
    const request = requestName(body);
    if (this.stopped)
      throw new LaneStopped(
        `the link stopped before ${this.stopped.request}, so ${request} is not sent either: ${this.stopped.why}`,
      );
    if (!this.bound) this.#stop(request, "no app is bound to this run yet");
    this.#checkApp(request);
    const pids = this.#read(request, this.listeners);
    if (pids.length !== 1 || pids[0] !== this.bound.pid)
      this.#stop(
        request,
        `port ${this.port} is now held by ${pids.length ? `pid ${pids.join(", ")}` : "nobody"}, not by the app this run is bound to (pid ${this.bound.pid})`,
      );
    if (this.mode === "attach") {
      const found = this.#read(request, this.holders);
      const h = found.length === 1 && found[0].pid === this.bound.pid ? found[0] : null;
      const why = !h
        ? `port ${this.port} is now held by ${found.length ? `pids ${found.map((x) => x.pid).join(", ")}` : "nobody"}, not by the app this run is bound to (pid ${this.bound.pid})`
        : !samePath(realFile(h.path), realFile(this.bound.path))
          ? `pid ${h.pid} now runs ${h.path}, not ${this.bound.path}`
          : !h.started || h.started !== this.bound.started
            ? `pid ${h.pid} is now another process (started ${h.started || "at a time that cannot be read"}, not ${this.bound.started})`
            : null;
      if (why) this.#stop(request, why);
      this.identityChecks += 1;
    }
    this.checked += 1;
    return this.send(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }
  /** Wait until the bound app answers a ping (its door may open a moment after its port). A stop is not waited out. */
  async ready({ timeout = E2E_TIMEOUT, interval = 300 } = {}) {
    const end = this.now() + timeout;
    for (;;) {
      try {
        const res = await this.post({ jsonrpc: "2.0", id: 0, method: "ping", params: {} });
        if (res.status === 200) return;
      } catch (e) {
        if (e instanceof LaneStopped) throw e;
      }
      if (this.now() > end) throw new Error(`the app's MCP door did not answer in ${timeout} ms`);
      await sleep(interval);
    }
  }

  get report() {
    return {
      mode: this.mode,
      port: this.port,
      bound: this.bound ? { pid: this.bound.pid, path: this.bound.path } : null,
      checked: this.checked,
      identityChecks: this.identityChecks,
      stopped: this.stopped,
    };
  }
}

/** What the app's project ids are made of (src/tools/dataRoot.ts isSafeProjectId): never a path. */
const PROJECT_ID = /^[a-z0-9_]{1,64}$/;
const RUN_ID = /^[a-z0-9]{4,16}$/;

/** A run id no other run has: the time in base 36 and two random bytes. ARTDADDY_MCP_LANE_RUN sets it instead, for a
 *  test that has to know the run's project names before it starts; nothing the clean-up does relies on it being unique. */
export function newRunId(env = process.env) {
  const fixed = env.ARTDADDY_MCP_LANE_RUN;
  if (fixed === undefined || fixed === "")
    return `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
  if (!RUN_ID.test(fixed))
    throw new Error(
      `ARTDADDY_MCP_LANE_RUN must be 4 to 16 lowercase letters or digits, not ${JSON.stringify(fixed)}`,
    );
  return fixed;
}

/** How the app starts the id of a project of this name (src/tools/project.ts slugify; the id adds `_` and six hex
 *  digits). */
export const idStemOf = (name) =>
  (
    String(name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "project"
  ).slice(0, 32);

/** The project list beside the projects folder (src/tools/dataRoot.ts registryPath). */
export const projectListFile = (projectsRoot) =>
  path.join(path.dirname(projectsRoot), "projects.json");

/** The project list (its active project, and the ids it lists with any folder it recorded for them) and the names in
 *  the projects folder, read only. The app replaces the list whole, so a list that will not parse is read again a few
 *  times before this gives up; a list that does not exist yet is an empty one. */
export async function readProjects(projectsRoot) {
  const file = projectListFile(projectsRoot);
  let list = null;
  let error = "";
  for (let i = 0; i < 5 && !list; i++) {
    if (i) await sleep(200);
    try {
      list = existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : { activeProjectId: null, projects: [] };
    } catch (e) {
      error = String(e?.message ?? e);
    }
  }
  if (!list || typeof list !== "object")
    throw new Error(`the project list ${file} cannot be read: ${error || "not an object"}`);
  const entries = (Array.isArray(list.projects) ? list.projects : []).filter(
    (e) => typeof e?.id === "string",
  );
  return {
    file,
    activeProjectId: typeof list.activeProjectId === "string" ? list.activeProjectId : null,
    ids: new Set(entries.map((e) => e.id)),
    paths: new Map(
      entries.filter((e) => typeof e.path === "string" && e.path).map((e) => [e.id, e.path]),
    ),
    folders: new Set(existsSync(projectsRoot) ? readdirSync(projectsRoot) : []),
  };
}

const shown = (id) => id ?? "none";

/** Thrown by a lane's door when a tool call may not reach the app: the lane stops at once, runs its clean-up and fails.
 *  A lane that catches errors to record a failed tool must rethrow this one. */
export class LaneStopped extends Error {
  constructor(message) {
    super(message);
    this.name = "LaneStopped";
  }
}

/** What a tools/call answered (its JSON-RPC body), as the lanes read it: the JSON of its first text block, or that text,
 *  or undefined when it has none. */
export function replyPayload(body) {
  const text = body?.result?.content?.[0]?.text;
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The manage_project actions that change no project: they reach the app before the run has a project of its own. */
const READS_NO_PROJECT = new Set(["list", "current"]);

/** The argument by which a tool names a project instead of acting on the open one (src/tools/project.ts: open_project,
 *  rename_project and duplicate_project take `project`; manage_project opens `id`). */
const projectArgument = (name, args) =>
  name === "manage_project"
    ? Object.hasOwn(args, "id")
      ? { key: "id", value: args.id }
      : null
    : Object.hasOwn(args, "project")
      ? { key: "project", value: args.project }
      : null;

/** One lane run's account of what it made. */
export class LaneRun {
  /** Read the project list and the projects folder before the run makes anything, and name the run. */
  static async start({ lane, projectsRoot, runId = newRunId(), reportDir, log = console.log }) {
    const before = await readProjects(projectsRoot);
    const run = new LaneRun({ lane, projectsRoot, runId, before, reportDir, log });
    log(
      `run ${run.runId}: its projects are named ${run.name}...; before it, the project list holds ${before.ids.size} entries and its active project is ${shown(before.activeProjectId)} (read only; art-daddy/backlog#465)`,
    );
    return run;
  }

  constructor({ lane, projectsRoot, runId, before, reportDir, log = console.log }) {
    if (!RUN_ID.test(runId))
      throw new Error(
        `a run id is 4 to 16 lowercase letters or digits, not ${JSON.stringify(runId)}`,
      );
    this.lane = lane;
    this.runId = runId;
    this.name = `sweep_${lane}_${runId}`;
    this.stem = idStemOf(this.name);
    this.projectsRoot = projectsRoot;
    this.before = before;
    this.started = new Date().toISOString();
    this.reportDir =
      reportDir ??
      path.join(root, "reports", "qa", "mcp", `${lane}-${this.started.replace(/[:.]/g, "-")}`);
    this.log = log;
    /** The projects the app's replies said it created for this run: `{ id, via }`. */
    this.created = [];
    /** Files and folders this run made outside the projects folder: `{ file, via }`. */
    this.files = [];
    /** Where the project list said each of this run's projects lives, read before they were removed. */
    this.homes = new Map();
    /** What a removal through the app answered when it failed: `{ attempt, id?, error }`. */
    this.removalErrors = [];
    /** Whatever keeps the run from vouching for its clean-up. */
    this.problems = [];
    this.removedThroughApp = false;
    /** The project this run works in: the id the app's reply to its creation named, when it is this run's (noteCreated).
     *  Every tool call after the creation runs only while the app says this is its current project. */
    this.project = null;
    /** How many tool calls the door let through after checking the app's current project. */
    this.guarded = 0;
    /** Set when the door stopped the run (`{ call, why }`): no tool call reaches the app after it, and the run fails. */
    this.stopped = null;
    /** The run's link to the app on the MCP port (mcpLink): every request of the lane goes through it. */
    this.link = null;
  }

  /** The run's one link to the app on the MCP port (McpLink, `{ mode: "started" | "attach" }`), made once. */
  mcpLink(options) {
    if (this.link) throw new Error("a run has one link to its app");
    this.link = new McpLink({ log: this.log, ...options });
    return this.link;
  }

  /** Record a project that the app's reply says it created for this run, and return its id. Only such an id is ever
   *  removed. One that was in the project list or the projects folder before the run is not this run's, whoever's it is:
   *  it stays, the run says so, and null is returned. No id (the call failed) records nothing: its own check says so. */
  noteCreated(id, via) {
    if (id === undefined || id === null || id === "") return null;
    if (typeof id !== "string" || !PROJECT_ID.test(id)) {
      this.problems.push(
        `${via} answered ${JSON.stringify(id)}, which is no project id: nothing is removed for it`,
      );
      return null;
    }
    if (this.before.ids.has(id) || this.before.folders.has(id)) {
      this.problems.push(
        `${via} answered ${id}, which was there before this run: it is not this run's, so it stays`,
      );
      return null;
    }
    if (!this.created.some((c) => c.id === id)) this.created.push({ id, via });
    return id;
  }

  /** Record a file or folder this run made outside the projects folder; it is removed at the end. One that was there
   *  before (`existedBefore`) is not this run's: it stays, and the run says so. One that is not there records nothing. */
  noteFile(file, via, existedBefore) {
    if (existedBefore) {
      this.problems.push(`${via} wrote ${file}, which was there before this run: it stays`);
      return;
    }
    if (existsSync(file) && !this.files.some((f) => f.file === file))
      this.files.push({ file, via });
  }

  get ids() {
    return this.created.map((c) => c.id);
  }

  /** The one way a lane calls a tool. `send(name, args)` makes the MCP tools/call and answers its JSON-RPC body; the door
   *  answers that body, or throws LaneStopped without making the call. Only manage_project list and current (they change
   *  no project) and the run's own creation, while it has no project yet, pass unchecked; the reply to a creation is
   *  recorded (noteCreated), and its id, when it is this run's, becomes the run's project. Every other call, reads
   *  included (each runs on the open project), first asks the app which project is current (manage_project current) and
   *  is made only when that is the run's project and any project the call names is one of the run's. Once the door has
   *  stopped, no call passes it again. */
  door(send) {
    return async (name, args = {}) => {
      args = args ?? {};
      if (this.stopped)
        throw new LaneStopped(
          `the run stopped before ${this.stopped.call}, so ${name} is not called either: ${this.stopped.why}`,
        );
      const action = name === "manage_project" ? args.action : undefined;
      if (READS_NO_PROJECT.has(action)) return send(name, args);
      if (!(action === "create" && !this.project)) {
        await this.#mayCall(send, name, args);
        this.guarded++;
      }
      const body = await send(name, args);
      if (action === "create") {
        const id = this.noteCreated(replyPayload(body)?.created, "manage_project create");
        if (!this.project) this.project = id;
      }
      return body;
    };
  }

  /** Stop the run unless a call may reach the app now (see door). */
  async #mayCall(send, name, args) {
    const stop = (why) => {
      this.stopped = { call: name, why };
      this.log(
        `  STOP before ${name}: ${why}. No tool call reaches the app after this; the clean-up runs and the run fails.`,
      );
      throw new LaneStopped(`stopped before ${name}: ${why}`);
    };
    if (!this.project)
      stop(
        "this run has no project of its own: no reply to its creation named a project that is this run's, so the project the app has open may be anyone's",
      );
    const named = projectArgument(name, args);
    if (named && !this.ids.includes(named.value))
      stop(
        `its ${named.key} names ${JSON.stringify(named.value) ?? "nothing"}, which is not a project this run made`,
      );
    let body;
    try {
      body = await send("manage_project", { action: "current" });
    } catch (e) {
      // The link to the app stopped (McpLink): that is the run's stop, said once.
      if (e instanceof LaneStopped) throw e;
      stop(`the app did not say which project is open: ${e?.message ?? e}`);
    }
    const payload = replyPayload(body);
    const current = payload && typeof payload === "object" ? payload.active_id : undefined;
    if (body?.error || body?.result?.isError === true || typeof current !== "string" || !current)
      stop(
        `the app did not say which project is open: it answered ${String(JSON.stringify(body?.error ?? payload ?? body ?? null)).slice(0, 160)}`,
      );
    if (current !== this.project)
      stop(`the app's current project is ${current}, not this run's ${this.project}`);
  }

  /** What is left of project `id`: a folder (where the app puts it, or where the list recorded it) or a list entry. */
  remains(id, list) {
    const dirs = [path.join(this.projectsRoot, id), this.homes.get(id), list.paths.get(id)];
    return { id, folder: dirs.some((d) => d && existsSync(d)), entry: list.ids.has(id) };
  }

  /** Remove this run's projects through the app; `remove(ids)` answers per id (`{ id, error? }`). What is still there
   *  after the first try gets one more a few seconds later (a file the app was still writing); a page that failed as a
   *  whole is not tried again, since a second try through it fails the same way. */
  async removeProjects(remove) {
    if (!this.ids.length) return;
    this.removedThroughApp = true;
    try {
      const list = await readProjects(this.projectsRoot);
      for (const id of this.ids) if (list.paths.has(id)) this.homes.set(id, list.paths.get(id));
    } catch {
      /* the check at the end reads the list again, and fails the run if it still cannot */
    }
    let todo = this.ids;
    for (let attempt = 1; attempt <= 2 && todo.length; attempt++) {
      if (attempt > 1) await sleep(3000);
      try {
        for (const answer of (await remove(todo)) ?? [])
          if (answer?.error)
            this.removalErrors.push({ attempt, id: answer.id, error: answer.error });
      } catch (e) {
        this.removalErrors.push({ attempt, error: String(e?.message ?? e) });
        return;
      }
      const list = await readProjects(this.projectsRoot).catch(() => null);
      if (!list) return;
      todo = todo.filter((id) => {
        const r = this.remains(id, list);
        return r.folder || r.entry;
      });
    }
  }

  /** At the end, once the app has quit: remove the files this run made, check that every project and file it made is
   *  gone (a project from the projects folder AND the project list), report the active project before and after, and
   *  write the report. `ok` is false when the door stopped the run, when anything this run made is still there, when a
   *  project appeared under this run's name with no reply naming it, or when a reply named something that was there
   *  before. A changed active project is reported and warned about, never a failure (art-daddy/backlog#465). */
  async finish({ mode, extra = {} } = {}) {
    for (const f of this.files) {
      try {
        rmSync(f.file, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (e) {
        f.error = String(e?.message ?? e);
      }
    }
    let after = null;
    try {
      after = await readProjects(this.projectsRoot);
    } catch (e) {
      this.problems.push(`after the run, ${e.message}: what this run made cannot be checked`);
    }
    const left = after
      ? this.ids.map((id) => this.remains(id, after)).filter((r) => r.folder || r.entry)
      : [];
    const filesLeft = this.files.filter((f) => existsSync(f.file));
    const appeared = after
      ? [...new Set([...after.ids, ...after.folders])].filter(
          (id) =>
            id.startsWith(this.stem) &&
            !this.before.ids.has(id) &&
            !this.before.folders.has(id) &&
            !this.ids.includes(id),
        )
      : [];
    const cleanupOk =
      !left.length && !filesLeft.length && !appeared.length && !this.problems.length;
    const ok = cleanupOk && !this.stopped && !this.link?.stopped;
    const activeBefore = this.before.activeProjectId;
    const activeAfter = after ? after.activeProjectId : null;
    const changed = !!after && activeAfter !== activeBefore;

    const log = this.log;
    log(`\n--- clean-up of run ${this.runId} ---`);
    if (!this.created.length && !this.files.length)
      log("  this run made no project and no file to remove");
    for (const c of this.created) {
      const l = left.find((x) => x.id === c.id);
      if (!l) {
        if (after)
          log(`  ok   ${c.id} (${c.via}) is gone from the projects folder and the project list`);
        continue;
      }
      const still = [l.folder && "its folder", l.entry && "its project-list entry"]
        .filter(Boolean)
        .join(" and ");
      const said = this.removalErrors
        .filter((e) => !e.id || e.id === c.id)
        .map((e) => e.error)
        .join("; ");
      const why =
        mode === "attach"
          ? "; attached to an app this lane did not start, it cannot remove its projects: remove it in the app"
          : said
            ? `; the app said: ${said}`
            : this.removedThroughApp
              ? ""
              : "; it was never removed through the app";
      log(
        `  FAIL ${c.id} (${c.via}): ${still} ${l.folder && l.entry ? "are" : "is"} still there${why}`,
      );
    }
    for (const f of this.files)
      log(
        filesLeft.includes(f)
          ? `  FAIL ${f.file} (${f.via}) is still there${f.error ? `: ${f.error}` : ""}`
          : `  ok   ${f.file} (${f.via}) is gone`,
      );
    for (const id of appeared)
      log(
        `  FAIL ${id} appeared under this run's name, but no reply named it: it is not removed, so a person has to look`,
      );
    for (const p of this.problems) log(`  FAIL ${p}`);
    log(
      this.project
        ? `  project guard: ${this.guarded} tool call(s) made, each after the app said its current project is this run's ${this.project}`
        : "  project guard: this run had no project of its own, so no call that needs one was made",
    );
    if (this.stopped)
      log(`  FAIL the run stopped before ${this.stopped.call}: ${this.stopped.why}`);
    if (this.link)
      log(
        this.link.stopped
          ? `  FAIL the link to the app stopped before ${this.link.stopped.request}: ${this.link.stopped.why}`
          : this.link.bound
            ? this.link.mode === "started"
              ? `  app binding: ${this.link.checked} request(s) sent, each after checking that the app this lane started (pid ${this.link.bound.pid}) still runs and alone holds port ${this.link.port}; its program and ancestry read ${this.link.identityChecks} time(s)`
              : `  app binding: ${this.link.checked} request(s) sent, each after reading that port ${this.link.port} is still held by the app this run is attached to (pid ${this.link.bound.pid}, the same program and start); the holder read ${this.link.identityChecks} time(s)`
            : "  app binding: no app was bound, so no request was sent",
      );
    log(
      `  active project (projects.json activeProjectId, read only): before ${shown(activeBefore)}, after ${after ? shown(activeAfter) : "unreadable"}`,
    );
    if (changed)
      log(
        `  WARNING art-daddy/backlog#465: the active project changed from ${shown(activeBefore)} to ${shown(activeAfter)} in the test builds' project list, which every test build shares (never the installed app's). This lane does not write projects.json or open another project to put it back. It is not a failure of the lane.`,
      );

    const report = {
      lane: this.lane,
      run: this.runId,
      name: this.name,
      mode,
      started: this.started,
      ended: new Date().toISOString(),
      projectsRoot: this.projectsRoot,
      projectList: this.before.file,
      activeProjectId: {
        before: activeBefore,
        after: after ? activeAfter : "unreadable",
        changed,
        ...(changed ? { warning: "art-daddy/backlog#465" } : {}),
      },
      projectListEntries: { before: this.before.ids.size, after: after ? after.ids.size : null },
      created: this.created,
      removedThroughApp: this.removedThroughApp,
      removalErrors: this.removalErrors,
      left,
      files: this.files.map((f) => ({ ...f, left: filesLeft.includes(f) })),
      appeared,
      problems: this.problems,
      guard: { project: this.project, checked: this.guarded, stopped: this.stopped },
      binding: this.link ? this.link.report : null,
      cleanupOk,
      ...extra,
    };
    try {
      mkdirSync(this.reportDir, { recursive: true });
      const file = path.join(this.reportDir, "report.json");
      writeFileSync(file, JSON.stringify(report, null, 2));
      log(`  report: ${file}`);
    } catch (e) {
      log(`  the report could not be written: ${e.message}`);
    }
    return { ok, report };
  }
}

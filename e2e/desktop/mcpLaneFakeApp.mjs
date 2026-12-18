// A stand-in for the app's MCP door, for mcpLaneGuard.test.mjs: loaded into a lane's process with `node --import`, it
// answers the lane's fetch to the MCP port, records every request and the project each tool call ran on, and lets
// nothing else out (no port is opened and no other address is fetched). Like the app, it runs every tool on its current
// project: it notes each call in that project's folder (internals/calls.jsonl) and keeps a small timeline there
// (add_track, undo, add_clips), so a call that reached a project other than the run's shows on disk.
//
// Two apps can stand behind the port, as on the owner's PC: the QA app (the build the lane starts or, attached, the app
// it attaches to; pid 4242) and the installed app (pid 5151, with the owner's own projects folder). A request goes to
// whichever holds the port when it is sent. The lane learns who that is the way it does on a real PC, from
// `netstat -ano` and the PowerShell query of the port's holder (its program file, ancestry and start time):
// child_process.spawnSync answers both here from the same state, and stops no process. On its webdriver path the lane
// starts the QA app as its own child: it is handed a child process object that ends (an exit code, then exit and close)
// when the QA app exits, and process.kill(pid, 0) answers for the stand-in's pids. The installed app can get the QA
// app's pid once the QA app has exited (ARTDADDY_MCP_FAKE_INSTALLED_PID), as Windows can give a freed pid to the next
// process (the confirmation of round 3's witness).
//
// Set by the test, in the lane's environment:
//   ARTDADDY_MCP_FAKE_LOG          the file each request is appended to, one JSON line each (`app` says which app)
//   ARTDADDY_MCP_FAKE_PROJECTS     the QA app's projects folder (the test's own)
//   ARTDADDY_MCP_FAKE_OWNER        the project open in the QA app when the lane starts (the owner's)
//   ARTDADDY_MCP_FAKE_BINARY       the QA app's program file
//   ARTDADDY_MCP_FAKE_INSTALLED_PROJECTS, ARTDADDY_MCP_FAKE_INSTALLED_OWNER
//                                  the installed app's projects folder and the project open in it
//   ARTDADDY_MCP_FAKE_INSTALLED_PID the installed app's pid (5151 by default; 4242 is the QA app's, freed when it exits)
//   ARTDADDY_MCP_FAKE_DEBUG_HOLDER=other  the QA app's debugging port is held by a program it did not start
//   ARTDADDY_MCP_FAKE_PLAY         what the QA app does with projects:
//                                  create-fails: manage_project create answers an error and no project
//                                  not-current:  it answers a new project, but the app stays on the owner's
//                                  switches:     it opens the new project, and once the run's project has answered
//                                                ARTDADDY_MCP_FAKE_SWITCH_AFTER (`<tool>:<n>`: its n-th call of that
//                                                tool) the app is back on the owner's project
//                                  clean:        it opens the new project, and the app stays there
//   ARTDADDY_MCP_FAKE_PORT         who holds the MCP port; `qa` (the default): the QA app, all along
//                                  installed-from-start: the installed app took it before the QA app could
//                                  handover-after-check: the QA app exits right after the lane first read who holds
//                                                        the port, and the installed app takes the port
//                                  handover-after:<tool>:<n>: the same, once the QA app answered its n-th call of <tool>
//   ARTDADDY_MCP_FAKE_DRIVER=1     the lane runs its webdriver path: its `./webdriver.mjs` (and its helpers') is
//                                  mcpLaneFakeDriver.mjs (mcpLaneFakeHooks.mjs), which starts the QA app; otherwise the
//                                  lane is attached and the QA app runs from the start
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, register, syncBuiltinESMExports } from "node:module";
import path from "node:path";

const env = process.env;
const LOG = env.ARTDADDY_MCP_FAKE_LOG;
const PLAY = env.ARTDADDY_MCP_FAKE_PLAY;
const [SWITCH_TOOL, SWITCH_COUNT] = String(env.ARTDADDY_MCP_FAKE_SWITCH_AFTER ?? "").split(":");
const PORT_PLAY = env.ARTDADDY_MCP_FAKE_PORT || "qa";
const HANDOVER_AFTER = /^handover-after:([a-z_]+):(\d+)$/.exec(PORT_PLAY);
const DRIVER = env.ARTDADDY_MCP_FAKE_DRIVER === "1";
const INSTALLED_PID = Number(env.ARTDADDY_MCP_FAKE_INSTALLED_PID || 5151);
const DEBUG_HOLDER = env.ARTDADDY_MCP_FAKE_DEBUG_HOLDER || "webview";
const PLAYS = new Set(["create-fails", "not-current", "switches", "clean"]);
const PORT_PLAYS = /^(qa|installed-from-start|handover-after-check|handover-after:[a-z_]+:\d+)$/;
// Never let a lane run half-configured: without these it would be talking to whatever holds the port.
if (
  !LOG ||
  !env.ARTDADDY_MCP_FAKE_PROJECTS ||
  !env.ARTDADDY_MCP_FAKE_OWNER ||
  !env.ARTDADDY_MCP_FAKE_BINARY ||
  !env.ARTDADDY_MCP_FAKE_INSTALLED_PROJECTS ||
  !env.ARTDADDY_MCP_FAKE_INSTALLED_OWNER ||
  !PLAYS.has(PLAY) ||
  (PLAY === "switches" && !SWITCH_TOOL) ||
  !PORT_PLAYS.test(PORT_PLAY) ||
  (PORT_PLAY === "installed-from-start" && !DRIVER) ||
  !Number.isInteger(INSTALLED_PID) ||
  INSTALLED_PID <= 0 ||
  !["webview", "other"].includes(DEBUG_HOLDER)
)
  throw new Error(
    "mcpLaneFakeApp: ARTDADDY_MCP_FAKE_LOG, _PROJECTS, _OWNER, _BINARY, _INSTALLED_PROJECTS, _INSTALLED_OWNER and _PLAY (create-fails, not-current, switches, clean) must be set, _SWITCH_AFTER for switches, _PORT, when set, one of qa, installed-from-start (with _DRIVER=1), handover-after-check, handover-after:<tool>:<n>, and _INSTALLED_PID, when set, a pid",
  );

const MCP_PORT = 19787;
const MCP_URL = `http://127.0.0.1:${MCP_PORT}/mcp`;
const catalog = JSON.parse(
  readFileSync(path.join(process.cwd(), "src", "contract", "catalog.json"), "utf8"),
);
const listed = catalog.tools.filter((t) => t.status === "active" && t.surfaces.includes("mcp"));
const withdrawn = new Set(catalog.tools.filter((t) => t.status === "withdrawn").map((t) => t.name));

let seq = 0;
const note = (line) => appendFileSync(LOG, `${JSON.stringify({ seq: ++seq, ...line })}\n`);

/** An id the way the app makes one (src/tools/project.ts): the name's stem and six hex digits. */
const idFor = (name) =>
  `${(
    String(name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "project"
  ).slice(0, 32)}_${randomBytes(3).toString("hex")}`;

const text = (payload, isError = false) => ({
  content: [
    { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
  ],
  isError,
});

/** One app behind the port: its program, its projects folder, the project open in it, and how it answers. */
function makeApp({ name: app, pid, file, ancestors, started, projects, owner, play }) {
  let current = owner;
  let own = null;
  let onOwn = 0;
  let sessions = 0;
  let counter = 0;
  const timelineOf = (id) => path.join(projects, id, "internals", "timeline.json");

  function editTimeline(id, edit) {
    const file = timelineOf(id);
    if (!existsSync(file)) return;
    const tl = JSON.parse(readFileSync(file, "utf8"));
    edit(tl);
    writeFileSync(file, JSON.stringify(tl));
  }

  function manageProject(args) {
    switch (args.action) {
      case "list":
        return text({ active_id: current, projects: [{ id: owner, name: "Owner's film" }] });
      case "current":
        return text({ active_id: current, name: current === owner ? "Owner's film" : current });
      case "create": {
        if (play === "create-fails")
          return text("could not create the project (the test's stand-in refuses it)", true);
        const id = idFor(args.name);
        mkdirSync(path.dirname(timelineOf(id)), { recursive: true });
        writeFileSync(timelineOf(id), JSON.stringify({ tracks: [] }));
        own = id;
        if (play !== "not-current") current = id;
        return text({ created: id, name: args.name, ready: true });
      }
      case "open":
        if (typeof args.id === "string" && existsSync(path.join(projects, args.id)))
          current = args.id;
        return text({ opened: args.id, ready: true });
      default:
        return text(`unknown action '${args.action}'`, true);
    }
  }

  /** Every other tool runs on the current project, as in the app (src/mcp/bridge.ts callTool). */
  function runTool(name, args) {
    const on = current;
    const dir = path.join(projects, on, "internals");
    if (existsSync(dir))
      appendFileSync(path.join(dir, "calls.jsonl"), `${JSON.stringify({ name })}\n`);
    if (withdrawn.has(name)) return { on, reply: text(`unknown tool: ${name}`, true) };
    let payload = { ok: true };
    if (name === "add_track") {
      const trackId = `v${++counter}`;
      editTimeline(on, (tl) => tl.tracks.push({ id: trackId, clips: [] }));
      payload = { ok: true, track_id: trackId };
    } else if (name === "undo") editTimeline(on, (tl) => tl.tracks.pop());
    else if (name === "add_clips") {
      const entries = Array.isArray(args.entries) ? args.entries : [];
      const created = entries.map(() => ({ clip_id: `clip_${++counter}` }));
      editTimeline(on, (tl) => {
        if (!tl.tracks.length) tl.tracks.push({ id: "v1", clips: [] });
        tl.tracks[0].clips.push(...created.map((c) => ({ id: c.clip_id })));
      });
      payload = { ok: true, created };
    } else if (name === "import_media") payload = { ok: true, media_ref: `media_${++counter}` };
    else if (name === "new_project" || name === "duplicate_project")
      payload = { ok: true, id: idFor(args.name ?? "copy"), name: args.name ?? "copy" };
    else if (name === "export")
      payload = { ok: true, job_id: `job_${++counter}`, status: "queued" };
    else if (name === "manage_exports") payload = { ok: true, cancelled: true, jobs: [] };
    return { on, reply: text(payload) };
  }

  /** In the play `switches`: after the set call of the run's project, the app is back on the owner's. */
  function maybeSwitch(name, on) {
    if (play !== "switches" || !own || on !== own || name !== SWITCH_TOOL) return;
    if (++onOwn !== Number(SWITCH_COUNT || 1)) return;
    current = owner;
    note({ app, switched: owner });
  }

  function answer(req, headers) {
    const reply = (result) => ({ jsonrpc: "2.0", id: req.id, result });
    switch (req.method) {
      case "ping":
        return reply({});
      case "initialize":
        headers["mcp-session-id"] = `stand-in-${app}-${++sessions}`;
        return reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mcpLaneFakeApp", version: "1" },
          instructions: "# Projects\nThe test's stand-in for the app: call manage_project first.",
        });
      case "tools/list":
        return reply({
          tools: listed.map((t) => ({ name: t.name, description: "", inputSchema: t.parameters })),
        });
      case "tools/call": {
        const name = String(req.params?.name ?? "");
        const args = req.params?.arguments ?? {};
        if (name === "manage_project") {
          const result = manageProject(args);
          note({
            app,
            method: req.method,
            name,
            args,
            ...(args.action === "current" ? { answer: current } : {}),
            ...(args.action === "create" && !result.isError ? { created: own } : {}),
            isError: result.isError,
          });
          return reply(result);
        }
        const { on, reply: result } = runTool(name, args);
        note({ app, method: req.method, name, args, ranOn: on, isError: result.isError });
        maybeSwitch(name, on);
        return reply(result);
      }
      default:
        return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "no such method" } };
    }
  }

  /** The app's own removal (the page's removePermanently): only folders of its own projects folder. */
  function removeProjects(ids) {
    return [ids].flat().map((id) => {
      if (typeof id !== "string" || !/^[a-z0-9_]{1,64}$/.test(id))
        return { id, error: "no project id" };
      if (!existsSync(path.join(projects, id))) return { id, error: `no project ${id}` };
      rmSync(path.join(projects, id), { recursive: true, force: true });
      note({ app, removed: id });
      return { id };
    });
  }

  return { name: app, pid, file, ancestors, started, running: false, answer, removeProjects };
}

const qa = makeApp({
  name: "qa",
  pid: 4242,
  file: env.ARTDADDY_MCP_FAKE_BINARY,
  // Started by the lane, as its own child. Attached: by the person.
  ancestors: DRIVER ? [process.pid, process.ppid] : [900],
  started: "2026-12-09T08:00:00.0000000Z",
  projects: env.ARTDADDY_MCP_FAKE_PROJECTS,
  owner: env.ARTDADDY_MCP_FAKE_OWNER,
  play: PLAY,
});
const installed = makeApp({
  name: "installed",
  pid: INSTALLED_PID,
  file: "C:\\Program Files\\ArtDaddy\\artdaddy.exe",
  ancestors: [900],
  started: "2026-12-09T08:20:00.0000000Z",
  projects: env.ARTDADDY_MCP_FAKE_INSTALLED_PROJECTS,
  owner: env.ARTDADDY_MCP_FAKE_INSTALLED_OWNER,
  play: "clean",
});
const apps = { qa, installed };
installed.running = true;
qa.running = !DRIVER;
/** Which app holds the MCP port: "qa", "installed" or null. */
let holder = DRIVER ? null : "qa";
let handedOver = false;
let handoverCalls = 0;
/** The QA app's debugging port (webdriver path), held by its web view, a child of the QA app. */
let debugPort = 0;
const WEBVIEW = {
  pid: 4300,
  file: "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\msedgewebview2.exe",
};
note({
  loaded: true,
  play: PLAY,
  port: PORT_PLAY,
  driver: DRIVER,
  holder,
  installedPid: INSTALLED_PID,
});

/** The QA app exits: its port is let go, and the child process the lane holds ends (an exit code, then exit and close). */
function qaExit(why, code = 0) {
  if (!qa.running) return;
  qa.running = false;
  if (holder === "qa") holder = null;
  const child = qa.child;
  if (child && child.exitCode === null && child.signalCode === null) {
    child.exitCode = code;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  }
  note({ app: "qa", exited: why });
}

/** The QA app exits and the installed app takes the port (with the QA app's pid, when ARTDADDY_MCP_FAKE_INSTALLED_PID
 *  gives it that). */
function handover(why) {
  if (handedOver) return;
  handedOver = true;
  qaExit(why, 1);
  holder = "installed";
  note({ handover: why, holder, pid: installed.pid });
}

/** What `netstat -ano` prints here: a few other sockets, and the MCP port's listener, when one holds it. */
function netstat() {
  const h = holder ? apps[holder] : null;
  return [
    "",
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1024",
    "  TCP    127.0.0.1:4444         0.0.0.0:0              LISTENING       4000",
    ...(h
      ? [
          `  TCP    127.0.0.1:${MCP_PORT}        0.0.0.0:0              LISTENING       ${h.pid}`,
          `  TCP    127.0.0.1:${MCP_PORT}        127.0.0.1:50123        ESTABLISHED     ${h.pid}`,
        ]
      : []),
    `  TCP    127.0.0.1:50123        127.0.0.1:${MCP_PORT}        ESTABLISHED     ${process.pid}`,
    `  TCP    127.0.0.1:50124        127.0.0.1:${MCP_PORT}        TIME_WAIT       0`,
    "  TCP    [::]:135               [::]:0                 LISTENING       1024",
    "  UDP    0.0.0.0:5353           *:*                                    2000",
    "",
  ].join("\r\n");
}

/** What the PowerShell query of a port's holders answers here: `[{ pid, path, ancestors, started }]`. */
function holdersOf(port) {
  if (debugPort && port === debugPort) {
    note({ debugHolderRead: DEBUG_HOLDER });
    if (DEBUG_HOLDER === "other")
      return [
        { pid: 6161, path: "C:\\Tools\\other.exe", ancestors: [900], started: installed.started },
      ];
    return qa.running
      ? [
          {
            pid: WEBVIEW.pid,
            path: WEBVIEW.file,
            ancestors: [qa.pid, ...qa.ancestors],
            started: qa.started,
          },
        ]
      : [];
  }
  const h = port === MCP_PORT && holder ? apps[holder] : null;
  note({ holderRead: h ? h.name : null });
  const answer = h
    ? [{ pid: h.pid, path: h.file, ancestors: h.ancestors, started: h.started }]
    : [];
  if (h === qa && PORT_PLAY === "handover-after-check")
    handover("right after the lane read who holds the port");
  return answer;
}

const childProcess = createRequire(import.meta.url)("node:child_process");
const realSpawnSync = childProcess.spawnSync;
const printed = (stdout, status = 0, stderr = "") => ({
  pid: 0,
  status,
  signal: null,
  stdout,
  stderr,
  output: [null, stdout, stderr],
});
childProcess.spawnSync = function spawnSync(command, args, options) {
  const line = [command, ...(Array.isArray(args) ? args : [])].map(String).join(" ");
  const program = path.basename(String(command)).toLowerCase();
  if (program === "netstat" || program === "netstat.exe") return printed(netstat());
  const port = /Get-NetTCPConnection\s+-LocalPort\s+(\d+)/i.exec(line);
  if (port) return printed(JSON.stringify(holdersOf(Number(port[1]))));
  if (/\b(taskkill|Stop-Process)\b/i.test(line)) {
    note({ refusedToRun: line.slice(0, 160) });
    return printed("", 1, "the test's stand-in stops no process");
  }
  return realSpawnSync.apply(this, [command, args, options]);
};
syncBuiltinESMExports();

// process.kill(pid, 0) for the stand-in's pids: whether a process with that pid runs now (after the QA app has exited,
// the installed app may run with the QA app's pid). No other signal is sent to them.
const realKill = process.kill.bind(process);
process.kill = function kill(pid, signal) {
  const n = Number(pid);
  const owners = [qa, installed].filter((a) => a.pid === n);
  if (!owners.length && n !== WEBVIEW.pid) return realKill(pid, signal);
  const gone = () => Object.assign(new Error("kill ESRCH"), { code: "ESRCH", syscall: "kill" });
  if (signal !== 0) {
    note({ refusedKill: n, signal: signal ?? "SIGTERM" });
    throw gone();
  }
  if (owners.some((a) => a.running) || (n === WEBVIEW.pid && qa.running)) return true;
  throw gone();
};

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : String(input?.url ?? input);
  if (url !== MCP_URL) {
    note({ refused: url });
    throw new Error(`the test's stand-in app lets nothing out: ${url}`);
  }
  const req = JSON.parse(String(init.body ?? "{}"));
  const app = holder ? apps[holder] : null;
  if (!app) {
    note({ unanswered: req.method ?? null });
    throw new TypeError(`fetch failed: nothing listens on 127.0.0.1:${MCP_PORT}`);
  }
  if (req.id === undefined) {
    note({ app: app.name, method: req.method, notification: true });
    return new Response("", { status: 202 });
  }
  const headers = { "content-type": "application/json" };
  const body = app.answer(req, headers);
  if (req.method !== "tools/call" || req.params?.name === undefined)
    note({ app: app.name, method: req.method });
  if (
    HANDOVER_AFTER &&
    app === qa &&
    req.method === "tools/call" &&
    req.params?.name === HANDOVER_AFTER[1] &&
    ++handoverCalls === Number(HANDOVER_AFTER[2])
  )
    handover(`after the QA app answered ${HANDOVER_AFTER[1]} ${HANDOVER_AFTER[2]} time(s)`);
  return new Response(JSON.stringify(body), { status: 200, headers });
};

if (DRIVER) {
  /** The QA app starts: the lane is handed its process (a child process object, ended by qaExit). */
  const startQa = (application, by) => {
    if (application !== qa.file)
      throw new Error(`the stand-in starts only ${qa.file}, not ${application}`);
    const child = new EventEmitter();
    Object.assign(child, {
      pid: qa.pid,
      exitCode: null,
      signalCode: null,
      killed: false,
      spawnfile: application,
    });
    qa.child = child;
    qa.running = true;
    holder = PORT_PLAY === "installed-from-start" ? "installed" : "qa";
    note({ app: "qa", started: application, by, holder });
    return child;
  };
  // The QA app's page, as the lane's session sees it: the menu bar, the reloads, and the two questions the lanes ask
  // through inPage (whether it holds a session: no; remove these projects). Gone once the app has exited.
  const answers = new Map();
  const session = (end) => ({
    id: "stand-in-session",
    async exec(script, args = []) {
      if (!qa.running) throw new Error("no such window: the app this session started has exited");
      note({ app: "qa", exec: script.replace(/\s+/g, " ").slice(0, 48) });
      const asked = /window\[("__mcpLane[a-z0-9]+")\] = \{ pending: true \}/.exec(script);
      if (asked) {
        answers.set(
          JSON.parse(asked[1]),
          script.includes("hasSession()")
            ? { value: false }
            : script.includes("removePermanently")
              ? { value: qa.removeProjects(args[0]?.[0] ?? []) }
              : { error: "the stand-in page runs no such script" },
        );
        return true;
      }
      const read = /^return window\[("__mcpLane[a-z0-9]+")\] \?\? null;$/.exec(script.trim());
      if (read) return answers.get(JSON.parse(read[1])) ?? null;
      if (script.includes("querySelectorAll('button')")) return true;
      if (/location\.(reload|assign)\(/.test(script)) return true;
      throw new Error(`the stand-in page runs no such script: ${script.slice(0, 80)}`);
    },
    async quit() {
      note({ app: "qa", quit: true });
      await end();
    },
  });
  globalThis.__mcpLaneFake = {
    driver: {
      binary: qa.file,
      portTaken: () => false,
      start() {
        note({ driver: "started" });
        return { kill: () => note({ driver: "stopped" }) };
      },
      // Before round 4 the lanes had the Edge WebDriver start the app (webdriver.mjs newSession).
      newSession(application) {
        startQa(application, "the Edge WebDriver");
        return session(async () => qaExit("its session ended"));
      },
      // Since round 4 the lane starts the app itself, as its own child, and attaches to it (mcpLaneHelpers.mjs
      // startOwnApp: webdriver.mjs launchForAttach, then attachSession).
      launchForAttach(application, port) {
        debugPort = Number(port);
        const child = startQa(application, `the lane (debugging port ${port})`);
        return { app: child, stop: async () => qaExit("the lane ended it") };
      },
      attachSession(launched) {
        if (!qa.running) throw new Error("the stand-in has no app running to attach to");
        return { ...session(launched.stop), app: launched.app };
      },
    },
  };
  register("./mcpLaneFakeHooks.mjs", import.meta.url);
}

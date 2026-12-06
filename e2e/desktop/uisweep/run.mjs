// The timeline sweep (scripts/uisweep: real pointer and keys, judged on the saved project) on the real app, under a QA
// identity, so that it can run on the lab PC.
//
// Why a launcher of its own: the sweep's documented start, `npx tauri dev`, builds under the default identity (the owner's
// saved sign-in, his web view profile, his `artdaddy://` link), which the qa skill's rule 12 forbids; and the launchers
// tried since failed (art-daddy/backlog#461): one found no Tauri IPC on the page, and in the other the sweep's first
// scenario timed out and the connection closed for the 100 after it. That timeout was not the connection: the app asks
// "Clip and project differ" in a native message box when a 16:9 clip is placed on the sweep's 9:16 project, nothing answered
// it, and `addClip` waited for it. This launcher answers that one question (Keep Current) while the sweep runs.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/uisweep/run.mjs [filter] [--run <folder>]
//
// In order:
//   - it runs nothing if anything holds the MCP port (the owner's app, another run): the app takes it, and every
//     `artdaddy-*` tool on the PC would reach this app;
//   - it builds the shell from THIS worktree under the MCP lane's identity (mcp/app.mjs: `com.artdaddy.qa.mcp`, its own link
//     scheme, the window titled as a test, the web view's storage in the run folder), serves the page from Vite against
//     the shared stand-in service (scripts/qa/standInServer.mjs: 503 for everything but the build check, never 401 on a
//     sign-in route) and starts the app;
//   - it proves it is THAT app (identifier, version, the process's command line, the MCP port's holder), then closes its
//     own debugging connection, so that the sweep's is the only one on the page;
//   - it runs scripts/uisweep/run.mjs against the app's own debugging port and passes its exit code on (the sweep exits 1
//     when a scenario fails; a KNOWN BAD one is expected to);
//   - it removes the fixture project through the app's own removal, quits the app the way a person does (File > Exit; its
//     process tree is ended if that does not work), stops the page server and the stand-in, and writes `report.json`: the
//     build it ran, the projects registry's `activeProjectId` before and after (read, never written), and the project
//     folders before and after (a folder left behind, or one that was there and is gone, is a problem).
//
// Exit: the sweep's own (0: every scenario as expected; 1: a scenario failed, or none ran), 2: a fault of the launcher
// (nothing run, a project left behind, a paid route asked for, the app still running).
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { connectPage } from "../export/cdp.mjs";
import {
  App,
  IDENTIFIER,
  MCP_PORT,
  WINDOW_TITLE,
  artdaddyProcesses,
  buildShell,
  cleanEnv,
  portHolder,
  processCommandLine,
  root,
  sleep,
  startPage,
} from "../mcp/app.mjs";
import { projectsRoot } from "../webdriver.mjs";

const API_PORT = Number(process.env.ARTDADDY_QA_SWEEP_API_PORT || 8792);
/** The sweep names its fixture project `uisweep-<stamp>`, whose id starts with this; nothing else is ever removed. */
const FIXTURE_ID = /^uisweep_/;

const argv = process.argv.slice(2);
const runFlag = argv.indexOf("--run");
const filter = argv.find((a, i) => !a.startsWith("--") && (runFlag < 0 || i !== runFlag + 1)) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.resolve(
  runFlag >= 0 ? argv[runFlag + 1] : path.join(root, "reports", "qa", "uisweep", `run-${stamp}`),
);
mkdirSync(runDir, { recursive: true });

const registryFile = path.join(path.dirname(projectsRoot()), "projects.json");
/** The registry is the owner's: it is read here, never written. */
function activeProjectId() {
  try {
    return JSON.parse(readFileSync(registryFile, "utf8")).activeProjectId ?? null;
  } catch {
    return null;
  }
}
const projectFolders = () =>
  existsSync(projectsRoot())
    ? readdirSync(projectsRoot(), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
    : [];
const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();

const report = {
  started: new Date().toISOString(),
  worktree: root,
  head: git("rev-parse", "HEAD"),
  status: git("status", "--short").split(/\r?\n/).filter(Boolean),
  identifier: IDENTIFIER,
  windowTitle: WINDOW_TITLE,
  filter,
  activeProjectIdBefore: activeProjectId(),
  foldersBefore: projectFolders(),
  problems: [],
};
const save = () => writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
const problem = (text) => {
  report.problems.push(text);
  console.error(`PROBLEM: ${text}`);
};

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
    lines: () => (existsSync(log) ? readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean) : []),
    close: () => child.kill(),
  };
}

/** Run the sweep as a child on the app's debugging port; its output goes to the console and to `sweep.log`. */
function runSweep(cdpPort) {
  return new Promise((resolve) => {
    const out = [];
    const child = spawn(
      process.execPath,
      [
        "--experimental-websocket",
        path.join(root, "scripts", "uisweep", "run.mjs"),
        ...(filter ? [filter] : []),
      ],
      {
        cwd: root,
        env: cleanEnv({ CDP_PORT: String(cdpPort) }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const take = (chunk) => {
      out.push(chunk);
      process.stdout.write(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", (status, signal) => {
      writeFileSync(path.join(runDir, "sweep.log"), Buffer.concat(out));
      resolve({ status, signal });
    });
  });
}

/** The app's system boxes, through the attention lane's box.ps1 (UI Automation: nothing moves the pointer or takes the
 *  front). The sweep places 16:9 clips on a 9:16 project, and the app puts "Clip and project differ" to the person in a
 *  native box that the debugging port cannot see; until it is answered the placement waits and the sweep's evaluate times
 *  out. Like the person, this answers THAT question with Keep Current (the plugin's id 1001, the Cancel-labelled button) while
 *  the sweep runs. Any other box is only recorded: nothing else is pressed. */
const BOX_SCRIPT = path.join(root, "e2e", "desktop", "attention", "box.ps1");
const CANVAS_BOX = /(Clip|Pictures) and project differ|Change the project to match/;

function boxScript(args) {
  return new Promise((resolve) => {
    const child = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", BOX_SCRIPT, ...args],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("close", () => {
      try {
        resolve(JSON.parse(out.trim().split(/\r?\n/).pop()));
      } catch {
        resolve(null);
      }
    });
  });
}

function startBoxAnswerer(pid) {
  const answered = [];
  const others = [];
  let stopping = false;
  const loop = (async () => {
    while (!stopping) {
      const listed = await boxScript(["-Kind", "list", "-ProcessId", String(pid)]);
      for (const b of listed?.boxes ?? []) {
        if (CANVAS_BOX.test(`${b.title}\n${b.text}`) && b.buttons.includes("Keep Current")) {
          const r = await boxScript([
            "-Kind",
            "press",
            "-ProcessId",
            String(pid),
            "-Hwnd",
            String(b.hwnd),
            "-Id",
            "1001",
          ]);
          answered.push({
            at: new Date().toISOString(),
            title: b.title,
            closed: r?.closed ?? false,
          });
        } else if (!others.some((o) => o.hwnd === b.hwnd)) {
          others.push({
            at: new Date().toISOString(),
            hwnd: b.hwnd,
            title: b.title,
            text: b.text,
            buttons: b.buttons,
          });
        }
      }
      await sleep(100);
    }
  })();
  return {
    answered,
    others,
    stop: async () => {
      stopping = true;
      await loop;
    },
  };
}

/** The fixture project's id, from the sweep's own line. */
function fixtureIdFromLog() {
  const log = path.join(runDir, "sweep.log");
  return existsSync(log)
    ? /fixture project: (\S+)/.exec(readFileSync(log, "utf8"))?.[1]
    : undefined;
}

/** Remove the sweep's fixture projects through the app's own removal (the folder and the list entry). The app never
 *  removes the project that is open, so it is closed first. */
async function removeFixtures(d, ids) {
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await d.key("Escape");
    await d.clickText("File", { sel: "button" });
    await d.clickText("Close Project", { sel: "button,[role=menuitem]" });
    await d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
    await sleep(400);
  }
  const removed = [];
  for (const id of ids.filter((x) => FIXTURE_ID.test(x))) {
    const result = await d
      .eval(
        `import('/src/store/projects.ts').then(async ({ useProjects }) => {
          await useProjects.getState().refresh();
          return useProjects.getState().removePermanently(${JSON.stringify(id)}).then(() => 'ok', (e) => 'threw: ' + e);
        })`,
      )
      .catch((e) => `threw: ${e.message}`);
    removed.push({ id, result, gone: !existsSync(path.join(projectsRoot(), id)) });
  }
  return removed;
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
  report.othersAtStart = artdaddyProcesses();
  const holder = portHolder(MCP_PORT);
  if (holder !== null)
    throw new Error(
      `port ${MCP_PORT} is held by pid ${holder} (${processCommandLine(holder).slice(0, 160)}): nothing run`,
    );

  report.shell = buildShell(path.join(runDir, "cargo.log"));
  save();
  if (portHolder(MCP_PORT) !== null)
    throw new Error(`port ${MCP_PORT} was taken while the shell was built: nothing run`);

  const standIn = await startStandIn();
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  let sweep = null;
  try {
    report.launch = await app.launch("sweep");
    report.pid = app.pid;
    report.cdpPort = app.cdpPort;
    report.commandLine = processCommandLine(app.pid);
    report.version = await app.d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')");
    report.identifierReported = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.mcpPortHolder = portHolder(MCP_PORT);
    save();
    if (report.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports identifier ${report.identifierReported}, not ${IDENTIFIER}: nothing run`,
      );
    if (report.mcpPortHolder !== app.pid)
      throw new Error(
        `port ${MCP_PORT} is held by ${report.mcpPortHolder}, not this run's app (${app.pid}): nothing run`,
      );

    // One debugging client on the page while the sweep runs: this one goes first.
    app.d.close();
    app.d = null;
    const t0 = Date.now();
    const boxes = startBoxAnswerer(app.pid);
    try {
      sweep = await runSweep(app.cdpPort);
    } finally {
      await boxes.stop();
      report.boxesAnswered = boxes.answered;
      report.boxesNotAnswered = boxes.others;
    }
    report.sweep = { ...sweep, ms: Date.now() - t0, fixture: fixtureIdFromLog() ?? null };
    const sweepJson = path.join(root, "reports", "uisweep", "sweep.json");
    if (existsSync(sweepJson)) copyFileSync(sweepJson, path.join(runDir, "sweep.json"));
    save();
  } finally {
    try {
      if (app.running()) {
        const mine = projectFolders().filter(
          (n) => FIXTURE_ID.test(n) && !report.foldersBefore.includes(n),
        );
        const ids = [
          ...new Set([...(report.sweep?.fixture ? [report.sweep.fixture] : []), ...mine]),
        ];
        // The sweep's connection is closed by now; this one removes the project and then quits the app.
        app.d = await connectPage(app.cdpPort, 60_000, () => !app.running());
        if (ids.length) report.removed = await removeFixtures(app.d, ids);
      }
    } catch (e) {
      problem(`the fixture project could not be removed through the app: ${e.message}`);
    }
    try {
      if (app.running()) await app.stop();
    } catch (e) {
      problem(`stopping the app: ${e.message}`);
    }
    if (app.running()) {
      app.kill();
      problem("the app did not quit through File > Exit; its process tree was ended");
    }
    await page.close().catch(() => {});
    report.paidRoutesCalled = standIn.lines().filter((l) => /\s\/ai\//.test(l));
    report.standInRequests = standIn.lines().map((l) => l.replace(/^\S+ /, ""));
    standIn.close();
    report.ended = new Date().toISOString();
  }
  return sweep;
}

let code = 2;
try {
  const sweep = await main();
  code = sweep?.status ?? 1;
} catch (e) {
  problem(String(e?.stack ?? e));
}
report.activeProjectIdAfter = activeProjectId();
report.foldersAfter = projectFolders();
const left = report.foldersAfter.filter((n) => !report.foldersBefore.includes(n));
const lost = report.foldersBefore.filter((n) => !report.foldersAfter.includes(n));
if (left.length) problem(`project folders left behind: ${left.join(", ")}`);
if (lost.length) problem(`project folders that were there before and are gone: ${lost.join(", ")}`);
if (report.paidRoutesCalled?.length)
  problem(`a paid route was asked for: ${report.paidRoutesCalled.join("; ")}`);
report.appsLeft = report.pid ? artdaddyProcesses().filter((p) => p.pid === report.pid) : [];
if (report.appsLeft.length) problem(`the app (pid ${report.pid}) is still running`);
if (report.problems.length && code === 0) code = 2;
report.exitCode = code;
save();
console.log(`\nlauncher report: ${path.join(runDir, "report.json")} (exit ${code})`);
console.log(
  `activeProjectId before: ${report.activeProjectIdBefore}, after: ${report.activeProjectIdAfter}`,
);
process.exit(code);

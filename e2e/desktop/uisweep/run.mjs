// The timeline sweep (scripts/uisweep: real pointer and keys, judged on the saved project) on the real app, under a QA
// identity, so that it can run on the lab PC.
//
// Why a launcher of its own: the sweep's documented start is a developer's `npx tauri dev`, and the launchers tried
// before this one failed (art-daddy/backlog#461): one found no Tauri IPC on the page, and in the other the sweep's first
// scenario timed out and the connection closed for the 100 after it. That timeout was not the connection: the app asks
// "Clip and project differ" in a native message box when a 16:9 clip is placed on the sweep's 9:16 project, nothing answered
// it, and `addClip` waited for it. This launcher answers that one question (Keep Current) while the sweep runs.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/uisweep/run.mjs [filter] [--run <folder>]
//   ... e2e/desktop/uisweep/run.mjs --clean <an earlier run's folder> [--run <folder>]
//
// The QA app is a test build (art-daddy/backlog#465): its own identifier, data folder, saved sign-in and link, never the
// installed app's. It shares the test builds' projects folder and project list with every other test build, so a run
// touches only what it made (art-daddy/artdaddy#136, round 2). In order:
//   - it runs nothing if anything holds the sweep app's own MCP port (mcpPort.mjs) or the debugging port it would use,
//     nor if the project list cannot be read; whoever holds 19787 (the installed app's MCP port) is only recorded;
//   - it reads the projects as they stand (before.json; the list is read, never written) and starts an empty record
//     (projects-created.jsonl) for the sweep to write each project it makes into, by the id the app gives it
//     (scripts/uisweep/lib/ledger.mjs);
//   - it starts the stand-in service (scripts/qa/standInServer.mjs: 503 for everything but the build check, never 401 on a
//     sign-in route) and refuses to go on unless that child itself says it is listening and alone holds the port
//     (standIn.mjs): the app must never reach another program on that port. If the stand-in stops after that, the run
//     stops at once: the sweep and the app are ended, nothing is started again, and the run exits 2;
//   - it builds the shell from THIS worktree under the MCP lane's identity (mcp/app.mjs: `com.artdaddy.qa.mcp`, product
//     name `artdaddy-qa-mcp`, its own link scheme, the window titled as a test, the web view's storage in the run folder),
//     and starts it only when webdriver.mjs `pickTestBuild()` verifies that very file as a test build compiled under this
//     identity; it serves the page from Vite against the stand-in, with the sweep's own MCP port, and starts the app;
//   - it proves it is THAT app: the debugging port is held by the app's own web view (a child of its process), then the
//     identifier, version, the process's command line, and that the app holds its own MCP port and not 19787; then it
//     closes its own debugging connection, so that the sweep's is the only one on the page;
//   - it runs scripts/uisweep/run.mjs against the app's own debugging port and passes its exit code on (the sweep exits 1
//     when a scenario fails; a KNOWN BAD one is expected to). The sweep is told the app's pid and connects only while the
//     port is that app's web view's (scripts/uisweep/lib/appOwner.mjs); so does every later connection of the launcher;
//   - it removes exactly the ids in the record, through the app's own removal (folder and list entry), never one picked
//     by a name prefix or by which folders are new, and never one that was there before the run. If the app has died or
//     its page cannot be reached, it starts the QA app once more for that. It opens no project: the only one it closes
//     is the run's own;
//   - it quits the app the way a person does (File > Exit; its process tree is ended if that does not work), stops the
//     page server and the stand-in, and checks on disk that every recorded id is gone from both the folder and the list,
//     and that nothing that was there before is gone;
//   - it reports the test builds' `activeProjectId` before and after, and warns when they differ: it does not write the
//     list or open a project to put it back.
// With --clean <folder> it does only the clean-up for an earlier run (that run's record and before.json): for a run whose
// launcher was itself stopped, or one that left an id behind.
//
// Exit: the sweep's own (0: every scenario as expected; 1: a scenario failed, or none ran), 2: anything else wrong, named
// in report.json's `problems` (nothing run, a recorded project left in the folder or the list, a project lost, the app
// died or its page was lost, the stand-in stopped, a paid route asked for, the app still running). --clean: 0 when every
// recorded id is gone.
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { APP_PID_ENV, assertAppOwnsPort } from "../../../scripts/uisweep/lib/appOwner.mjs";
import { LEDGER_ENV, RUN_ENV, parseLedger } from "../../../scripts/uisweep/lib/ledger.mjs";
import { connectPage } from "../export/cdp.mjs";
import {
  App,
  CDP_PORT,
  IDENTIFIER,
  MCP_PORT,
  PRODUCT_NAME,
  WINDOW_TITLE,
  artdaddyProcesses,
  buildShell,
  cleanEnv,
  exePath,
  portHolder,
  processCommandLine,
  root,
  sleep,
} from "../mcp/app.mjs";
import { compiledIdentities, noTestBuild, pickTestBuild, projectsRoot } from "../webdriver.mjs";
import { SWEEP_MCP_PORT, startSweepPage } from "./mcpPort.mjs";
import {
  activeProjectWarning,
  appearedSince,
  describeLeftover,
  leftovers,
  lostSince,
  removalPlan,
  snapshot,
  unrecorded,
} from "./projects.mjs";
import { portListeners, startStandIn } from "./standIn.mjs";

// The page's CSS (Tailwind through PostCSS) finds its config from the working folder: run from the worktree, wherever
// this was started from (started elsewhere, the page never draws its menu).
process.chdir(root);

/** Before anything has started: say why and stop with the launcher's own exit code. */
function refuse(text) {
  console.error(`PROBLEM: ${text}: nothing run`);
  process.exit(2);
}

const API_PORT = Number(process.env.ARTDADDY_QA_SWEEP_API_PORT || 8792);
/** For proving the clean-up's own checks only (README): `folder-only` makes each removal delete the project's folder and
 *  leave its list entry, as a removal whose list update failed. */
const FAULT = process.env.ARTDADDY_UISWEEP_FAULT ?? "";
if (FAULT && FAULT !== "folder-only")
  refuse(`ARTDADDY_UISWEEP_FAULT=${FAULT}: the only fault is folder-only`);
/** A call that failed because the page is gone, not because of what it asked. */
const CONNECTION_LOST =
  /CDP (connection (closed|failed|timed out)|\S+ timed out)|the app exited|never answered on CDP/;

const argv = process.argv.slice(2);
const valueOf = (flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};
const cleanFrom = valueOf("--clean") ? path.resolve(valueOf("--clean")) : null;
const filter =
  argv.find((a, i) => !a.startsWith("--") && !["--run", "--clean"].includes(argv[i - 1])) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.resolve(
  valueOf("--run") ??
    path.join(root, "reports", "qa", "uisweep", `${cleanFrom ? "clean" : "run"}-${stamp}`),
);
if (cleanFrom && runDir === cleanFrom) refuse("--run must not be the folder given to --clean");
mkdirSync(runDir, { recursive: true });

const listFile = path.join(path.dirname(projectsRoot()), "projects.json");
const look = () => snapshot({ listFile, projectsDir: projectsRoot() });

// This run's record of the projects the sweep makes, and the projects as they stood before anything started; with
// --clean, both are the earlier run's. `found` is the projects as this invocation found them.
const found = look();
let run;
let ledgerFile;
let before;
if (cleanFrom) {
  try {
    run = JSON.parse(readFileSync(path.join(cleanFrom, "report.json"), "utf8")).run;
    ledgerFile = path.join(cleanFrom, "projects-created.jsonl");
    before = JSON.parse(readFileSync(path.join(cleanFrom, "before.json"), "utf8"));
  } catch (e) {
    refuse(`${cleanFrom} is not a launcher run's folder (${e.message})`);
  }
  if (typeof run !== "string" || !run || !existsSync(ledgerFile))
    refuse(`${cleanFrom} has no record of the projects its run made`);
} else {
  run = randomBytes(6).toString("hex");
  ledgerFile = path.join(runDir, "projects-created.jsonl");
  writeFileSync(ledgerFile, "");
  before = found;
  writeFileSync(path.join(runDir, "before.json"), JSON.stringify(before));
}

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();

const report = {
  started: new Date().toISOString(),
  mode: cleanFrom ? "clean" : "sweep",
  cleanFrom,
  worktree: root,
  head: git("rev-parse", "HEAD"),
  status: git("status", "--short").split(/\r?\n/).filter(Boolean),
  identifier: IDENTIFIER,
  productName: PRODUCT_NAME,
  windowTitle: WINDOW_TITLE,
  mcpPort: SWEEP_MCP_PORT,
  filter: cleanFrom ? null : filter,
  run,
  ledger: ledgerFile,
  fault: FAULT || null,
  projectList: listFile,
  activeProjectIdBefore: found.activeProjectId,
  projectsBefore: {
    entries: found.ids.length,
    folders: found.folders.length,
    listError: found.listError,
  },
  launches: [],
  problems: [],
  warnings: [],
  notes: [],
};
const save = () => writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
const problem = (text) => {
  report.problems.push(text);
  console.error(`PROBLEM: ${text}`);
};
const note = (text) => {
  report.notes.push(text);
  console.log(`note: ${text}`);
};

/** The app this run starts, and the sweep while it runs: what a stop of the stand-in ends at once. */
let app = null;
let sweepChild = null;
/** How the stand-in stopped (its exit code or signal), once it has stopped after it was proven up. */
let standInStopped = null;

/** The stand-in stopped after it was proven up: the app must not go on sending requests to a port nobody vouches for
 *  (another program could take it), so the sweep and the app are ended now, nothing is started again, and the run fails. */
function stopForStandIn(how) {
  standInStopped = String(how);
  try {
    problem(
      `the stand-in stopped during the run (${how}): the run stops here; the sweep and the app are ended, and the app is not started again`,
    );
    if (sweepChild?.pid && sweepChild.exitCode === null)
      spawnSync("taskkill.exe", ["/PID", String(sweepChild.pid), "/T", "/F"], { stdio: "ignore" });
    if (app?.running()) app.kill();
    save();
  } catch (e) {
    console.error(`stopping after the stand-in stopped: ${String(e?.stack ?? e)}`);
  }
}

const samePath = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** The build about to be started, verified the way the lanes' picker verifies one (webdriver.mjs pickTestBuild:
 *  followed through every link, judged by its real path and the identity compiled into it): it must be the test build
 *  the picker picks, and compiled under this lane's product name. Throws otherwise; nothing is started. */
function verifiedBuild() {
  const target = process.env.CARGO_TARGET_DIR || path.join(root, "src-tauri", "target");
  const read = new Map();
  const { picked, refused } = pickTestBuild({
    target,
    names: ["shipped"],
    identities: (files) => {
      const ids = compiledIdentities(files);
      for (const [file, id] of ids) read.set(file, id);
      return ids;
    },
  });
  let built;
  try {
    built = realpathSync.native(exePath());
  } catch {
    built = exePath();
  }
  if (!picked || !samePath(picked, built))
    throw new Error(
      `the build at ${exePath()} is not the test build the picker verifies (it picks ${picked ?? "none"}): ${noTestBuild(refused)}`,
    );
  const id = read.get(picked);
  if (id?.value !== PRODUCT_NAME)
    throw new Error(
      `${picked} was compiled as ${id ? `"${id.value}"` : "nothing readable"}, not as this lane's ${PRODUCT_NAME}: it is not started`,
    );
  return { picked, compiled: id.value };
}

/** A connection to the app's page made only while its debugging port is held by the app's own web view, checked before
 *  the connection and once it is made (scripts/uisweep/lib/appOwner.mjs). */
async function ownConnection(ms) {
  assertAppOwnsPort(app.cdpPort, app.pid);
  const d = await connectPage(app.cdpPort, ms, () => !app.running());
  try {
    assertAppOwnsPort(app.cdpPort, app.pid);
  } catch (e) {
    d.close();
    throw e;
  }
  return d;
}

/** Start the app and prove it is this run's QA build; the first launch's facts also stay at the top of the report. */
async function launchAndProve(label) {
  if (standInStopped !== null)
    throw new Error(`the stand-in has stopped (${standInStopped}): the app is not started`);
  const build = verifiedBuild();
  // App.launch takes the next debugging port; another program holding it would get this run's clicks.
  const cdpPort = CDP_PORT + app.launches.length;
  const cdpHeld = portListeners(cdpPort);
  if (cdpHeld.length)
    throw new Error(
      `the debugging port ${cdpPort} is held by pid ${cdpHeld.join(", ")}: the app is not started`,
    );
  const launch = await app.launch(label);
  let cdpHolder;
  try {
    cdpHolder = assertAppOwnsPort(app.cdpPort, app.pid);
  } catch (e) {
    app.kill();
    throw e;
  }
  const proof = {
    label,
    pid: app.pid,
    cdpPort: app.cdpPort,
    cdpHolder,
    build,
    ...launch,
    commandLine: processCommandLine(app.pid),
    version: await app.d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')"),
    identifier: await app.d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')"),
  };
  // The page opens its MCP door while it boots: wait for it on the sweep's own port.
  for (let i = 0; i < 60 && portHolder(SWEEP_MCP_PORT) !== app.pid; i += 1) await sleep(500);
  proof.mcpPortHolder = portHolder(SWEEP_MCP_PORT);
  proof.sharedMcpPortHolder = portHolder(MCP_PORT);
  report.launches.push(proof);
  if (report.launches.length === 1)
    Object.assign(report, {
      launch,
      pid: proof.pid,
      cdpPort: proof.cdpPort,
      build,
      commandLine: proof.commandLine,
      version: proof.version,
      identifierReported: proof.identifier,
      mcpPortHolder: proof.mcpPortHolder,
      sharedMcpPortHolder: proof.sharedMcpPortHolder,
    });
  save();
  if (proof.identifier !== IDENTIFIER)
    throw new Error(`the app reports identifier ${proof.identifier}, not ${IDENTIFIER}`);
  if (proof.mcpPortHolder !== app.pid)
    throw new Error(
      `port ${SWEEP_MCP_PORT} (the sweep app's MCP port) is held by ${proof.mcpPortHolder}, not this run's app (${app.pid})`,
    );
  if (proof.sharedMcpPortHolder === app.pid)
    throw new Error(`this run's app (${app.pid}) holds ${MCP_PORT}, the installed app's MCP port`);
  return proof;
}

/** Run the sweep as a child on the app's debugging port, with this run's record and the app's pid (the sweep connects
 *  only to that app's page); its output goes to the console and to `sweep.log`. */
function runSweep() {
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
        env: cleanEnv({
          CDP_PORT: String(app.cdpPort),
          [APP_PID_ENV]: String(app.pid),
          [LEDGER_ENV]: ledgerFile,
          [RUN_ENV]: run,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    sweepChild = child;
    const take = (chunk) => {
      out.push(chunk);
      process.stdout.write(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", (status, signal) => {
      sweepChild = null;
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

/** Remove `ids` through the app's own permanent removal (the folder and the list entry). The app never removes the
 *  project that is open, so the run's own open project is closed first; no other project is opened or closed. Stops at
 *  the first call that finds the page gone (`lost`); any other failure, or an answer other than `done`, is a problem. */
async function removeThroughApp(d, ids) {
  const results = [];
  try {
    const open = await d.eval(
      "location.pathname.startsWith('/p/') ? decodeURIComponent(location.pathname.split('/p/')[1]) : null",
    );
    if (open && ids.includes(open)) {
      await d.key("Escape");
      await d.clickText("File", { sel: "button" });
      await d.clickText("Close Project", { sel: "button,[role=menuitem]" });
      await d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      await sleep(400);
    }
  } catch (e) {
    const m = String(e?.message ?? e);
    if (CONNECTION_LOST.test(m)) return { results, lost: m };
    problem(`closing the run's own project before its removal: ${m}`);
  }
  for (const id of ids) {
    try {
      if (FAULT === "folder-only") {
        // INJECTED FAULT (ARTDADDY_UISWEEP_FAULT=folder-only): the folder goes, the list update does not happen.
        rmSync(path.join(projectsRoot(), id), { recursive: true, force: true, maxRetries: 5 });
        results.push({ id, answer: "done", fault: "folder-only" });
        continue;
      }
      const answer = await d.eval(
        `Promise.all([import('/src/store/projects.ts'), import('/src/store/editor.ts')]).then(
           async ([{ useProjects }, { useEditor }]) => {
             if (useEditor.getState().projectId === ${JSON.stringify(id)}) return 'refused: it is the open project';
             await useProjects.getState().removePermanently(${JSON.stringify(id)});
             return 'done';
           })`,
      );
      results.push({ id, answer });
      if (answer !== "done") problem(`the app's removal of ${id} answered: ${answer}`);
    } catch (e) {
      const m = String(e?.message ?? e);
      results.push({ id, answer: `threw: ${m}` });
      if (CONNECTION_LOST.test(m)) return { results, lost: m };
      problem(`the app's removal of ${id} failed: ${m}`);
    }
  }
  return { results, lost: null };
}

/** Remove what the record says this run made. First through the app this run started, if it still runs and its page
 *  answers; if it has died or its page is lost (or, with --clean, no app is running yet), through the QA app started
 *  once more, unless the stand-in has stopped. Whether it worked is checked afterwards, on disk. */
async function cleanUp() {
  const record = existsSync(ledgerFile)
    ? parseLedger(readFileSync(ledgerFile, "utf8"), run)
    : { ids: [], created: [], unresolved: [], ignored: 0 };
  const plan = removalPlan(record.ids, before);
  report.cleanUp = {
    recorded: record.ids,
    unresolvedNames: record.unresolved,
    ignoredLines: record.ignored,
    remove: plan.remove,
    refused: plan.refused,
    attempts: [],
  };
  save();
  for (const r of plan.refused) problem(`recorded but not removed: ${r.id} (${r.why})`);
  const pending = () => leftovers(plan.remove, look()).map((l) => l.id);
  if (!pending().length) return;

  let why = null;
  if (!app.pid) why = "no QA app is running";
  else if (!app.running()) why = `the app (pid ${app.pid}) is no longer running`;
  else {
    try {
      // The sweep's connection is closed by now; this one removes the projects and then quits the app.
      app.d = await ownConnection(30_000);
      const attempt = await removeThroughApp(app.d, pending());
      report.cleanUp.attempts.push({ pid: app.pid, ...attempt });
      if (attempt.lost)
        why = `the connection to the app was lost during the clean-up (${attempt.lost})`;
    } catch (e) {
      why = `the app's page could not be reached (${String(e?.message ?? e)})`;
    }
  }
  save();
  if (!why || !pending().length) return;

  const ids = pending();
  if (standInStopped !== null) {
    problem(
      `${why}, and the stand-in has stopped, so the QA app is not started again to remove ${ids.join(", ")}`,
    );
    return;
  }
  if (app.pid) problem(`${why}: the QA app is started once more to remove ${ids.join(", ")}`);
  else note(`${why}: the QA app is started to remove ${ids.join(", ")}`);
  try {
    if (app.running()) await app.stop(); // an app that runs but cannot be reached: only this run's own process tree
    app.d = null;
    await launchAndProve("clean-up");
    const attempt = await removeThroughApp(app.d, pending());
    report.cleanUp.attempts.push({ pid: app.pid, ...attempt });
    if (attempt.lost) problem(`the restarted app's page was lost too (${attempt.lost})`);
  } catch (e) {
    problem(`the QA app could not be started again to remove ${ids.join(", ")}: ${e.message}`);
  }
  save();
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
  if (found.listError)
    throw new Error(`the project list cannot be read (${found.listError}): nothing run`);
  report.othersAtStart = artdaddyProcesses();
  const holder = portHolder(SWEEP_MCP_PORT);
  if (holder !== null)
    throw new Error(
      `port ${SWEEP_MCP_PORT}, the sweep app's MCP port, is held by pid ${holder} (${processCommandLine(holder).slice(0, 160)}): nothing run`,
    );
  // The installed app's MCP port is not this run's: whoever holds it is recorded, and left alone.
  const shared = portHolder(MCP_PORT);
  report.sharedMcpPortHolderAtStart = shared
    ? { pid: shared, commandLine: processCommandLine(shared).slice(0, 160) }
    : null;

  const standIn = await startStandIn({
    root,
    port: API_PORT,
    log: path.join(runDir, "stand-in.log"),
    describe: (pid) => processCommandLine(pid).slice(0, 160),
    onEnded: stopForStandIn,
  });
  report.standIn = { url: standIn.url, pid: standIn.pid };
  save();
  app = new App(runDir);
  let page = null;
  let sweep = null;
  try {
    report.shell = buildShell(path.join(runDir, "cargo.log"));
    save();
    if (portHolder(SWEEP_MCP_PORT) !== null)
      throw new Error(`port ${SWEEP_MCP_PORT} was taken while the shell was built: nothing run`);
    page = await startSweepPage(standIn.url);
    if (!cleanFrom) {
      await launchAndProve("sweep");
      // One debugging client on the page while the sweep runs: this one goes first.
      app.d.close();
      app.d = null;
      if (standInStopped !== null)
        throw new Error(`the stand-in has stopped (${standInStopped}): the sweep is not started`);
      assertAppOwnsPort(app.cdpPort, app.pid);
      const t0 = Date.now();
      const boxes = startBoxAnswerer(app.pid);
      try {
        sweep = await runSweep();
      } finally {
        await boxes.stop();
        report.boxesAnswered = boxes.answered;
        report.boxesNotAnswered = boxes.others;
      }
      report.sweep = { ...sweep, ms: Date.now() - t0 };
      const sweepJson = path.join(root, "reports", "uisweep", "sweep.json");
      // Only this sweep's own summary: a sweep ended from here (the stand-in stopped) wrote none, and the file there is
      // an earlier run's.
      if (existsSync(sweepJson) && statSync(sweepJson).mtimeMs >= t0)
        copyFileSync(sweepJson, path.join(runDir, "sweep.json"));
      save();
    }
  } finally {
    try {
      await cleanUp();
    } catch (e) {
      problem(`the clean-up: ${String(e?.stack ?? e)}`);
    }
    // Quit the way a person does, File > Exit, with a connection of its own when the clean-up needed none.
    let quit = !app.running();
    if (!quit) {
      try {
        if (!app.d) app.d = await ownConnection(30_000);
        quit = await app.quit();
      } catch (e) {
        quit = !app.running();
        if (!quit) note(`File > Exit could not be used: ${String(e?.message ?? e)}`);
      }
    }
    if (!quit && app.running()) {
      app.kill();
      for (let i = 0; i < 150 && app.running(); i += 1) await sleep(100);
      problem("the app did not quit through File > Exit; its process tree was ended");
    }
    // Vite's close can wait for ever on a dependency scan the page never finished (an app ended before its page loaded,
    // as when the stand-in stopped): the page server's socket is closed at once, and the run does not wait past that.
    await Promise.race([page?.close().catch(() => {}), sleep(10_000)]);
    if (standIn.ended() !== null && standInStopped === null)
      problem(`the stand-in stopped during the run (${standIn.ended()})`);
    report.standInRequests = standIn.lines().slice(1);
    report.paidRoutesCalled = report.standInRequests.filter((l) => /\s\/ai\//.test(l));
    standIn.close();
    report.sharedMcpPortHolderAtEnd = portHolder(MCP_PORT);
    report.ended = new Date().toISOString();
  }
  return sweep;
}

let code = 2;
try {
  const sweep = await main();
  code = cleanFrom ? 0 : (sweep?.status ?? 1);
} catch (e) {
  problem(String(e?.stack ?? e));
}
const after = look();
report.activeProjectIdAfter = after.activeProjectId;
report.projectsAfter = {
  entries: after.ids.length,
  folders: after.folders.length,
  listError: after.listError,
};
if (after.listError) problem(`the project list cannot be read after the run: ${after.listError}`);
const meant = report.cleanUp?.remove ?? [];
report.leftBehind = leftovers(meant, after);
for (const l of report.leftBehind)
  problem(
    `left behind: ${describeLeftover(l)}; remove it with: node --experimental-websocket e2e/desktop/uisweep/run.mjs --clean ${cleanFrom ?? runDir}`,
  );
const lost = lostSince(found, after, meant);
report.lost = lost;
if (lost.entries.length)
  problem(`projects in the list before the run and not after it: ${lost.entries.join(", ")}`);
if (lost.folders.length)
  problem(`project folders there before the run and gone after it: ${lost.folders.join(", ")}`);
const unnamed = unrecorded(report.cleanUp?.unresolvedNames ?? [], after);
for (const u of unnamed) {
  if (u.ids.length)
    problem(
      `the sweep began making the project "${u.name}" and never recorded its id; the list has it as ${u.ids.join(", ")}: not removed`,
    );
  else note(`the sweep began making "${u.name}"; no project of that name is in the list`);
}
const appeared = appearedSince(found, after, [
  ...(report.cleanUp?.recorded ?? []),
  ...unnamed.flatMap((u) => u.ids),
]);
report.appeared = appeared;
if (appeared.entries.length || appeared.folders.length)
  problem(
    `projects there after the run that were not there before and are not in its record (not removed): ${[
      ...new Set([...appeared.entries, ...appeared.folders]),
    ].join(", ")}`,
  );
if (report.paidRoutesCalled?.length)
  problem(`a paid route was asked for: ${report.paidRoutesCalled.join("; ")}`);
report.appsLeft = report.pid
  ? artdaddyProcesses().filter((p) => report.launches.some((l) => l.pid === p.pid))
  : [];
if (report.appsLeft.length)
  problem(`the app (pid ${report.appsLeft.map((p) => p.pid).join(", ")}) is still running`);
const warning = activeProjectWarning(report.activeProjectIdBefore, report.activeProjectIdAfter);
if (warning) report.warnings.push(warning);
if (report.problems.length) code = 2;
report.exitCode = code;
save();
console.log(`\nlauncher report: ${path.join(runDir, "report.json")} (exit ${code})`);
console.log(
  `activeProjectId before: ${report.activeProjectIdBefore}, after: ${report.activeProjectIdAfter}`,
);
if (warning) console.warn(`WARNING: ${warning}`);
process.exit(code);

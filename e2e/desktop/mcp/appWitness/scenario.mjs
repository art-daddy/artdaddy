// One scenario of app.test.mjs, in a process of its own (Node 20's CDP client needs --experimental-websocket):
//
//   node --experimental-websocket scenario.mjs <scenario> <the app.mjs under test> <run folder>
//
// From the test's environment: CARGO_TARGET_DIR (where the stand-in app is built), ARTDADDY_QA_MCP_CDP_PORT and
// QA_WITNESS_OTHER_PORT (free ports). It starts App the way a lane does, with a stand-in app (fakeApp.cjs), and plays the
// debugging port's holder: the app's own web view, or another program (cdpServer.mjs). It prints one JSON line: what
// launch() and quit() answered, and every request each holder received.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const [scenario, appModule, runDir] = process.argv.slice(2);
const PORT = Number(process.env.ARTDADDY_QA_MCP_CDP_PORT);
const OTHER = Number(process.env.QA_WITNESS_OTHER_PORT);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(runDir, { recursive: true });
const ownLog = path.join(runDir, "own-web-view.jsonl");
const otherLog = path.join(runDir, "other-program.jsonl");

const read = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

/** Another program on `port`: a process of this scenario's, never the app's. */
function otherProgram(port, menu) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const child = spawn(
    process.execPath,
    [
      path.join(here, "cdpServer.mjs"),
      "--port",
      String(port),
      "--log",
      otherLog,
      "--role",
      "foreign",
      "--menu",
      String(menu),
    ],
    { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (c) => String(c).includes("LISTENING") && resolve(child));
    child.on("exit", () => reject(new Error("the other program ended before it listened")));
  });
}

const outcome = (p) =>
  p.then(
    (value) => ({ ok: true, value: value ?? null }),
    (e) => ({ ok: false, error: String(e?.message ?? e) }),
  );

const { App } = await import(pathToFileURL(appModule).href);
// The app App starts is the stand-in, with these settings (App passes its own environment on).
process.env.NODE_OPTIONS = `--require ${path.join(here, "fakeApp.cjs")}`;
process.env.QA_WITNESS_LOG = ownLog;
const result = { scenario };
const app = new App(runDir);
let other = null;
try {
  if (scenario === "other-program-at-start") {
    other = await otherProgram(PORT, true);
    result.launch = await outcome(app.launch("witness", { menuMs: 3000 }));
  } else if (scenario === "other-program-failed-start-quit") {
    other = await otherProgram(PORT, false);
    result.launch = await outcome(app.launch("witness", { menuMs: 1500 }));
    result.mark = read(otherLog).length;
    result.quit = await outcome(app.quit(1500));
  } else if (scenario === "own-failed-start-quit") {
    Object.assign(process.env, { QA_WITNESS_WEBVIEW: "1", QA_WITNESS_MENU: "false" });
    result.launch = await outcome(app.launch("witness", { menuMs: 1500 }));
    result.mark = read(ownLog).length;
    result.quit = await outcome(app.quit(10_000));
  } else if (scenario === "own-page-points-elsewhere") {
    other = await otherProgram(OTHER, true);
    Object.assign(process.env, {
      QA_WITNESS_WEBVIEW: "1",
      QA_WITNESS_MENU: "true",
      QA_WITNESS_WS_PORT: String(OTHER),
    });
    result.launch = await outcome(app.launch("witness", { menuMs: 3000 }));
  } else if (scenario === "own") {
    Object.assign(process.env, { QA_WITNESS_WEBVIEW: "1", QA_WITNESS_MENU: "true" });
    result.launch = await outcome(app.launch("witness", { menuMs: 10_000 }));
    result.quit = await outcome(app.quit(10_000));
  } else throw new Error(`no scenario ${scenario}`);
} finally {
  result.appRunningAtEnd = app.running();
  app.kill();
  other?.kill();
  // The stand-in app's file can be removed only once its process has ended.
  for (let i = 0; i < 100 && app.running(); i++) await sleep(100);
  await sleep(300);
}
result.own = read(ownLog);
result.other = read(otherLog);
console.log(JSON.stringify(result));
process.exit(0);

// App (mcp/app.mjs) sends nothing to a debugging port its own copy's web view does not hold (art-daddy/artdaddy#136, the
// confirmation of round 2: "the launcher's first requests come before the PID check"; "on a failed menu wait, the
// finaliser sends Escape, File and Exit to the unverified, possibly foreign, app").
//
//   node --test e2e/desktop/mcp/app.test.mjs
//
// Each scenario runs App the way a lane does (appWitness/scenario.mjs, a process of its own) against a stand-in app
// (appWitness/fakeApp.cjs: node, never named artdaddy.exe) and a stand-in for the debugging port's holder
// (appWitness/cdpServer.mjs), which records every request it receives: the app's own web view (a child of the stand-in
// app) or another program (a process of the scenario's). The modules under test are copied byte for byte, with every
// module they import, into a scratch tree whose tauri.conf.json names the stand-in app, so App starts it and nothing
// else. Windows only: who holds a port, and whose child it is, are read from the OS's own tables, as App reads them.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", "..");
const windowsOnly = {
  skip: process.platform !== "win32" && "ports and parents are read on Windows",
};
const SCRATCH = path.join(
  ROOT,
  "reports",
  "qa",
  `app-witness-${process.pid}-${randomBytes(3).toString("hex")}`,
);
const STAND_IN = "qa-witness-app";

/** Copy `rel` (from the worktree's root) and every module it imports by a relative path, as they are now. */
function copyModule(rel, done = new Set()) {
  if (done.has(rel)) return;
  done.add(rel);
  const source = readFileSync(path.join(ROOT, rel), "utf8");
  mkdirSync(path.dirname(path.join(SCRATCH, rel)), { recursive: true });
  writeFileSync(path.join(SCRATCH, rel), source);
  const specifiers = [
    ...source.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s*(["'])(\.{1,2}\/[^"']+)\1/g),
    ...source.matchAll(/(?:^|\n)\s*import\s*(["'])(\.{1,2}\/[^"']+)\1/g),
  ].map((m) => m[2]);
  for (const s of specifiers)
    copyModule(path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, rel)), s)), done);
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

before(() => {
  if (process.platform !== "win32") return;
  copyModule("e2e/desktop/mcp/app.mjs");
  mkdirSync(path.join(SCRATCH, "src-tauri"), { recursive: true });
  writeFileSync(
    path.join(SCRATCH, "src-tauri", "tauri.conf.json"),
    JSON.stringify({
      productName: STAND_IN,
      mainBinaryName: STAND_IN,
      identifier: "com.artdaddy.qa.witness",
      app: { windows: [{ title: "witness" }] },
    }),
  );
  const exe = path.join(SCRATCH, "target", "debug", `${STAND_IN}.exe`);
  mkdirSync(path.dirname(exe), { recursive: true });
  // A copy, never a hard link: a link is node's own file, which cannot be removed while any node runs.
  copyFileSync(process.execPath, exe);
});
// The stand-in app's file stays locked for a moment after its process ends.
after(() => rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }));

/** Run one scenario and return what it printed: launch() and quit()'s answers and each holder's requests. */
async function play(scenario) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  Object.assign(env, {
    CARGO_TARGET_DIR: path.join(SCRATCH, "target"),
    ARTDADDY_QA_MCP_CDP_PORT: String(await freePort()),
    ARTDADDY_QA_MCP_PAGE_PORT: String(await freePort()),
    QA_WITNESS_OTHER_PORT: String(await freePort()),
  });
  const flags =
    Number(process.versions.node.split(".")[0]) < 22 ? ["--experimental-websocket"] : [];
  const child = spawn(
    process.execPath,
    [
      ...flags,
      path.join(here, "appWitness", "scenario.mjs"),
      scenario,
      path.join(SCRATCH, "e2e", "desktop", "mcp", "app.mjs"),
      path.join(SCRATCH, "runs", scenario),
    ],
    { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  const timer = setTimeout(() => child.kill(), 110_000);
  await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  const line = out.trim().split(/\r?\n/).pop();
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`the scenario ${scenario} printed no result:\n${out.slice(-2000)}`);
  }
}

/** One line per request a holder received. */
const requests = (lines) =>
  lines
    .filter((l) => l.kind !== "ws-close")
    .map((l) =>
      l.kind === "cdp"
        ? `${l.method}${l.expr ? ` ${l.expr.slice(0, 40)}` : ""}${l.type ? ` ${l.type}` : ""}${l.key ? ` ${l.key}` : ""}`
        : l.kind === "http"
          ? `${l.method} ${l.path}`
          : `${l.kind} ${l.path ?? ""}`,
    );
const isCommand = (l) =>
  l.kind === "cdp" && (l.method.startsWith("Input.") || l.method === "Runtime.evaluate");

test(
  "starting the app sends nothing to a debugging port another program holds",
  windowsOnly,
  async () => {
    const r = await play("other-program-at-start");
    assert.deepEqual(
      requests(r.other),
      [],
      "requests the other program received while the app started",
    );
    assert.equal(r.launch.ok, false, "the start did not go on as if the page were the app's");
    assert.match(r.launch.error, /not by the web view of the app this run started/);
  },
);

test(
  "after a start that failed, File > Exit is not sent to a page that is not proven to be the app's",
  windowsOnly,
  async () => {
    const r = await play("other-program-failed-start-quit");
    assert.equal(r.launch.ok, false);
    assert.deepEqual(
      requests(r.other.slice(r.mark)),
      [],
      "what the quit sent the other program (Escape, File, Exit)",
    );
    assert.deepEqual(requests(r.other), [], "what the other program received in all");
    assert.equal(
      r.quit.ok,
      false,
      "the quit did not report the app as quit through another program",
    );
  },
);

test(
  "a connection from a start that failed is closed, and File > Exit goes through a new one proven to be the app's",
  windowsOnly,
  async () => {
    const r = await play("own-failed-start-quit");
    assert.equal(r.launch.ok, false, "the start failed: the menu never came");
    const started = r.own.slice(0, r.mark);
    const startConns = new Set(started.filter((l) => l.kind === "ws-open").map((l) => l.conn));
    assert.ok(startConns.size > 0, "the start reached the app's own page");
    const quitting = r.own.slice(r.mark);
    const firstCommand = quitting.find(isCommand);
    assert.ok(
      firstCommand,
      `the quit sent its commands to the app's own page:\n${requests(quitting).join("\n")}`,
    );
    assert.ok(
      !startConns.has(firstCommand.conn),
      `File > Exit went through the failed start's connection ${firstCommand.conn}, not a new one`,
    );
    for (const conn of startConns)
      assert.ok(
        r.own.some((l) => l.kind === "ws-close" && l.conn === conn),
        `the failed start's connection ${conn} was left open`,
      );
    assert.deepEqual(r.quit, { ok: true, value: true }, "the app quit through File > Exit");
  },
);

test(
  "a page list on the app's own port that points at another port is not followed",
  windowsOnly,
  async () => {
    const r = await play("own-page-points-elsewhere");
    assert.deepEqual(requests(r.other), [], "requests the program on the other port received");
    assert.equal(r.launch.ok, false);
    assert.match(r.launch.error, /points at .*not at its own port/);
  },
);

test(
  "the app's own web view is reached as before: the start sees the menu, File > Exit quits it",
  windowsOnly,
  async () => {
    const r = await play("own");
    assert.equal(r.launch.ok, true, `the start: ${JSON.stringify(r.launch)}`);
    assert.deepEqual(r.quit, { ok: true, value: true });
    const sent = requests(r.own);
    assert.ok(
      sent.some((l) => /^Runtime\.evaluate .*querySelectorAll\('button'\)/.test(l)),
      sent.join("\n"),
    );
    assert.ok(
      sent.some((l) => /^Input\.dispatchKeyEvent keyDown Escape/.test(l)),
      sent.join("\n"),
    );
    assert.ok(
      sent.some((l) => /^Input\.dispatchMouseEvent mouseReleased/.test(l)),
      sent.join("\n"),
    );
    assert.equal(r.appRunningAtEnd, false, "the stand-in app ended through File > Exit");
  },
);

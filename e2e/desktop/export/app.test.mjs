// App.launch waits for the app's menu through a page connection that can close under it: scripts/cdp.mjs closes it when
// one call takes over 30 s, and a start waited out its 300 s on the closed connection with the home screen up (24 Dec
// 2026). It then connects again, but only to its own copy's page and only while the start may still take: another
// program's menu, the last copy's, or one that comes too late is not this start's. Here the app is node with the mcp
// lane's stand-in app loaded (../mcp/appWitness/fakeApp.cjs), which starts its own web view (cdpServer.mjs) as the app
// does. Windows only: who holds a port, and whose child it is, are read from the OS's own tables, as App reads them. The
// last test is the lane's page server.
//
//   node --test e2e/desktop/export/app.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { processParent } from "../../../scripts/uisweep/lib/appOwner.mjs";
import { portListeners } from "../uisweep/standIn.mjs";

// The push hook runs `node --test` with no flag, and Node 20 then has no WebSocket: run this file again with it.
if (typeof WebSocket !== "function") {
  const file = fileURLToPath(import.meta.url);
  process.exit(spawnSync(process.execPath, ["--experimental-websocket", file], { stdio: "inherit" }).status ?? 1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const witness = path.join(here, "..", "mcp", "appWitness");
const windowsOnly = { skip: process.platform !== "win32" && "ports and parents are read on Windows" };
const MENU = `[...document.querySelectorAll('button')].some(b => (b.innerText ?? '').trim() === 'File')`;

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

mkdirSync(path.join(root, "reports", "unit"), { recursive: true });
const scratch = mkdtempSync(path.join(root, "reports", "unit", "export-app-"));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

const PORT = await freePort();
const serverEnv = { ...process.env };
const pageRoot = path.join(scratch, "page");
process.env.ARTDADDY_QA_EXPORT_PAGE_ROOT = pageRoot;
process.env.ARTDADDY_QA_EXPORT_PAGE_PORT = String(await freePort());
// app.mjs reads these as it loads, and the "app" it starts is node with the stand-in app loaded.
process.env.CDP_PORT = String(PORT);
process.env.ARTDADDY_QA_EXPORT_EXE = process.execPath;
process.env.NODE_OPTIONS = `--require "${path.join(witness, "fakeApp.cjs").replaceAll("\\", "/")}"`;
process.env.QA_WITNESS_WEBVIEW = "1";
const { App, startPage } = await import("./app.mjs");

async function until(what, reached) {
  for (const end = Date.now() + 30_000; !reached(); await new Promise((resolve) => setTimeout(resolve, 100)))
    if (Date.now() > end) throw new Error(`${what} not within 30 s`);
}
// What a test starts is ended through t.after, set as soon as it exists; the next one then needs the port they shared.
beforeEach(() => until("the debugging port was free", () => !portListeners(PORT).length));

const requests = (log) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

/** An App whose copies each start a web view of their own, given `args` (cdpServer.mjs). */
function appFor(t, name, { menu = true, args = [] } = {}) {
  const log = path.join(scratch, `${name}.jsonl`);
  Object.assign(process.env, { QA_WITNESS_LOG: log, QA_WITNESS_MENU: String(menu), QA_WITNESS_ARGS: JSON.stringify(args) });
  const app = new App(path.join(scratch, name));
  t.after(() => app.stop());
  /** End the web view once the start has asked it for the menu, as a web view that crashes ends. */
  const losePage = async () => {
    await until("the start asked for the menu", () => requests(log).some((line) => line.expr?.includes("'button'")));
    process.kill(portListeners(PORT)[0]);
    await until("the web view had ended", () => !portListeners(PORT).length);
    return performance.now();
  };
  return { app, losePage };
}

/** What a start came to: "started", or why it failed. */
const outcome = (start) => start.then(() => "started", (error) => error.message);

test("a start goes on waiting for the menu after the page connection closes under it", windowsOnly, async (t) => {
  const { app } = appFor(t, "dropped", { args: ["--drop-menu", "1"] });
  const { d } = await app.launch("first launch", { menuMs: 60_000 });
  assert.equal(await d.eval(MENU), true, "the driver handed back is not connected");
});

test("a menu that never shows still ends the start at its deadline", windowsOnly, async (t) => {
  const { app } = appFor(t, "absent", { menu: false });
  assert.match(await outcome(app.launch("first launch", { menuMs: 1500 })), /^timed out after 1500 ms waiting for the menu/);
});

test("a menu that comes after the deadline is too late, through a connection made again as well", windowsOnly, async (t) => {
  // Time enough to connect again on a busy PC; the answer still comes after it.
  const { app } = appFor(t, "late", { args: ["--drop-menu", "1", "--menu-after", "9000"] });
  assert.match(await outcome(app.launch("first launch", { menuMs: 8000 })), /^timed out after 8000 ms waiting for the menu/);
});

test("a start whose page is lost ends at its own deadline, not a minute later", windowsOnly, async (t) => {
  const { app, losePage } = appFor(t, "lost", { menu: false });
  const start = outcome(app.launch("first launch", { menuMs: 10_000 }));
  const lost = await losePage();
  assert.match(await start, /^timed out after 10000 ms waiting for the menu \(the app's page never answered/);
  const waited = Math.round(performance.now() - lost);
  assert.ok(waited < 40_000, `the start went on for ${waited} ms after its page was lost`);
});

test("another program that takes the debugging port when the app's page is lost is refused, and sent nothing", windowsOnly, async (t) => {
  const { app, losePage } = appFor(t, "taken", { menu: false });
  const start = outcome(app.launch("first launch", { menuMs: 60_000 }));
  await losePage();
  const log = path.join(scratch, "another-program.jsonl");
  const other = spawn(process.execPath, [path.join(witness, "cdpServer.mjs"), "--port", String(PORT), "--role", "foreign", "--log", log],
    { env: serverEnv, stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  t.after(() => other.kill());
  assert.match(await start, /not by the web view of the app this run started/);
  assert.deepEqual(requests(log), []);
});

test("a restart waits for the crashed copy's web view to end, and drives its own", windowsOnly, async (t) => {
  // Longer than a busy PC takes to look at the port again, and well inside the 30 s a restart waits for it.
  const { app } = appFor(t, "restart", { args: ["--linger", "10000"] });
  await app.launch("first launch", { menuMs: 60_000 });
  app.crash();
  await app.waitExit();
  assert.equal(await outcome(app.launch("after the crash", { menuMs: 60_000 })), "started");
  assert.equal(processParent(portListeners(PORT)[0])?.parent, app.pid, "the start took the crashed copy's page for its own");
});

test("the page server watches no files, even over a config that has a server object", async (t) => {
  mkdirSync(pageRoot, { recursive: true });
  writeFileSync(path.join(pageRoot, "index.html"), "<!doctype html><title>qa</title>");
  writeFileSync(path.join(pageRoot, "vite.config.ts"), 'export default { cacheDir: "./cache", server: { port: 5173, strictPort: false } };\n');
  const server = await startPage("http://127.0.0.1:9");
  // Vite's close can wait on its dependency scan; the test does not wait longer than this for it.
  t.after(() => Promise.race([server.close(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]));
  assert.equal(server.config.server.watch, null);
});

// App.launch waits for the app's menu through a page connection that can close under it: scripts/cdp.mjs closes it when
// one call takes over 30 s, and a start waited out its 300 s on the closed connection with the home screen up (24 Dec
// 2026). Here the app is node, kept running, and its debugging port is the mcp lane's stand-in
// (../mcp/appWitness/cdpServer.mjs), which closes the connection at the first menu question. The last test is the lane's
// page server.
//
//   node --test e2e/desktop/export/app.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The push hook runs `node --test` with no flag, and Node 20 then has no WebSocket: run this file again with it.
if (typeof WebSocket !== "function") {
  const file = fileURLToPath(import.meta.url);
  process.exit(spawnSync(process.execPath, ["--experimental-websocket", file], { stdio: "inherit" }).status ?? 1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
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
const keep = path.join(scratch, "keep.cjs");
writeFileSync(keep, "setInterval(() => {}, 1000);\n");

const PORT = await freePort();
const serverEnv = { ...process.env };
const pageRoot = path.join(scratch, "page");
process.env.ARTDADDY_QA_EXPORT_PAGE_ROOT = pageRoot;
process.env.ARTDADDY_QA_EXPORT_PAGE_PORT = String(await freePort());
// app.mjs reads these as it loads, and the "app" it starts is node with this file preloaded so that it stays up.
process.env.CDP_PORT = String(PORT);
process.env.ARTDADDY_QA_EXPORT_EXE = process.execPath;
process.env.NODE_OPTIONS = `--require "${keep.replaceAll("\\", "/")}"`;
const { App, startPage } = await import("./app.mjs");

/** Run `body` with a stand-in debugging port and an App of its own; both are ended afterwards. */
async function withApp(name, serverArgs, body) {
  const server = spawn(
    process.execPath,
    [path.join(here, "..", "mcp", "appWitness", "cdpServer.mjs"), "--port", String(PORT), "--role", "own",
      "--log", path.join(scratch, `${name}.jsonl`), ...serverArgs],
    { env: serverEnv, stdio: ["ignore", "pipe", "inherit"] },
  );
  const app = new App(path.join(scratch, name));
  try {
    await once(server.stdout, "data");
    await body(app);
  } finally {
    app.d?.close();
    for (const child of [app.child, server]) {
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
  }
}

test("a start goes on waiting for the menu after the page connection closes under it", async () => {
  await withApp("dropped", ["--drop-menu", "1"], async (app) => {
    const { d } = await app.launch("first launch", { menuMs: 10_000 });
    assert.equal(await d.eval(MENU), true, "the driver handed back is not connected");
  });
});

test("a menu that never shows still ends the start at its deadline", async () => {
  await withApp("absent", ["--menu", "false"], async (app) => {
    await assert.rejects(app.launch("first launch", { menuMs: 1500 }), /timed out after 1500 ms waiting for/);
  });
});

test("the page server watches no files, even over a config that has a server object", async () => {
  mkdirSync(pageRoot, { recursive: true });
  writeFileSync(path.join(pageRoot, "index.html"), "<!doctype html><title>qa</title>");
  writeFileSync(path.join(pageRoot, "vite.config.ts"), 'export default { cacheDir: "./cache", server: { port: 5173, strictPort: false } };\n');
  const server = await startPage("http://127.0.0.1:9");
  try {
    assert.equal(server.config.server.watch, null);
  } finally {
    // Vite's close can wait on its dependency scan; the test does not wait longer than this for it.
    await Promise.race([server.close(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
  }
});

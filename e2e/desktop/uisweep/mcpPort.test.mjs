// The timeline sweep's app opens its MCP door on a port of its own, never 19787 (e2e/desktop/uisweep/mcpPort.mjs;
// art-daddy/artdaddy#136, the confirmation of round 2). The page is served the way the launcher serves it, and the test
// reads, as the app's web view would, the port the page asks the shell for.
//
//   node --test e2e/desktop/uisweep/mcpPort.test.mjs
import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// The page server's port is read when mcp/app.mjs loads: a free one, so a lane running on this PC is not in the way.
process.env.ARTDADDY_QA_MCP_PAGE_PORT = String(await freePort());
const { MCP_PORT: SHARED } = await import("../mcp/app.mjs");
const { SWEEP_MCP_PORT, ownMcpPort, startSweepPage } = await import("./mcpPort.mjs");
const SERVICE = fileURLToPath(new URL("../../../src/mcp/service.ts", import.meta.url));

/** The port src/mcp/service.ts declares, in the module the page server hands the app. */
const declaredPort = (code) => {
  const found = [...code.matchAll(/export const MCP_PORT = (\d+);/g)].map((m) => Number(m[1]));
  assert.equal(found.length, 1, `the served module declares MCP_PORT ${found.length} times`);
  return found[0];
};

test("the sweep's page asks the shell for the sweep's own MCP port, never 19787", async () => {
  assert.notEqual(SWEEP_MCP_PORT, SHARED);
  const server = await startSweepPage("http://127.0.0.1:9");
  try {
    const { port } = server.httpServer.address();
    const res = await fetch(`http://127.0.0.1:${port}/src/mcp/service.ts`);
    assert.equal(res.status, 200);
    // The module as the app runs it (its source map, which quotes the file on disk, aside).
    const code = (await res.text()).replace(/\/\/# sourceMappingURL=.*$/m, "");
    assert.equal(declaredPort(code), SWEEP_MCP_PORT);
    assert.doesNotMatch(code, new RegExp(`\\b${SHARED}\\b`));
  } finally {
    // Vite's close can wait for ever on its dependency scan, which only ends once the page has been crawled (only this
    // one module was asked for): the server's socket is closed at once, and the test does not wait longer than that.
    await Promise.race([server.close(), new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
});

test("19787, or no port at all, is refused as the sweep's port", () => {
  for (const port of [SHARED, 0, 80, 70000, Number.NaN])
    assert.throws(() => ownMcpPort(port), /a port of its own/);
});

test("a service.ts that does not declare 19787 exactly once is not served, rather than served with 19787", () => {
  const plugin = ownMcpPort(19797);
  const file = SERVICE.replace(/\\/g, "/");
  const once = `const a = 1;\r\nexport const MCP_PORT = ${SHARED};\r\nconst b = 2;\r\n`;
  assert.equal(declaredPort(plugin.transform(once, file).code), 19797);
  for (const code of [
    "export const MCP_PORT = 19788;\n",
    `export const MCP_PORT = ${SHARED};\nexport const MCP_PORT = ${SHARED};\n`,
    `export const MCP_PORT: number = ${SHARED};\n`,
  ])
    assert.throws(() => plugin.transform(code, file), /not served/);
  assert.equal(plugin.transform(once, `${file}x`), null, "another file is left as it is");
});

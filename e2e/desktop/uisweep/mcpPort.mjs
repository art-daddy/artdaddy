// The timeline sweep's app takes an MCP port of its own, never 19787 (art-daddy/artdaddy#136, the confirmation of round
// 2: "the QA app listens on the shared MCP port").
//
// The page tells the shell which port to open its MCP door on (src/mcp/service.ts MCP_PORT), and the door is on by
// default. 19787 is the installed app's: every agent on the PC that speaks to ArtDaddy (an assistant's `artdaddy`
// server, the MCP lanes) goes there. While the sweep's app held it, those agents reached the sweep's app (one could switch
// the project the sweep was editing) and the owner's app could not open its own door. The sweep itself never speaks MCP.
// So the launcher serves the sweep's page with another port: one Vite plugin rewrites that one declaration, and refuses
// to serve the file when the declaration is not there exactly as expected (the page would otherwise take 19787 again).
// The launcher then reads the OS's port table: the app must hold this port, and not 19787.
import path from "node:path";

import { MCP_PORT as SHARED_MCP_PORT, root, startPage } from "../mcp/app.mjs";

/** The sweep app's MCP port. */
export const SWEEP_MCP_PORT = Number(process.env.ARTDADDY_QA_SWEEP_MCP_PORT || 19797);

const SERVICE = path.join(root, "src", "mcp", "service.ts");
const DECLARATION = `export const MCP_PORT = ${SHARED_MCP_PORT};`;
const DECLARED = new RegExp(`^export const MCP_PORT = ${SHARED_MCP_PORT};(?=\\r?$)`, "gm");

const comparable = (p) => {
  const full = path.resolve(p);
  return process.platform === "win32" ? full.toLowerCase() : full;
};

/** A Vite plugin that serves src/mcp/service.ts with `port` in place of 19787. */
export function ownMcpPort(port = SWEEP_MCP_PORT) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === SHARED_MCP_PORT)
    throw new Error(
      `the sweep's MCP port must be a port of its own (1024 to 65535, never ${SHARED_MCP_PORT}), not ${port}`,
    );
  const file = comparable(SERVICE);
  return {
    name: "artdaddy-qa-own-mcp-port",
    enforce: "pre",
    transform(code, id) {
      if (comparable(id.split("?")[0]) !== file) return null;
      const found = code.match(DECLARED)?.length ?? 0;
      if (found !== 1)
        throw new Error(
          `src/mcp/service.ts declares "${DECLARATION}" ${found} times, not once: the sweep's page would open the ` +
            `MCP door on ${SHARED_MCP_PORT}, so it is not served`,
        );
      return { code: code.replace(DECLARED, `export const MCP_PORT = ${port};`), map: null };
    },
  };
}

/** The sweep's page: the MCP lane's page server (mcp/app.mjs startPage), with the sweep's own MCP port. */
export function startSweepPage(apiBase, port = SWEEP_MCP_PORT) {
  return startPage(apiBase, { plugins: [ownMcpPort(port)] });
}
